import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Knex } from 'knex';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import {
  API,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  verifyStudent,
  type RegisteredStudent,
} from '../test-integration/support/live-app.js';
import { issueDeviceCredential } from '../src/modules/campus/credentials.js';
import { DEVICE_ID_HEADER, DEVICE_KEY_HEADER } from '../src/modules/campus/routes.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';
import { assertRfidDatabase, expectCode, expectGuardRefusal, type Row } from './support/rfid-db.js';

/**
 * DF-3 - the erasure ticket, executed by PostgreSQL.
 *
 * `backend/test/rfid.test.ts` proves the route's vocabulary: the outcome mapping, who may ask, which
 * statuses are refused, and what the office is told back. What an in-memory array cannot prove is the
 * half of this feature that lives in the database at all - `20261130000001_record_erasure` did not add
 * a route, it added a door in four guards, and a door is only worth what its lock is worth:
 *
 * - **the guards still refuse.** Every DELETE here is attempted with no ticket first, and answered with
 *   the register's own sentence. The migration's promise is that nothing changed for the ninety-nine
 *   statements in a request that are not the erase.
 * - **one ticket opens three tables for one card.** The same transaction that erases its own plastic is
 *   refused the passage log of a card it was never given leave to touch, which is the difference between
 *   an erasure and a way to switch the guards off.
 * - **the door is a `DELETE` and nothing else.** An `UPDATE` refused with the ticket in hand is the proof
 *   that `app.erase_rfid_of` admits one branch rather than one transaction.
 * - **the ticket is `is_local`.** Held inside a transaction, empty on the next statement outside it: a
 *   value that outlived its transaction would sit on a pooled connection and answer for whichever request
 *   drew that connection next.
 * - **the ticket does not reach the foreign keys.** `replacement_of_assignment_id ... ON DELETE RESTRICT`
 *   is a separate protection, and the erase holds a ticket while it meets one.
 *
 * The route-level cases then erase for real, and read the result back out of the tables rather than out of
 * the response: the credential, the visit and the passages made with the plastic are gone, a row the erase
 * cannot name survives, the account behind the credential stays, and the number printed on the erased card
 * goes back into the register as fresh plastic.
 *
 * This project never resets, so every assertion is about a row this test created, by its own primary key or
 * its own UID. The ticket cases roll their transactions back, which is what lets them delete committed
 * evidence without destroying it for the file that runs next. The one count is a self-comparison - the
 * retired shelf's `total` on either side of one erasure.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();
  await assertRfidDatabase();
});

type Office = { id: string; email: string; token: string };
type Door = { readonly id: string; readonly secret: string };

const SIX_HOURS = 6 * 3_600_000;

/** The refusal `20261112000001` wrote, and `20261130000001` kept for every statement but the erase. */
const REGISTER_REFUSAL =
  'rfid_cards is a register of evidence: a card that exists is retired or voided, never deleted.';
const LEDGER_REFUSAL =
  'rfid_assignments is a ledger of evidence: an assignment is replaced, retired or lost, never deleted.';
const GATE_REFUSAL = 'campus_events is append-only; DELETE is not allowed';

async function office(): Promise<Office> {
  return seedAdmin(app, await nextEmail('registrar'));
}

async function learner(admin: Office): Promise<RegisteredStudent> {
  const student = await registerStudent(app, {
    email: await nextEmail('erase'),
    studentNumber: await nextStudentNumber(),
  });
  await verifyStudent(app, admin.token, student.studentId);
  return student;
}

async function register(admin: Office, uid: string, visitorPass = false): Promise<string> {
  const response = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send(visitorPass ? { uid, visitorPass: true } : { uid });

  expect(response.status).toBe(201);
  return String(response.body.card.id);
}

/** Register and hand over: the credential a student walks to a door with. */
async function wornCard(
  admin: Office,
  student: RegisteredStudent,
): Promise<{ uid: string; cardId: string; assignmentId: string }> {
  const uid = nextUid();
  const cardId = await register(admin, uid);
  const response = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ studentNumber: student.studentNumber, uid });

  expect(response.status).toBe(201);
  return { uid, cardId, assignmentId: String(response.body.assignment.id) };
}

async function retire(admin: Office, cardId: string): Promise<request.Response> {
  return request(app)
    .post(`${API}/rfid-cards/${cardId}/retire`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send();
}

function erase(admin: Office, cardId: string) {
  return request(app)
    .delete(`${API}/rfid-cards/${cardId}/purge`)
    .set('Authorization', `Bearer ${admin.token}`);
}

async function retired(admin: Office): Promise<request.Response> {
  return request(app)
    .get(`${API}/rfid-cards/retired`)
    .query({ perPage: '100' })
    .set('Authorization', `Bearer ${admin.token}`);
}

async function openDoor(): Promise<Door> {
  const credential = issueDeviceCredential();

  const [row] = await testKnex('campus_devices')
    .insert({
      name: `erase-${randomUUID()}`,
      location: 'Main gate',
      direction: 'in',
      secret_digest: credential.secretDigest,
      dedupe_seconds: 60,
    })
    .returning(['id']);

  if (!row) throw new Error('The device row came back with nothing in it.');

  return { id: String(row.id), secret: credential.secret };
}

function tap(door: Door, uid: string) {
  return request(app)
    .post(`${API}/campus/scans`)
    .set(DEVICE_ID_HEADER, door.id)
    .set(DEVICE_KEY_HEADER, door.secret)
    .send({ uid });
}

/** The passages the gate logged against this card, sorted so a comparison is about the set. */
async function eventsOf(cardId: string): Promise<string[]> {
  const rows = await testKnex('campus_events').where({ card_id: cardId }).select('id');
  return rows.map((row: Row) => String(row.id)).sort();
}

async function eventRow(id: string): Promise<Row | undefined> {
  return testKnex('campus_events').where({ id }).first<Row>();
}

async function cardRow(cardId: string): Promise<Row | undefined> {
  return testKnex('rfid_cards').where({ id: cardId }).first<Row>();
}

async function assignmentRow(id: string): Promise<Row | undefined> {
  return testKnex('rfid_assignments').where({ id }).first<Row>();
}

/** The book's rows for one card - the shelf's `total` counts the register, never the visits. */
async function bookRow(cardId: string): Promise<string[]> {
  const rows = await testKnex('visitors').where({ rfid_card_id: cardId }).select('id');
  return rows.map((row: Row) => String(row.id));
}

/** A booked visit, written straight to the book because this suite has no desk route to write it. */
async function bookPass(values: { cardId: string; adminId: string }): Promise<string> {
  const [row] = await testKnex('visitors')
    .insert({
      full_name: 'Tres Ocampo',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfid_card_id: values.cardId,
      valid_from: new Date(Date.now() - 60_000),
      valid_until: new Date(Date.now() + SIX_HOURS),
      issued_by: values.adminId,
      issued_by_role: 'admin',
    })
    .returning('id');

  return String(row?.id);
}

/**
 * A statement run inside a transaction that is always rolled back, returning what it threw.
 *
 * The rollback is what makes a guard proof honest here: the erasure is demonstrated against committed
 * evidence, and that evidence is still in the register when the next file reads it.
 */
async function inTransaction(run: (trx: Knex.Transaction) => Promise<unknown>): Promise<unknown> {
  const trx = await testKnex.transaction();
  try {
    await run(trx);
    return undefined;
  } catch (error) {
    return error;
  } finally {
    await trx.rollback();
  }
}

/** The transaction-local ticket an erasure carries, naming one `rfid_cards` row. */
async function ticketFor(trx: Knex.Transaction, cardId: string): Promise<void> {
  await trx.raw("SELECT set_config('app.erase_rfid_of', ?, true)", [cardId]);
}

async function heldTicket(trx: Knex.Transaction | typeof testKnex): Promise<string> {
  const held = await trx.raw<{ rows: { ticket: string | null }[] }>(
    "SELECT current_setting('app.erase_rfid_of', true) AS ticket",
  );
  return String(held.rows[0]?.ticket ?? '');
}

/** The words PostgreSQL spoke, for a refusal caught inside a transaction. */
function words(error: unknown): string {
  return String((error as Error | null)?.message ?? error ?? '');
}

/** The whole number as the desk reads it: two digits at a time, nothing withheld. */
function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-').toUpperCase();
}

describe('what every statement but the erase still meets', () => {
  it('refuses a bare DELETE on the gate log, the ledger and the register', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);
    const door = await openDoor();
    await tap(door, worn.uid);

    await expectGuardRefusal(
      () => testKnex('campus_events').where({ card_id: worn.cardId }).del(),
      GATE_REFUSAL,
    );
    await expectGuardRefusal(
      () => testKnex('rfid_assignments').where({ rfid_card_id: worn.cardId }).del(),
      LEDGER_REFUSAL,
    );
    // The register's own sentence rather than `23503`: the guard is a BEFORE trigger, so the card's
    // dependants never get the chance to be the reason the statement failed.
    await expectGuardRefusal(
      () => testKnex('rfid_cards').where({ id: worn.cardId }).del(),
      REGISTER_REFUSAL,
    );

    expect(await cardRow(worn.cardId)).toBeDefined();
    expect(await assignmentRow(worn.assignmentId)).toBeDefined();
    expect(await eventsOf(worn.cardId)).toHaveLength(1);
  });

  it('refuses to erase plastic that never left service', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);

    const refused = await erase(admin, worn.cardId);

    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/only a retired card can be erased/iu);
    expect(await cardRow(worn.cardId)).toBeDefined();
    expect(await assignmentRow(worn.assignmentId)).toBeDefined();
  });
});

describe('the ticket, at the door of each guard', () => {
  it('opens all three guards for the card it names', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);
    const passUid = nextUid();
    const passCardId = await register(admin, passUid, true);
    await bookPass({ cardId: passCardId, adminId: admin.id });
    const door = await openDoor();
    await tap(door, passUid);
    await tap(door, worn.uid);

    // A pass's plastic: events, then the book, then the card. Nothing here is committed.
    expect(
      await inTransaction(async (trx) => {
        await ticketFor(trx, passCardId);
        await trx('campus_events').where({ card_id: passCardId }).del();
        await trx('visitors').where({ rfid_card_id: passCardId }).del();
        await trx('rfid_cards').where({ id: passCardId }).del();
      }),
    ).toBeUndefined();

    // Worn plastic: the ledger row goes between the passage and the card, which is the order the
    // foreign keys demand - a card with a credential naming it cannot leave, ticket or not.
    expect(
      await inTransaction(async (trx) => {
        await ticketFor(trx, worn.cardId);
        await trx('campus_events').where({ card_id: worn.cardId }).del();
        await trx('rfid_assignments').where({ rfid_card_id: worn.cardId }).del();
        await trx('rfid_cards').where({ id: worn.cardId }).del();
      }),
    ).toBeUndefined();

    // The rollback, not the erasure, is why these rows are still here.
    expect(await cardRow(worn.cardId)).toBeDefined();
    expect(await cardRow(passCardId)).toBeDefined();
    expect(await eventsOf(worn.cardId)).toHaveLength(1);
    expect(await bookRow(passCardId)).toHaveLength(1);
  });

  it('refuses a second card from inside the first card’s transaction', async () => {
    const admin = await office();
    const holder = await learner(admin);
    const other = await learner(admin);
    const mine = await wornCard(admin, holder);
    const stranger = await wornCard(admin, other);
    const door = await openDoor();
    await tap(door, mine.uid);
    await tap(door, stranger.uid);

    // A ticket that wandered. If holding one card's erasure opened the whole gate log, the office would
    // have a way to un-write passages it never asked to destroy, in the transaction of one it did.
    const refused = await inTransaction(async (trx) => {
      await ticketFor(trx, mine.cardId);
      await trx('campus_events').where({ card_id: mine.cardId }).del();
      await trx('rfid_assignments').where({ rfid_card_id: mine.cardId }).del();
      await trx('rfid_cards').where({ id: mine.cardId }).del();
      await trx('campus_events').where({ card_id: stranger.cardId }).del();
    });

    await expectCode(refused, '23514');
    expect(words(refused)).toContain(GATE_REFUSAL);

    expect(await eventsOf(stranger.cardId)).toHaveLength(1);
    expect(await cardRow(stranger.cardId)).toBeDefined();
  });

  it('opens a DELETE and no other branch', async () => {
    const admin = await office();
    const holder = await learner(admin);
    const stranger = await learner(admin);
    const worn = await wornCard(admin, holder);
    const door = await openDoor();
    await tap(door, worn.uid);
    const passages = await testKnex('campus_events').where({ card_id: worn.cardId }).select('id');
    const passageId = String((passages[0] as Row)?.id);

    // The gate log's guard admits the ticket in its DELETE branch alone, so an UPDATE of the same row
    // the office could legally destroy still meets the append-only rule the migration did not touch.
    const edited = await inTransaction(async (trx) => {
      await ticketFor(trx, worn.cardId);
      await trx('campus_events').where({ id: passageId }).update({ outcome: 'rejected' });
    });
    await expectCode(edited, '23514');
    expect(words(edited)).toContain('campus_events is append-only; UPDATE is not allowed');

    // The ledger's whitelist is equally untouched by the ticket: `student_id` was never an editable
    // column, and an erase is not a licence to move a credential to a different person first.
    const rewritten = await inTransaction(async (trx) => {
      await ticketFor(trx, worn.cardId);
      await trx('rfid_assignments').where({ id: worn.assignmentId }).update({
        student_id: stranger.studentId,
      });
    });
    await expectCode(rewritten, '23514');
    expect(words(rewritten)).toContain('rfid_assignments columns are not editable once written');
  });

  it('dies with the transaction that set it', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);

    let inside = '';
    await inTransaction(async (trx) => {
      await ticketFor(trx, worn.cardId);
      inside = await heldTicket(trx);
    });

    expect(inside).toBe(worn.cardId);

    // `is_local`, so a pooled connection cannot hand an open door to the next request.
    expect(await heldTicket(testKnex)).toBe('');
    await expectGuardRefusal(
      () => testKnex('rfid_cards').where({ id: worn.cardId }).del(),
      REGISTER_REFUSAL,
    );
  });

  it('does not reach past a foreign key', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);
    const newerUid = nextUid();
    await register(admin, newerUid);

    const replaced = await request(app)
      .post(`${API}/rfid-assignments/${worn.assignmentId}/replace`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ studentId: student.studentId, uid: newerUid });
    expect(replaced.status).toBe(200);

    // The ticket answers the write guard, and the guard is what stood between this statement and the
    // register. The key is a different protection: no card leaves while a newer credential names its
    // assignment as where it came from.
    const stranded = await inTransaction(async (trx) => {
      await ticketFor(trx, worn.cardId);
      await trx('rfid_assignments').where({ id: worn.assignmentId }).del();
    });

    await expectCode(stranded, '23503', 'rfid_assignments_replacement_of_assignment_id_fkey');
    expect(await assignmentRow(worn.assignmentId)).toBeDefined();
  });
});

describe('the erase the shelf offers', () => {
  it('erases a worn card, its credential and its passage, and says how much it took', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);
    const door = await openDoor();
    const tapped = await tap(door, worn.uid);
    expect(tapped.body.outcome).toBe('accepted');
    const passages = await testKnex('campus_events').where({ card_id: worn.cardId }).select('id');
    const passageId = String((passages[0] as Row)?.id);

    expect((await retire(admin, worn.cardId)).status).toBe(200);
    const before = await retired(admin);
    expect(before.status).toBe(200);

    const response = await erase(admin, worn.cardId);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      purged: true,
      uidDisplay: displayUid(worn.uid),
      assignmentsErased: 1,
      visitsErased: 0,
      eventsErased: 1,
    });

    // The display form is the only shape the number leaves in.
    expect(JSON.stringify(response.body)).not.toContain(worn.uid);

    expect(await cardRow(worn.cardId)).toBeUndefined();
    expect(await assignmentRow(worn.assignmentId)).toBeUndefined();
    expect(await eventRow(passageId)).toBeUndefined();
    expect(await eventsOf(worn.cardId)).toEqual([]);

    // The person the credential was named on is not part of the plastic.
    expect(await testKnex('students').where({ id: student.studentId }).first()).toBeDefined();

    // The shelf both loses the card and counts losing it, against the number it printed a moment ago.
    const after = await retired(admin);
    expect((after.body.items as Row[]).some((row) => row.id === worn.cardId)).toBe(false);
    expect(Number(after.body.total)).toBe(Number(before.body.total) - 1);
  });

  it('takes the visit book with the pass, and another card’s visit with its own plastic', async () => {
    const admin = await office();
    const passUid = nextUid();
    const passCardId = await register(admin, passUid, true);
    const visitorId = await bookPass({ cardId: passCardId, adminId: admin.id });
    await tap(await openDoor(), passUid);

    const strangerUid = nextUid();
    const strangerCardId = await register(admin, strangerUid, true);
    const strangerVisit = await bookPass({ cardId: strangerCardId, adminId: admin.id });
    await tap(await openDoor(), strangerUid);
    const strangerEvents = await testKnex('campus_events')
      .where({ card_id: strangerCardId })
      .select('id');
    const strangerPassage = String((strangerEvents[0] as Row)?.id);

    expect((await retire(admin, passCardId)).status).toBe(200);

    const response = await erase(admin, passCardId);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      visitsErased: 1,
      eventsErased: 1,
      assignmentsErased: 0,
    });

    expect(await testKnex('visitors').where({ id: visitorId }).first()).toBeUndefined();
    expect(await eventsOf(passCardId)).toEqual([]);

    // The next card along keeps its booking, its passage and the link between them: an erasure is about
    // one piece of plastic, and the blanking of a departed visit is a different protection.
    const untouched = await testKnex('visitors').where({ id: strangerVisit }).first<Row>();
    expect(untouched?.rfid_card_id).toBe(strangerCardId);
    expect(await eventsOf(strangerCardId)).toEqual([strangerPassage].sort());
    expect(await eventRow(strangerPassage)).toMatchObject({
      visitor_id: strangerVisit,
      card_id: strangerCardId,
    });
  });

  it('leaves a passage it cannot name', async () => {
    const admin = await office();
    const uid = nextUid();

    // The gate met this number before the register did, so the refusal it logged has no card to hang it
    // on - `campus_events_card_resolution` is what makes that column null rather than wrong.
    const door = await openDoor();
    await tap(door, uid);
    const nameless = await testKnex('campus_events')
      .where({ uid_normalized: uid, card_id: null })
      .select('id');
    const namelessId = String((nameless[0] as Row)?.id);

    const cardId = await register(admin, uid);
    expect((await retire(admin, cardId)).status).toBe(200);

    const response = await erase(admin, cardId);

    expect(response.status).toBe(200);
    expect(response.body.eventsErased).toBe(0);

    // The erasure's predicate is `WHERE card_id = <card>`, so the row that names nobody sits outside it,
    // and the log still says the gate was asked about this number once.
    expect(await eventRow(namelessId)).toMatchObject({ card_id: null, refusal: 'unknown_card' });
  });

  it('refuses a card a newer credential chains through, then lets both go in order', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);
    const newerUid = nextUid();
    await register(admin, newerUid);

    const replaced = await request(app)
      .post(`${API}/rfid-assignments/${worn.assignmentId}/replace`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ studentId: student.studentId, uid: newerUid });
    expect(replaced.status).toBe(200);
    const newerCardId = String(replaced.body.card.id);

    // The replacement retired the predecessor's card, so this is the state the shelf actually shows:
    // retired plastic whose history a live credential runs through.
    expect((await cardRow(worn.cardId))?.stock_status).toBe('retired');

    const blocked = await erase(admin, worn.cardId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('RFID_CARD_HAS_SUCCESSOR');

    const shelf = await retired(admin);
    const flagged = (shelf.body.items as Row[]).find((row) => row.id === worn.cardId);
    expect(flagged).toMatchObject({ hasSuccessor: true, hasVisits: false });

    // The refusal destroyed nothing, which is the whole claim the flag above makes for the button.
    expect(await assignmentRow(worn.assignmentId)).toBeDefined();
    expect(await cardRow(worn.cardId)).toBeDefined();

    expect((await retire(admin, newerCardId)).status).toBe(200);
    const successor = await erase(admin, newerCardId);
    expect(successor.status).toBe(200);
    expect(successor.body).toMatchObject({ purged: true, assignmentsErased: 1 });

    // With the successor's ledger row gone, the link that RESTRICTed the predecessor went with it.
    const predecessor = await erase(admin, worn.cardId);
    expect(predecessor.status).toBe(200);
    expect(predecessor.body).toMatchObject({ purged: true, assignmentsErased: 1 });

    expect(await cardRow(newerCardId)).toBeUndefined();
    expect(await cardRow(worn.cardId)).toBeUndefined();
  });

  it('answers 404 for plastic it does not hold, and again for its own replay', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);
    expect((await retire(admin, worn.cardId)).status).toBe(200);

    const missing = await erase(admin, '00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('RFID card was not found.');

    expect((await erase(admin, worn.cardId)).status).toBe(200);

    // The second erasure is not a no-op answering zero of everything: the office asked to destroy a row
    // that is already destroyed, and there is no shelf left to speak for it.
    const replay = await erase(admin, worn.cardId);
    expect(replay.status).toBe(404);
    expect(replay.body.error.message).toBe('RFID card was not found.');
  });

  it('gives the erased number back to the register as fresh plastic', async () => {
    const admin = await office();
    const student = await learner(admin);
    const worn = await wornCard(admin, student);
    expect((await retire(admin, worn.cardId)).status).toBe(200);
    expect((await erase(admin, worn.cardId)).status).toBe(200);

    // A worn card's UID is not reusable while its row exists - `RFID_UID_NOT_REUSABLE` - so this
    // registration is the read-back that the unique index keeps no ghost of the erased plastic.
    const again = await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ uid: worn.uid });

    expect(again.status).toBe(201);
    expect(String(again.body.card.id)).not.toBe(worn.cardId);
    expect(again.body.card.stockStatus).toBe('in_stock');

    expect(
      await testKnex('rfid_assignments').where({ rfid_card_id: worn.cardId }).first(),
    ).toBeUndefined();
    expect(await testKnex('students').where({ id: student.studentId }).first()).toBeDefined();
  });
});
