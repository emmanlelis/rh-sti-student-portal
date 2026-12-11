import type { Express } from 'express';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { storageRoot } from '../src/config/env.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { testKnex } from './support/db.js';
import {
  assertTestDatabaseForLocks,
  gateRows,
  race,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import {
  API,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from './support/live-app.js';
import {
  advanceCard,
  openReplacementRequest,
  type CardStage,
  type ReplacementResponse,
} from './support/replacement-fixture.js';

/**
 * Stage A under two writers.
 *
 * The other suites for this phase ask their question in order - may this request exist? - and the
 * answer is a status code. This one asks what happens when two of the same question are put at the
 * same moment, and an ordered test cannot answer that: by the time the second request runs, the
 * first has committed, so every guard reads a settled database and the race never happens.
 *
 * So the harness parks both requests on a lock and lets them go together. The gate is a real row
 * lock, taken by a second connection on the very rows the service locks first (`FOR UPDATE` on
 * `id_records`) and released as soon as both application backends are provably waiting for it.
 * Nothing in the application knows it exists: production code takes no advisory lock, reads no
 * test-only flag and sleeps nowhere. The price of that fidelity is that the gate must never be held
 * past the application's own 30s `statement_timeout`, which is why releasing is idempotent and why
 * it happens before the responses are awaited.
 *
 * The overlap is measured, not assumed. `waitForBlockedBackends` fails if the waiters do not
 * appear, and it follows each waiter's `pg_blocking_pids()` chain back to the gate's own backend -
 * so a pair that serialised instead of overlapping fails loudly rather than passing quietly and
 * being reported as proof of safety.
 *
 * What is at stake is the re-read that precedes the ledger's two partial unique indexes, and the
 * copied files a losing request has to delete. Only one of those indexes can be raced through the
 * API today: `id_records_one_live_per_student` means a student never holds two live cards, so two
 * concurrent requests can only ever share the per-card index. The mixed case is the other half of
 * that fact - a closed card is refused before it reaches a lock at all.
 */

let app: Express;

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

/**
 * An approved application and the card that came from it, taken to the stage the test starts from.
 *
 * The card is cut by `POST /id-records` and then walked through the print, readiness, release and
 * withdrawal routes, so a card Stage A is asked about is one the office really handed over - with the
 * `released_at` and the capacity the 6B-A constraint demands written by the release transaction, and
 * the withdrawal record beside it written by 6C's. Every status this suite asks about is reached that
 * way, including `deactivated`, which keeps the history the status is supposed to have. See
 * `support/replacement-fixture.ts`.
 */
async function cardInHand(
  student: RegisteredStudent,
  adminToken: string,
  options: { readonly stage?: CardStage } = {},
): Promise<{ applicationId: string; recordId: string }> {
  const draft = await openDraft(app, student.token);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));

  // The office's judgement of the student, which is what the submit below and the card after it are
  // both asked for. It comes first because nothing else in this file can happen without it.
  await verifyStudent(app, adminToken, student.studentId);

  const submitted = await request(app)
    .post(`${API}/applications/${draft.id}/submit`)
    .set('Authorization', `Bearer ${student.token}`)
    .send();
  if (submitted.status !== 200) {
    throw new Error(`Submit failed: ${submitted.status} ${JSON.stringify(submitted.body)}`);
  }

  const decided = await request(app)
    .post(`${API}/applications/${draft.id}/decision`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'approve' });
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  const created = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ applicationId: draft.id });
  if (created.status !== 200) {
    throw new Error(`Card creation failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const recordId = String(created.body.record.id);

  await advanceCard(app, adminToken, recordId, options.stage ?? 'released');

  return { applicationId: draft.id, recordId };
}

/** The gate this suite parks its requests on: the cards, which is the first lock Stage A takes. */
const CARD_WAIT = '%id_records%for update%';

async function countRows(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/** Every file the local-disk provider wrote, because an orphan shows up as a number. */
async function countStoredFiles(): Promise<number> {
  const base = join(storageRoot, 'documents');
  const shards = await readdir(base, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    shards.filter((entry) => entry.isDirectory()).map((entry) => readdir(join(base, entry.name))),
  );
  return nested.reduce((total, names) => total + names.length, 0);
}

/** The requests the responses point at, so a pair that made two of them cannot hide. */
function requestIdsOf(responses: readonly ReplacementResponse[]): Set<string> {
  return new Set(
    responses
      .filter((response) => response.status === 200)
      .map((response) => String(response.body.request?.id)),
  );
}

describe('two requests for one card', () => {
  it('creates one ledger row, one draft, one suspension - and one set of files', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const card = await cardInHand(student, admin.token);

    const responses = await race(
      await gateRows('id_records', [card.recordId]),
      [
        () =>
          openReplacementRequest(app, student.token, {
            idRecordId: card.recordId,
            reasonType: 'lost',
          }),
        () =>
          openReplacementRequest(app, student.token, {
            idRecordId: card.recordId,
            reasonType: 'damaged',
            reasonDetail: 'Crushed in a backpack.',
          }),
      ],
      CARD_WAIT,
    );

    // Both are 200, and both name the same request. The loser is not refused: it waits on the
    // student row the winner holds, re-reads the ledger behind that lock, and is handed the request
    // that already exists. A 409 here would mean the re-read missed a committed row - which is what
    // the `students` lock exists to prevent - and a 500 would mean it reached the index instead.
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(requestIdsOf(responses).size).toBe(1);
    expect(responses[1]?.body.request?.resultingApplicationId).toBe(
      responses[0]?.body.request?.resultingApplicationId,
    );

    expect(await countRows('replacement_requests')).toBe(1);
    expect(await countRows('replacement_requests', { status: 'open' })).toBe(1);
    expect(await countRows('id_applications', { type: 'replacement' })).toBe(1);
    expect(await countRows('id_applications', { status: 'replacement_requested' })).toBe(1);
    expect(
      await countRows('application_status_history', { to_status: 'replacement_requested' }),
    ).toBe(1);

    // Two originals and the winner's two copies. Each request copied the same photograph and
    // signature into two keys of its own, and the loser then deleted its pair - which is the
    // difference between an orphan sweep's business and nobody's.
    expect(await countRows('student_documents', { is_current: true })).toBe(4);
    expect(await countStoredFiles()).toBe(4);
  });

  it('gives the same settled state when nothing gates the pair', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const card = await cardInHand(student, admin.token);

    const responses = await Promise.all([
      openReplacementRequest(app, student.token, { idRecordId: card.recordId, reasonType: 'lost' }),
      openReplacementRequest(app, student.token, { idRecordId: card.recordId, reasonType: 'lost' }),
    ]);

    // Ungated, the pair can interleave at any point - the fast path, the transaction, or the index -
    // so only the settled state is claimed here, and the claim is the one that matters.
    expect(requestIdsOf(responses).size).toBe(1);
    expect(await countRows('replacement_requests')).toBe(1);
    expect(await countRows('id_applications', { type: 'replacement' })).toBe(1);
    expect(await countRows('student_documents', { is_current: true })).toBe(4);
    expect(await countStoredFiles()).toBe(4);
  });
});

describe('one student, a live card and a closed one', () => {
  it('refuses the closed card while the live one is still parked on its lock', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    // The closed card is cut first, because `id_records_one_live_per_student` will not hold the pair
    // both live: the first hand-over has to be closed before a second card can exist for the same
    // student. That is the shape of a student who had one card and had it deactivated, and it is why
    // the per-student ledger index has no race counterpart here - the two requests that could
    // contend for it would need two live cards, and the schema refuses to hold that state.
    const closed = await cardInHand(student, admin.token, { stage: 'deactivated' });
    const live = await cardInHand(student, admin.token);

    const gate = await gateRows('id_records', [live.recordId]);
    const inflightLive = openReplacementRequest(app, student.token, {
      idRecordId: live.recordId,
      reasonType: 'lost',
    });
    const inflightClosed = openReplacementRequest(app, student.token, {
      idRecordId: closed.recordId,
      reasonType: 'lost',
    });

    // Answered first, and answered without waiting for anything: an ineligible card is refused from
    // unlocked reads, before a byte is copied and before a lock is requested. The live request is
    // still parked when this returns, which is the part a sequential test cannot show.
    const closedAnswer = await inflightClosed;
    expect(closedAnswer.status).toBe(409);
    expect(closedAnswer.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');

    await waitForBlockedBackends(gate.pid, 1, CARD_WAIT);
    await gate.release();
    const liveAnswer = await inflightLive;
    expect(liveAnswer.status).toBe(200);

    expect(requestIdsOf([liveAnswer, closedAnswer]).size).toBe(1);
    expect(await countRows('replacement_requests', { status: 'open' })).toBe(1);
    expect(await countRows('replacement_requests', { id_record_id: live.recordId })).toBe(1);
    expect(await countRows('replacement_requests', { id_record_id: closed.recordId })).toBe(0);
    expect(await countRows('id_applications', { type: 'replacement' })).toBe(1);
    // The deactivated card's application is untouched: still where the hand-over left it, so
    // nothing was suspended on a card that was never in the student's hands to lose.
    expect(
      await countRows('id_applications', { id: closed.applicationId, status: 'released' }),
    ).toBe(1);
    expect(
      await countRows('application_status_history', { to_status: 'replacement_requested' }),
    ).toBe(1);
    // Four originals plus the live card's two copies. The refusal copied nothing at all.
    expect(await countRows('student_documents', { is_current: true })).toBe(6);
    expect(await countStoredFiles()).toBe(6);
  });
});

describe('two students, two cards', () => {
  it('lets both through, because one student constrains the other none at all', async () => {
    const admin = await seedAdmin(app);
    const anna = await registerStudent(app);
    const ben = await registerStudent(app);
    const annasCard = await cardInHand(anna, admin.token);
    const bensCard = await cardInHand(ben, admin.token);

    const responses = await race(
      await gateRows('id_records', [annasCard.recordId, bensCard.recordId]),
      [
        () =>
          openReplacementRequest(app, anna.token, {
            idRecordId: annasCard.recordId,
            reasonType: 'lost',
          }),
        () =>
          openReplacementRequest(app, ben.token, {
            idRecordId: bensCard.recordId,
            reasonType: 'lost',
          }),
      ],
      CARD_WAIT,
    );

    // The case that tells the guards apart from a global mutex: two unrelated students are each
    // entitled to their own answer, and neither waits for the other's verdict.
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(requestIdsOf(responses).size).toBe(2);
    expect(await countRows('replacement_requests', { status: 'open' })).toBe(2);
    expect(await countRows('replacement_requests', { student_id: anna.studentId })).toBe(1);
    expect(await countRows('replacement_requests', { student_id: ben.studentId })).toBe(1);
    expect(await countRows('student_documents', { is_current: true })).toBe(8);
    expect(await countStoredFiles()).toBe(8);
  });
});

/**
 * The tier 6B added to Stage A's own transaction, behind the applications.
 *
 * Against an access decision the pair does not queue at this row together: both writers take
 * `students` ahead of it, and a decision starts there while Stage A stops at `id_records` first. So
 * the caller that loses that race waits on the earlier `students` row, one tier below the gate, and
 * its newest statement never names the account. Keying the lock rather than the table counts it -
 * the blocker chain already restricts the set to backends queued behind this gate.
 */
const ACCOUNT_WAIT = '%for update%';

/** The row the gate parks the pair on, keyed by the account's id rather than the student's. */
async function accountIdOf(studentId: string): Promise<string> {
  const row = await testKnex('student_accounts')
    .where({ student_id: studentId })
    .select('id')
    .first<{ id: string }>();
  if (!row) throw new Error(`No account row for student ${studentId}.`);
  return row.id;
}

/** The office's verdict on the account, asked while the student's own request is in the air. */
async function decideAccount(
  adminToken: string,
  studentId: string,
  status: string,
): Promise<ReplacementResponse> {
  const response = await request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ status });

  // Only the two fields the pair below reads, both of which an issuance's answer and a decision's
  // answer carry in the same place - so one `race` array holds both callers.
  return { status: response.status, body: { error: response.body.error } };
}

describe('a request and the office moving the account underneath it', () => {
  it('answers one consistent world whichever caller reached the account row first', async () => {
    const student = await registerStudent(app);
    const admin = await seedAdmin(app);
    const card = await cardInHand(student, admin.token);

    const responses = await race(
      await gateRows('student_accounts', [await accountIdOf(student.studentId)]),
      [
        () =>
          openReplacementRequest(app, student.token, {
            idRecordId: card.recordId,
            reasonType: 'lost',
          }),
        () => decideAccount(admin.token, student.studentId, 'disabled'),
      ],
      ACCOUNT_WAIT,
    );

    // The office's judgement is never the casualty of this pair - nothing in the replacement module
    // can refuse it - and the student's call answers either by creating or by refusing, never by
    // falling over: no 503 from a cycle between an issuance-tier writer and a decision that arrives
    // through `users`, and no 500 from a row read mid-transaction.
    expect(responses[1]?.status).toBe(200);
    expect([200, 409]).toContain(responses[0]?.status);

    const requests = await countRows('replacement_requests');
    const documents = await countRows('student_documents', { is_current: true });

    if (responses[0]?.status === 200) {
      // Stage A held the account row while the deactivation waited. The request is open on a student
      // whose account is no longer verified, which is precisely the state the phase rules out
      // *cancelling*: the ledger, the suspension and the copies all stand, and it is the press - not
      // the account column - that refuses to act on them later.
      expect(requests).toBe(1);
      expect(await countRows('replacement_requests', { status: 'open' })).toBe(1);
      expect(documents).toBe(4);
      expect(await countStoredFiles()).toBe(4);
      expect(
        await countRows('id_applications', {
          id: card.applicationId,
          status: 'replacement_requested',
        }),
      ).toBe(1);
    } else {
      // The deactivation went first, and this is the pre-read losing to the lock in the only
      // direction that matters. The candidate read found a verified account - a plain SELECT never
      // waits for a row lock - so the copies were made and the transaction then read the same row
      // `FOR UPDATE` and refused. What the loser leaves behind is its own bytes and nothing else: no
      // ledger, no draft, no suspension, no document row, no orphan on disk.
      expect(responses[0]?.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
      expect(requests).toBe(0);
      expect(await countRows('id_applications', { type: 'replacement' })).toBe(0);
      expect(
        await countRows('application_status_history', { to_status: 'replacement_requested' }),
      ).toBe(0);
      expect(documents).toBe(2);
      expect(await countStoredFiles()).toBe(2);
      expect(
        await countRows('id_applications', { id: card.applicationId, status: 'released' }),
      ).toBe(1);
    }

    // One account, one verdict, whatever order the two writers were served in.
    const account = await testKnex('student_accounts')
      .where({ student_id: student.studentId })
      .select('status')
      .first<{ status: string }>();
    expect(account.status).toBe('disabled');
  });
});
