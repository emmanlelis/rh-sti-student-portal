import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { sqlErrorCode, testKnex } from './support/db.js';
import { assertTestDatabaseForLocks, gateRows, race, type Gate } from './support/lock-gate.js';
import {
  API,
  COMPLETE_INFORMATION,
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
  createEligibleReplacementFixture,
  issueReplacementRequest,
  submitApplication,
  type EligibleReplacementFixture,
} from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * The Learner Reference Number printed on the front of a card, against PostgreSQL.
 *
 * `backend/test/id-records-lrn.test.ts` proves the guard order, the twelve-digit rule, the one-learner
 * rule and the write-everything-else-stays contract on the in-memory fake. Five things can only be
 * measured on the database the feature writes to:
 *
 * - **whether the schema rule and the column rule agree.** The same regex is written twice - once in
 *   `identifiers.ts`, once in the CHECK this migration adds - and the unit suite can only compare the
 *   formulas. Here each refusal the API makes is pushed straight at the table as well, and the value
 *   the API stores is read out of the column as text.
 * - **whether an absence is NULL.** `DEFAULT ''` would satisfy a `lrn ~ '^[0-9]{12}$'` CHECK written
 *   carelessly, and an empty string on the student's screen reads as "this learner has no LRN" - a
 *   claim about a person rather than about a card. The column spelling is what settles it.
 * - **whether the number reaches the student.** The reported bug is a virtual ID with an empty LRN
 *   line: the read path must select the new column and carry it out through `GET /me`, which the fake
 *   cannot show because the fake *is* the row.
 * - **whether a card that already left the office still takes it.** The released card is the case the
 *   office is catching up on, and it is reached here by the real journey - print, readiness, hand-over
 *   - rather than by an UPDATE.
 * - **whether one number really stays one learner's.** The owner's ruling of 2026-11-24 is carried by a
 *   read the fake cannot run: an advisory lock over the number and a join from the card to the learner
 *   behind it. Here the lock is measured as a wait that actually happened, the clash is measured across
 *   two committed transactions that overlap on purpose, and the allowance - one learner, two cards - is
 *   measured on a card the issuance route produced rather than on one a test declared.
 *
 * Everything is earned through routes: registration, the two uploads, the verification, the submit,
 * the approval, `POST /id-records`.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to key a number onto a card on "${name}".`);
  }
});

const LRN = '107949150106';

type Desk = {
  readonly student: RegisteredStudent;
  readonly adminToken: string;
  readonly applicationId: string;
  readonly recordId: string;
};

function sendLrn(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/id-records/${recordId}/lrn`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

/** The column as PostgreSQL holds it, in the only spelling that distinguishes NULL from ''. */
async function lrnColumn(recordId: string): Promise<'NULL' | string> {
  const rows = await testKnex('id_records').select('lrn').where({ id: recordId });
  const row = rows[0] as { lrn: string | null } | undefined;
  if (!row) throw new Error(`No card ${recordId}.`);
  return row.lrn ?? 'NULL';
}

/** A write aimed at the table rather than the API, to ask what the CHECK itself says. */
async function storeLrnDirectly(recordId: string, value: string): Promise<'stored' | string> {
  try {
    await testKnex('id_records').update({ lrn: value }).where({ id: recordId });
    return 'stored';
  } catch (error) {
    const code = sqlErrorCode(error);
    if (code !== '23514') throw error;
    return String((error as { constraint?: unknown }).constraint);
  }
}

async function cardRow(recordId: string): Promise<Record<string, unknown>> {
  const row = await testKnex('id_records').where({ id: recordId }).first();
  if (!row) throw new Error(`No card ${recordId}.`);
  return row as Record<string, unknown>;
}

async function countWhere(table: string, where: Record<string, unknown>): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/** A student, the office's judgement, and the card the desk is now holding. */
async function cardOnTheDesk(): Promise<Desk> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);

  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  await verifyStudent(app, admin.token, student.studentId);
  await submitApplication(app, student.token, draft.id);

  const decided = await request(app)
    .post(`${API}/applications/${draft.id}/decision`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ decision: 'approve' });
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  const created = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ applicationId: draft.id });
  if (created.status !== 200) {
    throw new Error(`Card creation failed: ${created.status} ${JSON.stringify(created.body)}`);
  }

  return {
    student,
    adminToken: admin.token,
    applicationId: draft.id,
    recordId: String(created.body.record.id),
  };
}

describe('a number the office keys at the desk', () => {
  it('lands in the column as twelve digits and comes back on every read', async () => {
    const desk = await cardOnTheDesk();
    expect(await lrnColumn(desk.recordId)).toBe('NULL');

    const saved = await sendLrn(desk.adminToken, desk.recordId, { lrn: LRN });

    expect(saved.status).toBe(200);
    expect(saved.body.record.lrn).toBe(LRN);
    expect(await lrnColumn(desk.recordId)).toBe(LRN);

    const queue = await request(app)
      .get(`${API}/id-records?status=pending_print`)
      .set('Authorization', `Bearer ${desk.adminToken}`);
    expect(queue.status).toBe(200);
    const item = (queue.body.items as Record<string, unknown>[]).find(
      (row) => row.id === desk.recordId,
    );
    expect(item?.lrn).toBe(LRN);

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${desk.student.token}`);
    expect(me.status).toBe(200);
    // The reported bug, closed at the only surface the student can see: the number has to be selected
    // by the student's own read, not merely present in the table.
    expect(me.body.idRecords[0].lrn).toBe(LRN);
    expect(me.body.liveIdRecord.lrn).toBe(LRN);
  });

  it('clears back to NULL, never to an empty string', async () => {
    const desk = await cardOnTheDesk();
    await sendLrn(desk.adminToken, desk.recordId, { lrn: LRN });

    const cleared = await sendLrn(desk.adminToken, desk.recordId, { lrn: null });

    expect(cleared.status).toBe(200);
    expect(cleared.body.record.lrn).toBeNull();
    // An empty string would read as a claim that the learner has no LRN; NULL is the honest statement
    // that nobody has keyed one onto this card.
    expect(await lrnColumn(desk.recordId)).toBe('NULL');
    expect((await cardRow(desk.recordId)).lrn).toBeNull();
  });

  it('writes the number and nothing else about the card', async () => {
    const desk = await cardOnTheDesk();
    const before = await cardRow(desk.recordId);
    const ledger = await countWhere('application_status_history', {
      application_id: desk.applicationId,
    });

    expect((await sendLrn(desk.adminToken, desk.recordId, { lrn: LRN })).status).toBe(200);

    const after = await cardRow(desk.recordId);
    for (const [column, value] of Object.entries(before)) {
      if (column === 'lrn') continue;
      if (column === 'updated_at') {
        expect((value as Date).getTime()).toBeLessThan((after[column] as Date).getTime());
        continue;
      }
      expect(after[column], `${column} moved with the number`).toEqual(value);
    }

    // A number is not a decision about the request and not a pass at the printer.
    expect(
      await countWhere('application_status_history', { application_id: desk.applicationId }),
    ).toBe(ledger);
    expect(await countWhere('id_print_events', { id_record_id: desk.recordId })).toBe(0);
    expect(after.status).toBe('pending_print');
  });
});

describe('the twelve-digit rule and the column agree', () => {
  it.each([
    ['eleven digits', '10794915010'],
    ['thirteen digits', '1079491501061'],
    ['a dash in it', '107-949-150-106'],
    ['a letter in it', '10794915010A'],
    ['an empty string', ''],
  ] as const)('the API and the CHECK both refuse %s', async (_label, value) => {
    const desk = await cardOnTheDesk();

    const refused = await sendLrn(desk.adminToken, desk.recordId, { lrn: value });

    expect(refused.status).toBe(422);
    expect(refused.body.error.details[0]).toMatchObject({ path: 'lrn' });
    // The same value aimed at the table, which is the half that makes the two rules one rule: a CHECK
    // narrower than the API hides a desk whose Save button fails for reasons nobody can see.
    expect(await storeLrnDirectly(desk.recordId, value)).toBe('id_records_lrn_shape');
    expect(await lrnColumn(desk.recordId)).toBe('NULL');
  });

  it('stores a padded number trimmed, and accepts the trimmed form in the column', async () => {
    const desk = await cardOnTheDesk();

    const saved = await sendLrn(desk.adminToken, desk.recordId, { lrn: ` ${LRN} ` });

    expect(saved.status).toBe(200);
    expect(await lrnColumn(desk.recordId)).toBe(LRN);
    expect(await storeLrnDirectly(desk.recordId, LRN)).toBe('stored');
  });
});

describe('a card that has already left the office', () => {
  it('still takes its number, which is the case the office is catching up on', async () => {
    const desk = await cardOnTheDesk();
    await advanceCard(app, desk.adminToken, desk.recordId, 'released');

    const framed = await request(app)
      .patch(`${API}/id-records/${desk.recordId}/framing`)
      .set('Authorization', `Bearer ${desk.adminToken}`)
      .send({ photo: { zoom: 1, offsetX: 0, offsetY: 0 }, signature: null });
    expect(framed.status).toBe(409);
    expect(framed.body.error.code).toBe('ID_RECORD_NOT_FRAMEABLE');

    const keyed = await sendLrn(desk.adminToken, desk.recordId, { lrn: LRN });

    // The whole correction in one exchange: the picture is closed on a released card and the number is
    // not, because the number is checked against the plastic the student is holding.
    expect(keyed.status).toBe(200);
    expect(keyed.body.record).toMatchObject({ status: 'released', lrn: LRN });
    expect(await lrnColumn(desk.recordId)).toBe(LRN);

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${desk.student.token}`);
    expect(me.body.idRecords[0]).toMatchObject({ id: desk.recordId, status: 'released', lrn: LRN });
  });
});

/**
 * Hold the lock a number takes on the write path, on a connection of the harness's own.
 *
 * {@link gateRows} parks a transaction on a row, and a number is not a row - so this is the same shape
 * with the statement the write uses, spelled the same way, which is what makes a backend that queues
 * here a backend queued on the number and on nothing else. It writes nothing and rolls back.
 */
async function gateNumber(lrn: string): Promise<Gate> {
  const trx = await testKnex.transaction();
  const pid = await trx.raw<{ rows: { pid: string | number }[] }>('SELECT pg_backend_pid() AS pid');
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [lrn]);

  let held = true;
  return {
    pid: Number(pid.rows[0]?.pid),
    release: async () => {
      if (!held) return;
      held = false;
      await trx.rollback();
    },
  };
}

/** Every card in the register carrying the number, in the order they took it. */
async function cardsHolding(lrn: string): Promise<string[]> {
  const rows = await testKnex('id_records')
    .where({ lrn })
    .select<{ id: string }[]>('id')
    .orderBy('updated_at', 'asc');
  return rows.map((row) => String(row.id));
}

/**
 * The learner's second card, produced by the replacement journey rather than declared.
 *
 * Stage A, the review and the issuance are all requests, so the successor is the row the workflow
 * writes: one student, its own application, and a `replaced` word on the card it stands in for.
 */
async function issuedReplacement(
  fixture: EligibleReplacementFixture,
): Promise<{ readonly recordId: string; readonly applicationId: string }> {
  await submitApplication(app, fixture.student.token, fixture.newApplicationId);

  const decided = await request(app)
    .post(`${API}/applications/${fixture.newApplicationId}/decision`)
    .set('Authorization', `Bearer ${fixture.admin.token}`)
    .send({ decision: 'approve' });
  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  const issued = await issueReplacementRequest(app, fixture.admin.token, fixture.requestId);
  if (issued.status !== 200) {
    throw new Error(`Issuance failed: ${JSON.stringify(issued.body)}`);
  }

  return {
    recordId: String(issued.body.record?.id),
    applicationId: String(issued.body.record?.applicationId),
  };
}

describe('one number belongs to one learner', () => {
  it('refuses digits another learner’s card carries and names the learner who holds them', async () => {
    const holder = await cardOnTheDesk();
    const rival = await cardOnTheDesk();
    expect((await sendLrn(holder.adminToken, holder.recordId, { lrn: LRN })).status).toBe(200);

    const refused = await sendLrn(rival.adminToken, rival.recordId, { lrn: LRN });

    // The sentence the office reads has to name the card it has to go and look at.
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_LRN_TAKEN');
    expect(refused.body.error.message).toContain(holder.student.studentNumber);
    expect(refused.body.error.message).not.toContain(rival.student.studentNumber);

    // The refusal wrote nothing, so the register still holds the number once.
    expect(await cardsHolding(LRN)).toEqual([holder.recordId]);
    expect(await lrnColumn(rival.recordId)).toBe('NULL');

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${rival.student.token}`);
    expect(me.status).toBe(200);
    expect(me.body.idRecords[0]).toMatchObject({ id: rival.recordId, lrn: null });
  });

  it('lets one learner carry the number onto the card that replaces their first', async () => {
    // Stage A first, then the number: the desk keys a lost card's reference after the request is
    // already open, which is the order a catch-up takes, and the write is allowed at every status.
    const fixture = await createEligibleReplacementFixture(app);
    expect((await sendLrn(fixture.admin.token, fixture.recordId, { lrn: LRN })).status).toBe(200);

    const successor = await issuedReplacement(fixture);

    // Issuance copies the learner and the printed number, not the reference - so the desk has to key
    // it again, and that re-keying is exactly what a whole-column rule would have made impossible.
    expect(await lrnColumn(successor.recordId)).toBe('NULL');

    const keyed = await sendLrn(fixture.admin.token, successor.recordId, { lrn: LRN });

    expect(keyed.status).toBe(200);
    expect(keyed.body.record).toMatchObject({ id: successor.recordId, lrn: LRN });
    expect(await cardsHolding(LRN)).toHaveLength(2);

    // The two rows are one learner's, which is the only reason the pair is allowed to exist: the rule
    // compares the application's student, and a card that repeats a number across two students is the
    // refusal above.
    const owners = await testKnex('id_applications')
      .whereIn('id', [fixture.oldApplicationId, successor.applicationId])
      .select<{ student_id: string }[]>('student_id');
    expect(owners).toHaveLength(2);
    expect(owners.map((row) => row.student_id)).toEqual([fixture.studentId, fixture.studentId]);
  });

  it('waits on the number before it asks the register about it', async () => {
    // The claim under test is an order of statements: lock the number, then read who holds it. Held
    // backwards, two desks could each read an empty register and both write. A gate the write does not
    // queue behind makes that order invisible, so `race` fails rather than passing quietly.
    await assertTestDatabaseForLocks();

    const holder = await cardOnTheDesk();
    const rival = await cardOnTheDesk();
    expect((await sendLrn(holder.adminToken, holder.recordId, { lrn: LRN })).status).toBe(200);

    const gate = await gateNumber(LRN);
    try {
      const [refused] = await race(
        gate,
        [() => sendLrn(rival.adminToken, rival.recordId, { lrn: LRN })],
        '%pg_advisory_xact_lock%',
      );

      expect(refused?.status).toBe(409);
      expect(await cardsHolding(LRN)).toEqual([holder.recordId]);
    } finally {
      await gate.release();
    }
  });

  it('gives the number to one of two desks that key it at the same moment', async () => {
    await assertTestDatabaseForLocks();

    const one = await cardOnTheDesk();
    const two = await cardOnTheDesk();

    // Both callers are parked on their own card row, so both are released together and each finds the
    // other already inside the number. One of them is told no; the register is left holding one card.
    const claims = await race(
      await gateRows('id_records', [one.recordId, two.recordId]),
      [
        async () => {
          const answered = await sendLrn(one.adminToken, one.recordId, { lrn: LRN });
          return {
            recordId: one.recordId,
            status: answered.status,
            code: (answered.body?.error?.code ?? null) as string | null,
          };
        },
        async () => {
          const answered = await sendLrn(two.adminToken, two.recordId, { lrn: LRN });
          return {
            recordId: two.recordId,
            status: answered.status,
            code: (answered.body?.error?.code ?? null) as string | null,
          };
        },
      ],
      '%id_records%for update%',
    );

    expect(claims.map((claim) => claim.status).sort((a, b) => a - b)).toEqual([200, 409]);

    const winner = claims.find((claim) => claim.status === 200);
    const loser = claims.find((claim) => claim.status === 409);
    if (!winner || !loser) throw new Error(`Neither caller won: ${JSON.stringify(claims)}`);

    expect(loser.code).toBe('ID_RECORD_LRN_TAKEN');
    // The one claim the rule exists for, read out of the table rather than from the answers: two
    // committed writes of one number to two learners is the state this whole feature refuses.
    expect(await cardsHolding(LRN)).toEqual([winner.recordId]);
  });
});
