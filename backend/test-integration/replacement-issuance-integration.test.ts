import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createReplacementsRepository } from '../src/modules/replacements/repository.js';
import { sqlErrorCode, testKnex } from './support/db.js';
import { API, makeLiveApp, openDraft, registerStudent } from './support/live-app.js';
import {
  createEligibleReplacementFixture,
  insertIdRecord,
  issueReplacementRequest,
  rejectReplacementRequest,
  submitApplication,
  withdrawReplacementRequest,
  type EligibleReplacementFixture,
  type IssuanceResponse,
} from './support/replacement-fixture.js';

/**
 * Phase 5B Group 3 - Stage C, issuance - against PostgreSQL.
 *
 * `backend/test/replacement-issuance.test.ts` proves the guard ordering and the refusal
 * vocabulary on the in-memory fakes. Five things are only answerable here, and they are the
 * reason this file exists:
 *
 * - whether the schema will *hold* the state an issuance produces. A `pending_print` card whose
 *   `id_number` repeats its parent's is a row `id_records` accepts only because 5A decided the
 *   printed number is not unique; the two cards of one student coexist only because the live-card
 *   index is partial and the closure of `R_old` is written before the insert. Swap those two
 *   statements and the same transaction dies on `id_records_one_live_per_student` - which is
 *   measured in the rollback block rather than argued.
 * - whether `id_records.student_id`, which carries no foreign key by decision, is the hole that
 *   the service-level guards are the only cover for. A dangling uuid and a real second student are
 *   both rows the table accepts; neither survives the transaction.
 * - whether the rollback is real. A fake rolls back because its object was never mutated; here a
 *   later statement's failure has to un-do a card write that already succeeded, twice over, with
 *   two different database rules as the lever.
 * - whether the `updated_at` trigger 5B added for this writer fires, and whether a rolled-back
 *   UPDATE leaves it exactly where it was.
 * - whether the ledger can claim an issuance without naming who performed it.
 *
 * Every state is reached through a route - registration, the uploads, the submit, the approval, the
 * card and its walk to the student's hands, Stage A, the review of the replacement - except the
 * deliberately corrupted rows in the two blocks that are about disagreements and the card statuses
 * rewound out of a release, which no sequence of requests produces any more than a hand-over
 * rewinds itself. Each of those says what it supplies.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  // Every write here targets a `_test` database, and this suite says so itself rather than relying
  // on the harness: `db.ts` refuses to connect otherwise and `integration-env.ts` re-checks before
  // the first TRUNCATE, but this file also inserts cards on purpose.
  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to issue cards on "${name}".`);
  }
});

/** The four statuses the partial live-card index counts as "the student still has this card". */
const LIVE_CARD_STATUSES = ['pending_print', 'printed', 'ready_for_release', 'released'] as const;

/**
 * The history a released original carries into issuance: the desk, the press, the hand-over and the
 * suspension, every row written by the route that owns it.
 */
const BEFORE_ISSUANCE = [
  'draft -> submitted',
  'submitted -> under_review',
  'under_review -> approved',
  'approved -> for_printing',
  'for_printing -> ready_for_release',
  'ready_for_release -> released',
  'released -> replacement_requested',
] as const;

/** The same review, on the application Stage A created and the queue then approved. */
const NEW_APPLICATION_TIMELINE = [
  'draft -> submitted',
  'submitted -> under_review',
  'under_review -> approved',
] as const;

type Row = Record<string, unknown>;

async function rowOf(table: string, id: string): Promise<Row> {
  const row = await testKnex(table).where({ id }).first();
  if (!row) throw new Error(`No ${table} row ${id}.`);
  return row as Row;
}

async function countRows(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/** The card an application produced - one application, one card, by `id_records_application_unique`. */
async function cardOfApplication(applicationId: string): Promise<Row | null> {
  const row = await testKnex('id_records').where({ application_id: applicationId }).first();
  return row ? (row as Row) : null;
}

/** Oldest first, which is the order `appendStatusHistory` guarantees by spacing a millisecond. */
async function historyOf(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')) as Row[];
}

function transitions(rows: readonly Row[]): string[] {
  return rows.map((row) => `${String(row.from_status)} -> ${String(row.to_status)}`);
}

function timeOf(value: unknown): number {
  if (!(value instanceof Date)) throw new Error(`Expected a timestamp, got ${String(value)}.`);
  return value.getTime();
}

/** An open request on a student whose original stands at `released`, with `A_new` still a draft. */
async function opened(): Promise<EligibleReplacementFixture> {
  const fixture = await createEligibleReplacementFixture(app);
  if (fixture.response.status !== 200) {
    throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
  }
  return fixture;
}

/**
 * The state the brief issues against: the replacement application submitted and then approved by
 * a real administrator, both through the routes.
 */
async function issuable(): Promise<EligibleReplacementFixture> {
  const fixture = await opened();

  await submitApplication(app, fixture.student.token, fixture.newApplicationId);
  const decided = await request(app)
    .post(`${API}/applications/${fixture.newApplicationId}/decision`)
    .set('Authorization', `Bearer ${fixture.admin.token}`)
    .send({ decision: 'approve' });
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  return fixture;
}

function succeeded(response: { status: number; body: unknown }): void {
  if (response.status !== 200) {
    throw new Error(`Expected 200, got ${response.status}: ${JSON.stringify(response.body)}`);
  }
}

function issued(fixture: EligibleReplacementFixture): Promise<IssuanceResponse> {
  return issueReplacementRequest(app, fixture.admin.token, fixture.requestId);
}

/** The one thing every refusal below shares, read from the rows rather than from the response. */
async function expectNothingIssued(fixture: EligibleReplacementFixture): Promise<void> {
  expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
    status: 'open',
    reviewed_by: null,
    reviewed_by_role: null,
    reviewed_at: null,
  });
  expect(await cardOfApplication(fixture.newApplicationId)).toBeNull();
  expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'released' });
  expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
    status: 'replacement_requested',
  });
}

describe('issuing an approved replacement', () => {
  it('moves the card, both applications and the ledger, and creates one row, in one commit', async () => {
    const fixture = await issuable();
    const oldCard = await rowOf('id_records', fixture.recordId);
    const student = await rowOf('students', fixture.studentId);
    const suspended = await rowOf('id_applications', fixture.oldApplicationId);

    const response = await issued(fixture);
    succeeded(response);

    // The three objects the service says it answered with are the three rows the database holds.
    expect(response.body.request?.status).toBe('issued');
    expect(response.body.replacedApplication?.status).toBe('replaced');
    expect(response.body.record).toMatchObject({
      idNumber: oldCard.id_number,
      studentId: fixture.studentId,
      applicationId: fixture.newApplicationId,
      issueType: 'replacement',
      replacedFromRecordId: fixture.recordId,
      status: 'pending_print',
    });

    // The old card is not deleted and not rewritten. It closes, and everything it says about
    // itself - the number, the issue type, the absence of a parent - stays as Stage A found it.
    expect(await rowOf('id_records', fixture.recordId)).toMatchObject({
      status: 'replaced',
      id_number: oldCard.id_number,
      issue_type: 'new',
      replaced_from_record_id: null,
      student_id: fixture.studentId,
      application_id: fixture.oldApplicationId,
    });

    // The new card, read back from the row rather than from the writer's own returning clause.
    const replacement = await cardOfApplication(fixture.newApplicationId);
    if (!replacement) throw new Error('Issuance answered 200 and created no card.');
    expect(replacement).toMatchObject({
      id: response.body.record?.id,
      student_id: fixture.studentId,
      application_id: fixture.newApplicationId,
      issue_type: 'replacement',
      replaced_from_record_id: fixture.recordId,
      status: 'pending_print',
    });
    // There is no card-number generator in this project, so the reissue carries the number the
    // student already has, and `id_number` is not unique by 5A's decision. Both halves of that are
    // visible in these two rows.
    expect(oldCard.id_number).toBe(student.student_number);
    expect(replacement.id_number).toBe(oldCard.id_number);

    // One live card per student, which is why the closure and the insert are one transaction and
    // not two requests the office could lose between.
    const live = await testKnex('id_records')
      .where({ student_id: fixture.studentId })
      .whereIn('status', [...LIVE_CARD_STATUSES])
      .select('id');
    expect(live.map((row) => String(row.id))).toEqual([String(replacement.id)]);
    expect(await countRows('id_records', { student_id: fixture.studentId })).toBe(2);

    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'issued',
      reviewed_by: fixture.admin.id,
      reviewed_by_role: 'admin',
      // An issuance explains nothing beyond the card it produced, and `withdraw` set the
      // precedent that this column stays NULL when the actor has nothing to add.
      review_notes: null,
    });

    // `A_old` ends, and nothing else about it moves: not the submission stamp, not the verdict the
    // Phase 3 review recorded, not the snapshot the card was printed from.
    const oldApplication = await rowOf('id_applications', fixture.oldApplicationId);
    expect(oldApplication).toMatchObject({ status: 'replaced' });
    expect(oldApplication.submitted_at).toStrictEqual(suspended.submitted_at);
    expect(oldApplication.reviewed_by).toStrictEqual(suspended.reviewed_by);
    expect(oldApplication.decision_reason).toStrictEqual(suspended.decision_reason);

    const oldHistory = await historyOf(fixture.oldApplicationId);
    expect(transitions(oldHistory)).toEqual([
      ...BEFORE_ISSUANCE,
      'replacement_requested -> replaced',
    ]);
    expect(oldHistory.at(-1)).toMatchObject({
      changed_by: fixture.admin.id,
      changed_by_role: 'admin',
      // `application_status_history_reason_when_negative` accepts NULL because a card being
      // reissued is neither a refusal nor a correction. That is a database rule, and the row the
      // trigger above wrote is the proof of it.
      reason: null,
    });

    // The replacement application moves with the card cut from it, because a card that exists is
    // work the printing desk has - the same rule a first-issue card follows. It is still not a
    // judgement about that application: no verdict is written, and the review's own rows are the
    // ones the queue read.
    const newApplication = await rowOf('id_applications', fixture.newApplicationId);
    expect(newApplication).toMatchObject({ status: 'for_printing', type: 'replacement' });
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual([
      ...NEW_APPLICATION_TIMELINE,
      'approved -> for_printing',
    ]);
  });

  it('moves the superseded card through the trigger 5B added for this writer', async () => {
    // `20261107000001_id_records.ts` shipped deliberately without a `set_updated_at` trigger
    // because no column of the table had a writer. Issuance is that writer, so the maintenance
    // lives in the additive migration - and what is proved here is that the database performs it,
    // since no statement in the transaction names `updated_at`.
    const fixture = await issuable();
    const before = await rowOf('id_records', fixture.recordId);
    // The office has walked this card by now - printed, declared ready, released - so the two stamps
    // already differ, and the claim below is about the value the walk left rather than about
    // `created_at`. What is being proved is that *issuance* moves it without naming the column.
    expect(timeOf(before.updated_at)).toBeGreaterThan(timeOf(before.created_at));
    expect(before.status).toBe('released');

    succeeded(await issued(fixture));

    const after = await rowOf('id_records', fixture.recordId);
    expect(after.status).toBe('replaced');
    expect(timeOf(after.updated_at)).toBeGreaterThan(timeOf(before.created_at));

    // A row that is created rather than updated takes both stamps from the same transaction, so
    // they agree - which also says `set_updated_at()` is transaction-start time, in a place where
    // that and the statement's own clock are distinguishable.
    const created = await cardOfApplication(fixture.newApplicationId);
    if (!created) throw new Error('Issuance created no card.');
    expect(timeOf(created.updated_at)).toBe(timeOf(created.created_at));
    expect(timeOf(created.created_at)).toBeGreaterThanOrEqual(timeOf(after.updated_at));
  });

  it('answers a second issuance with the card that exists and writes nothing further', async () => {
    const fixture = await issuable();

    const first = await issued(fixture);
    const second = await issued(fixture);

    succeeded(first);
    succeeded(second);

    // The fast path: an already-issued request is not re-decided, so the second caller is handed
    // the ledger and the card the first one created.
    expect(second.body.record?.id).toBe(first.body.record?.id);
    expect(second.body.request?.status).toBe('issued');
    expect(second.body.request?.reviewedAt).toStrictEqual(first.body.request?.reviewedAt);

    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(1);
    expect(await countRows('id_records', { replaced_from_record_id: fixture.recordId })).toBe(1);
    expect(
      (await historyOf(fixture.oldApplicationId)).filter((row) => row.to_status === 'replaced'),
    ).toHaveLength(1);
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'replaced',
    });
  });
});

describe('who may issue', () => {
  it('refuses a student, another student, and nobody at all', async () => {
    const fixture = await issuable();
    const intruder = await registerStudent(app);
    const path = `${API}/replacement-requests/${fixture.requestId}/issue`;

    const asStudent = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${fixture.student.token}`)
      .send();
    const asIntruder = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${intruder.token}`)
      .send();
    const anonymousCaller = await request(app).post(path).send();

    expect(asStudent.status).toBe(403);
    expect(asIntruder.status).toBe(403);
    expect(anonymousCaller.status).toBe(401);

    // The role is decided before anything is read, so none of the three reached a refusal about
    // the request itself - and nothing was issued.
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
    await expectNothingIssued(fixture);
  });

  it('answers 404 for a request that is not there and 422 for an id that cannot be one', async () => {
    const fixture = await issuable();

    expect(
      (
        await issueReplacementRequest(
          app,
          fixture.admin.token,
          '00000000-0000-4000-8000-000000000000',
        )
      ).status,
    ).toBe(404);
    expect((await issueReplacementRequest(app, fixture.admin.token, 'not-a-uuid')).status).toBe(
      422,
    );

    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
  });
});

describe('what refuses an issuance', () => {
  it('refuses a request somebody else already ended, and says how', async () => {
    // Both closures are reachable here because the replacement application is still a draft. Once
    // it has been approved, the shared graph has no `approved -> cancelled` or `approved ->
    // rejected` edge, so an issuable request is precisely one that can no longer be closed by the
    // student or by the office - which the suite below leans on twice.
    const withdrawn = await opened();
    succeeded(await withdrawReplacementRequest(app, withdrawn.student.token, withdrawn.requestId));

    const afterWithdrawal = await issued(withdrawn);
    expect(afterWithdrawal.status).toBe(409);
    expect(afterWithdrawal.body.error?.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(afterWithdrawal.body.error?.message).toContain('withdrawn');
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);

    const rejected = await opened();
    succeeded(
      await rejectReplacementRequest(
        app,
        rejected.admin.token,
        rejected.requestId,
        'Not this one.',
      ),
    );

    const afterRejection = await issued(rejected);
    expect(afterRejection.status).toBe(409);
    expect(afterRejection.body.error?.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
  });

  for (const stage of ['draft', 'submitted'] as const) {
    it(`refuses a replacement application that is "${stage}"`, async () => {
      // Nothing supplied here: a request Stage A just opened has a draft, and the student can
      // submit it. Approval is the one step that has to be absent.
      const fixture = await opened();
      if (stage === 'submitted') {
        await submitApplication(app, fixture.student.token, fixture.newApplicationId);
      }

      const response = await issued(fixture);

      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe('REPLACEMENT_NOT_ISSUABLE');
      expect(response.body.error?.message).toContain(`"${stage}"`);
      await expectNothingIssued(fixture);
      expect(await rowOf('id_applications', fixture.newApplicationId)).toMatchObject({
        status: stage,
      });
    });
  }

  for (const cardStatus of [
    'pending_print',
    'printed',
    'ready_for_release',
    'deactivated',
    'replaced',
  ] as const) {
    it(`refuses a card that is "${cardStatus}" rather than released`, async () => {
      const fixture = await issuable();
      // Supplied rather than earned, in both directions. Two of these statuses have writers -
      // printing puts a card at `printed`, Phase 5D's readiness route at `ready_for_release` - but
      // both move a card that is still on the printer or the shelf, and this fixture's card has been
      // handed over; no sequence of requests rewinds a release. So the rewind is written here, and
      // it takes the release columns with it: `id_records_release_metadata_coherent` refuses a card
      // put back on the shelf that still claims a hand-over, which is the same rule seen from the
      // other side. `deactivated` and `replaced` keep the record - the constraint lets a closed card
      // carry the truth about the release it really had. `deactivated` is unreachable by route in this
      // fixture for a second reason: 6C's withdrawal refuses a card with an open replacement request,
      // and this one has exactly that, which is the two workflows refusing each other. The patch
      // therefore carries the moment and the capacity `id_records_deactivation_metadata_coherent`
      // demands of the status.
      const onTheShelf = ['pending_print', 'printed', 'ready_for_release'].includes(cardStatus);
      const updated = await testKnex('id_records')
        .update(
          onTheShelf
            ? {
                status: cardStatus,
                released_at: null,
                released_by: null,
                released_by_role: null,
              }
            : cardStatus === 'deactivated'
              ? { status: cardStatus, deactivated_at: new Date(), deactivated_by_role: 'admin' }
              : { status: cardStatus },
        )
        .where({ id: fixture.recordId });
      expect(updated).toBe(1);

      const response = await issued(fixture);

      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe('REPLACEMENT_NOT_ISSUABLE');
      expect(response.body.error?.message).toContain(`"${cardStatus}"`);
      // The status the test supplied is the status the refusal names, and the transaction that
      // could not run changed nothing else.
      expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: cardStatus });
      expect(await cardOfApplication(fixture.newApplicationId)).toBeNull();
      expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
        status: 'open',
        reviewed_at: null,
      });
    });
  }
});

describe('the rows the ledger names disagreeing with the ledger', () => {
  /**
   * Corrupt a row the way no route can, then ask for the card.
   *
   * `COMMENT ON COLUMN replacement_requests.student_id` states the arrangement out loud: the card
   * table has no foreign key to students, so "no database rule can compare the two. Service-level
   * validation and an integration test are the control." This block is that integration test, on
   * the rows PostgreSQL will happily accept and the transaction must not.
   */
  it('refuses a card whose denormalized student id names nobody', async () => {
    const fixture = await issuable();
    const dangling = randomUUID();
    const updated = await testKnex('id_records')
      .update({ student_id: dangling })
      .where({ id: fixture.recordId });
    expect(updated).toBe(1);

    const response = await issued(fixture);

    expect(response.status).toBe(500);
    expect(response.body.error?.code).toBe('INTERNAL_ERROR');
    await expectNothingIssued(fixture);
  });

  it('refuses a card that belongs to a different student, and prints nothing in their name', async () => {
    const fixture = await issuable();
    const other = await registerStudent(app);
    const updated = await testKnex('id_records')
      .update({ student_id: other.studentId })
      .where({ id: fixture.recordId });
    expect(updated).toBe(1);

    const response = await issued(fixture);

    expect(response.status).toBe(500);
    // The outcome all of these guards exist for. The new card's `student_id` is taken from the
    // ledger, and a card in the name of a student who never asked for one is the single row this
    // transaction must make impossible. (The old card still names that student - this test put it
    // there - so the claim is about the card that would have been printed.)
    expect(
      await countRows('id_records', { student_id: other.studentId, issue_type: 'replacement' }),
    ).toBe(0);
    await expectNothingIssued(fixture);
  });

  it('refuses a ledger that names a different student than its card', async () => {
    const fixture = await issuable();
    const other = await registerStudent(app);
    const updated = await testKnex('replacement_requests')
      .update({ student_id: other.studentId })
      .where({ id: fixture.requestId });
    expect(updated).toBe(1);

    const response = await issued(fixture);

    expect(response.status).toBe(500);
    // The ledger is the row the new card's `student_id` is copied from, so this is the corruption
    // that would have put a card in the wrong hands most directly.
    expect(
      await countRows('id_records', { student_id: other.studentId, issue_type: 'replacement' }),
    ).toBe(0);
    expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'released' });
    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'open',
    });
  });

  it('refuses a replacement application belonging to a different student', async () => {
    const fixture = await issuable();
    const other = await registerStudent(app);
    const updated = await testKnex('id_applications')
      .update({ student_id: other.studentId })
      .where({ id: fixture.newApplicationId });
    expect(updated).toBe(1);

    const response = await issued(fixture);

    expect(response.status).toBe(500);
    expect(await countRows('id_records', { student_id: other.studentId })).toBe(0);
    await expectNothingIssued(fixture);
  });

  it('refuses an original that is not suspended while the ledger is still open', async () => {
    const fixture = await issuable();
    // The state a half-finished restoration would leave behind, supplied because no route writes
    // it: the ledger says open, and the application Stage A suspended has been put back.
    const updated = await testKnex('id_applications')
      .update({ status: 'approved' })
      .where({ id: fixture.oldApplicationId });
    expect(updated).toBe(1);

    const response = await issued(fixture);

    expect(response.status).toBe(500);
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
    expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'released' });
    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'open',
    });
  });

  it('refuses a replacement application that is not a replacement', async () => {
    const fixture = await issuable();
    const updated = await testKnex('id_applications')
      .update({ type: 'new' })
      .where({ id: fixture.newApplicationId });
    expect(updated).toBe(1);

    const response = await issued(fixture);

    // `id_records.application_id` says nothing about the application's own type, so a first-issue
    // application would otherwise get a second card printed against it here.
    expect(response.status).toBe(500);
    await expectNothingIssued(fixture);
  });

  it('refuses the ids a pre-read could not have produced, at the repository', async () => {
    // Not expressible through HTTP: the service names every row from one join on the ledger, so a
    // write that disagrees with the locked ledger means a pre-read that read a different row. The
    // only way to exercise that is to call the repository the way the service does, with the wrong
    // ids - as `replacement-resolution-integration.test.ts` does for the ownership guard. These
    // are the branches that make the re-read under the lock worth the round trip.
    const fixture = await issuable();
    const repository = createReplacementsRepository(testKnex);
    const write = {
      requestId: fixture.requestId,
      studentId: fixture.studentId,
      idRecordId: fixture.recordId,
      oldApplicationId: fixture.oldApplicationId,
      newApplicationId: fixture.newApplicationId,
      actorUserId: fixture.admin.id,
      actorRole: 'admin' as const,
    };

    expect(
      await repository.issueReplacement({
        ...write,
        idRecordId: '00000000-0000-4000-8000-000000000000',
      }),
    ).toEqual({ kind: 'card_not_found' });
    expect(
      await repository.issueReplacement({ ...write, newApplicationId: fixture.oldApplicationId }),
    ).toEqual({ kind: 'ledger_disagreed', field: 'resulting_application_id' });
    expect(
      await repository.issueReplacement({ ...write, oldApplicationId: fixture.newApplicationId }),
    ).toEqual({ kind: 'ledger_disagreed', field: 'application_id' });
    expect(
      await repository.issueReplacement({
        ...write,
        requestId: '00000000-0000-4000-8000-000000000000',
      }),
    ).toEqual({ kind: 'request_not_found' });

    await expectNothingIssued(fixture);
  });
});

describe('a failure inside the transaction', () => {
  /**
   * Take an application's current photograph away.
   *
   * `id_applications_require_documents` fires on `UPDATE … OF status`, so an application whose
   * photo is no longer current cannot change status at all. It is the lever the resolution suite
   * uses for the same reason: a database rule that breaks the *last* status write, after the card
   * writes have already succeeded.
   */
  async function withdrawThePhoto(applicationId: string): Promise<void> {
    const superseded = await testKnex('student_documents')
      .update({ is_current: false, replaced_at: testKnex.raw('now()') })
      .where({ application_id: applicationId, document_type: 'photo', is_current: true });
    expect(superseded).toBe(1);
  }

  it('rolls the whole issuance back when the original application refuses to close', async () => {
    // The order this transaction exists to protect: `R_old` is already `replaced` and the new card
    // already exists when the `A_old` UPDATE is refused. A committed half of that is a student
    // holding two cards and an application that still says it is waiting for one.
    const fixture = await issuable();
    await withdrawThePhoto(fixture.oldApplicationId);
    // The stamp the office's walk left behind, taken before the transaction that is about to fail.
    const waiting = await rowOf('id_records', fixture.recordId);

    const response = await issued(fixture);

    expect(response.status).toBe(500);
    expect(response.body.error?.code).toBe('INTERNAL_ERROR');

    // The closed card is closed nowhere: the status is back, and so is the `updated_at` the
    // trigger moved - which a rolled-back write could not have left stale any more than a
    // committed one could have left it fresh.
    const oldCard = await rowOf('id_records', fixture.recordId);
    expect(oldCard).toMatchObject({ status: 'released' });
    expect(timeOf(oldCard.updated_at)).toBe(timeOf(waiting.updated_at));

    expect(await cardOfApplication(fixture.newApplicationId)).toBeNull();
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
    await expectNothingIssued(fixture);
    // Stage A's suspension row is still the last thing that ever happened to the original.
    expect(await historyOf(fixture.oldApplicationId)).toHaveLength(BEFORE_ISSUANCE.length);
  });

  it('rolls back the same way when the card insert is what the schema refuses', async () => {
    // The mirror case, and a live constraint rather than a test seam: `id_records_application_unique`
    // is one card per application, so a transaction that finds a card already named for `A_new`
    // cannot insert the one it was about to print. The decoy is `deactivated`, which keeps it out
    // of the partial live-card index and out of the way of every other rule, so the one thing it
    // breaks is the one being proved - and the abort happens between the two card writes. It carries
    // the withdrawal record because 6C's CHECK refuses a withdrawn card without one, and the decoy
    // exists to break exactly one rule.
    const fixture = await issuable();
    await insertIdRecord(fixture.studentId, fixture.newApplicationId, {
      status: 'deactivated',
      deactivated_at: new Date(),
      deactivated_by_role: 'admin',
    });

    const response = await issued(fixture);

    expect(response.status).toBe(500);
    expect(await rowOf('id_records', fixture.recordId)).toMatchObject({ status: 'released' });
    expect(await rowOf('id_applications', fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'open',
      reviewed_at: null,
    });
    expect(await historyOf(fixture.oldApplicationId)).toHaveLength(BEFORE_ISSUANCE.length);
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
  });
});

describe('the schema Stage C depends on', () => {
  /** Runs a statement expected to be refused and hands back its SQLSTATE and message. */
  async function refused(action: () => Promise<unknown>): Promise<string> {
    try {
      await action();
    } catch (error) {
      const message = String((error as Error).message);
      expect(sqlErrorCode(error), message).toMatch(/^235/);
      return message;
    }
    throw new Error('Expected PostgreSQL to refuse the statement; it accepted it.');
  }

  it('refuses a second live card for a student who has just been issued one', async () => {
    const fixture = await issuable();
    succeeded(await issued(fixture));

    // A third application so the clash is on the student and not on `application_id`, and a real
    // draft reached through the real route rather than a hand-written uuid the FK would refuse.
    // `pending_print` is the status `insertIdRecord` gives by default, and it is a live one - the
    // only rule this row can break is the one being proved, and it needs no release record to claim.
    const draft = await openDraft(app, fixture.student.token);

    const message = await refused(() => insertIdRecord(fixture.studentId, draft.id));
    expect(message).toContain('id_records_one_live_per_student');
  });

  it('refuses a second card for the application that was just issued', async () => {
    const fixture = await issuable();
    succeeded(await issued(fixture));

    // `deactivated` so the statement can only break the one-to-one and not the partial live-card
    // index as well - the ERD's `||--o|` stated as a constraint instead of as prose. The withdrawal
    // record travels with it because 6C's CHECK demands one of the status.
    const message = await refused(() =>
      insertIdRecord(fixture.studentId, fixture.newApplicationId, {
        status: 'deactivated',
        deactivated_at: new Date(),
        deactivated_by_role: 'admin',
      }),
    );
    expect(message).toContain('id_records_application_unique');
  });

  it('refuses an issued card that loses the parent it was printed from', async () => {
    const fixture = await issuable();
    succeeded(await issued(fixture));
    const card = await cardOfApplication(fixture.newApplicationId);
    if (!card) throw new Error('Issuance created no card.');

    const chain = await refused(() =>
      testKnex('id_records').update({ issue_type: 'new' }).where({ id: card.id }),
    );
    expect(chain).toContain('id_records_replacement_chain_coherent');

    // And a card cannot replace itself, which is the other half of the chain being a chain.
    const self = await refused(() =>
      testKnex('id_records').update({ replaced_from_record_id: card.id }).where({ id: card.id }),
    );
    expect(self).toContain('id_records_not_self');
  });

  it('refuses a ledger that claims an issuance nobody performed', async () => {
    const fixture = await issuable();

    // The transaction writes `reviewed_by`, `reviewed_by_role` and `reviewed_at` together with the
    // status; this is the database saying so, in the same breath as it says `issued` is a legal
    // value at all.
    const message = await refused(() =>
      testKnex('replacement_requests')
        .update({ status: 'issued' })
        .where({ id: fixture.requestId }),
    );
    expect(message).toContain('replacement_requests_resolution_coherent');
  });

  it('accepts the card number repeating, because uniqueness belongs to the application', async () => {
    const fixture = await issuable();
    succeeded(await issued(fixture));

    const number = String((await rowOf('id_records', fixture.recordId)).id_number);
    const rows = await testKnex('id_records').where({ id_number: number }).select('status');

    // Two rows, one number, one committed transaction: the repetition 5A documented as deliberate
    // is produced by Stage C and not merely tolerated by it.
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => String(row.status)).sort()).toEqual(['pending_print', 'replaced']);
  });
});

/**
 * The student's own half of eligibility, on the writer that cuts the card.
 *
 * Stage A's block in `replacement-stage-a-integration.test.ts` asks the same five questions of the
 * student's account and roster row, and the answers differ in one place worth naming: a missing
 * account is a 403 there and a refusal here. That is not an inconsistency between the gates but the
 * two callers arriving by different doors - a student is turned into a student row by
 * `resolveStudentScope`, which reads that very account, while an administrator arrives with the
 * request id and the account is one of the rows the transaction then reads.
 *
 * What the two gates share is everything else: one code, built by the same function `POST /id-records`
 * uses, so the sentence cannot disagree between the desk that queued the request and the press that
 * fills it; and a refusal that writes nothing, which `expectNothingIssued` measures row by row.
 *
 * The verified state is earned the way every other state in this file is - the office's own PATCH,
 * which is what ties `verified_by` and `verified_at` to the status. `pending` and the withdrawal are
 * supplied, and say so: no route in this build produces either.
 */
describe('the student the card is issued to', () => {
  async function accountStatusOf(studentId: string): Promise<string | null> {
    const row = await testKnex('student_accounts')
      .where({ student_id: studentId })
      .select('status')
      .first<{ status: string } | undefined>();
    return row?.status ?? null;
  }

  /** The office's verdict, by the route that is allowed to make it. */
  async function decideAccount(
    adminToken: string,
    studentId: string,
    status: string,
  ): Promise<void> {
    const response = await request(app)
      .patch(`${API}/students/${studentId}/account`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status });

    succeeded({ status: response.status, body: response.body });
    expect(await accountStatusOf(studentId)).toBe(status);
  }

  /**
   * Take the verification back, which no route can do.
   *
   * `accountStatusUpdateSchema` offers three statuses and `pending` is not among them, so the row a
   * migration leaves - paperwork approved, judgement reset - has to be supplied here. The CHECK that
   * ties a verifier and a moment to the status constrains only `verified`, so all three columns move
   * together and the read-back refuses to run a case against a row the UPDATE did not produce.
   */
  async function unverify(studentId: string): Promise<void> {
    await testKnex('student_accounts')
      .where({ student_id: studentId })
      .update({ status: 'pending', verified_by: null, verified_at: null });

    if ((await accountStatusOf(studentId)) !== 'pending') {
      throw new Error(`Refusing to test a pending account that is not pending for ${studentId}.`);
    }
  }

  /** A soft delete is a column, not a status: the login, the account and the card all stay as they were. */
  async function withdrawFromTheRoster(studentId: string): Promise<void> {
    await testKnex('students').where({ id: studentId }).update({ deleted_at: new Date() });
  }

  /**
   * What a refusal costs, beyond the four rows `expectNothingIssued` reads.
   *
   * The two counts are the ones an issuance would have moved without anyone asking: a card row for
   * `A_new` and the `approved -> for_printing` edge on its history. The timeline is compared whole,
   * oldest first, so an extra edge cannot hide behind the three the review already wrote.
   */
  async function expectNoTraceOfIssuance(fixture: EligibleReplacementFixture): Promise<void> {
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(0);
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual([
      ...NEW_APPLICATION_TIMELINE,
    ]);
    expect(await countRows('application_status_history', { to_status: 'replaced' })).toBe(0);
  }

  async function refusedStudent(fixture: EligibleReplacementFixture, about: string) {
    const refused = await issued(fixture);

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(refused.body.error?.message).toContain('This student cannot be given a card');
    expect(refused.body.error?.message).toContain(about);
    await expectNothingIssued(fixture);
    await expectNoTraceOfIssuance(fixture);
    return refused;
  }

  it('refuses an account that lost its verification after the request was opened', async () => {
    const fixture = await issuable();
    await unverify(fixture.studentId);

    // The whole point of reading this column under a lock rather than believing the pre-read: the
    // request was opened, submitted and approved while the account said `verified`, and the status
    // moved afterwards. Nothing about the paperwork changed, so the only fact left that can refuse
    // the press is the one this transaction re-reads.
    await refusedStudent(fixture, '"pending" is not a verified account');
  });

  it('refuses a rejected account and a disabled one by the same code, in words that name which', async () => {
    const fixture = await issuable();

    for (const status of ['rejected', 'disabled'] as const) {
      await decideAccount(fixture.admin.token, fixture.studentId, status);

      const refused = await refusedStudent(fixture, `"${status}" is not a verified account`);
      // One sentence, one verdict per status: the office reading this response learns which column
      // to fix, and the two refusals are not the same string.
      expect(refused.body.error?.message).not.toContain(
        status === 'rejected' ? '"disabled"' : '"rejected"',
      );
    }

    // `disabled` also locks the login and revokes the student's refresh tokens, and none of that is
    // what refused this call: the administrator who asked is a different user, still active, and the
    // 409 above is the account row speaking.
    const login = await testKnex('users')
      .where({ id: fixture.userId })
      .select('is_active')
      .first<{ is_active: boolean }>();
    expect(login.is_active).toBe(false);
  });

  it('refuses a student with no account row at all, which is where the caller makes the difference', async () => {
    const fixture = await issuable();

    // Neither a decision nor a delete-by-cascade: rejecting and disabling both keep the row, and no
    // table points at `student_accounts`, so this is the row a hand-written migration can leave out.
    // The request, the two applications and the card all still name the student, so the transaction
    // reaches its guard and answers there rather than at a student route's middleware.
    await testKnex('student_accounts').where({ student_id: fixture.studentId }).del();
    expect(await accountStatusOf(fixture.studentId)).toBeNull();

    await refusedStudent(fixture, 'the student has no account');
  });

  it('refuses a withdrawn student whose request, card and application are all in order', async () => {
    const fixture = await issuable();
    await withdrawFromTheRoster(fixture.studentId);

    // The account still says `verified`, with its verifier and its moment: the roster moved, not the
    // judgement, and the gate reads both.
    expect(await accountStatusOf(fixture.studentId)).toBe('verified');

    await refusedStudent(fixture, 'the roster row has been withdrawn');

    // Nothing about the withdrawal was written back into the paperwork it refuses.
    expect(await rowOf('students', fixture.studentId)).toMatchObject({
      deleted_at: expect.any(Date),
    });
  });

  it('issues as soon as the verification arrives, after refusing without it', async () => {
    const fixture = await issuable();
    await unverify(fixture.studentId);

    const refused = await issued(fixture);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');

    // The same administrator, the same request, the same rows - and the only difference is a verdict
    // the office has now written. A refusal leaves no poison behind: no lock is remembered, no status
    // is half-settled, and the ledger is still the `open` row that first asked.
    await decideAccount(fixture.admin.token, fixture.studentId, 'verified');
    succeeded(await issued(fixture));

    expect(await cardOfApplication(fixture.newApplicationId)).toMatchObject({
      status: 'pending_print',
      replaced_from_record_id: fixture.recordId,
    });
    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'issued',
      reviewed_by: fixture.admin.id,
    });
  });

  it('restates the card an earlier issuance created, although the account has since lost verification', async () => {
    const fixture = await issuable();
    const first = await issued(fixture);
    succeeded(first);
    const cardId = String(first.body.record?.id);
    const ledger = await rowOf('replacement_requests', fixture.requestId);

    // Eligibility is a question about an act of issuing, and there is no second act here: the ledger
    // is already `issued`, so the branch that answers is the one that hands back the card that
    // exists - below the guard, on purpose. A student de-verified the afternoon after their card was
    // cut does not un-print it, and the office's repeat call does not pretend otherwise.
    await unverify(fixture.studentId);
    const again = await issued(fixture);

    expect(again.status).toBe(200);
    expect(again.body.record?.id).toBe(cardId);
    expect(again.body.request?.status).toBe('issued');

    // The same rows, the same attribution, one card - and the account column the second call read is
    // still `pending`, which is what proves it never went looking for a lock it could have written.
    expect(await cardOfApplication(fixture.newApplicationId)).toMatchObject({
      id: cardId,
      status: 'pending_print',
    });
    expect(await countRows('id_records', { issue_type: 'replacement' })).toBe(1);
    expect(await rowOf('replacement_requests', fixture.requestId)).toMatchObject({
      status: 'issued',
      reviewed_by: ledger.reviewed_by,
      reviewed_at: ledger.reviewed_at,
    });
    expect(await accountStatusOf(fixture.studentId)).toBe('pending');
  });
});
