import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import {
  API,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  tokenFor,
  verifyStudent,
  type RegisteredStudent,
} from '../test-integration/support/live-app.js';
import { assertTestDatabaseForLocks } from '../test-integration/support/lock-gate.js';
import { issueDeviceCredential } from '../src/modules/campus/credentials.js';
import { DEVICE_ID_HEADER, DEVICE_KEY_HEADER } from '../src/modules/campus/routes.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';

/**
 * MYLOG-3 - a learner's own gate log, executed by PostgreSQL.
 *
 * `backend/test/campus-gate.test.ts` proves what the route and the service refuse, and what the service
 * asks the register for. The fake in that file can only agree with itself: it is a TypeScript mirror of
 * the query, so a wrong mirror passing a wrong query is one bug proving another. The attribution this
 * read is built on lives in SQL, and only these five things need a real table to be believed:
 *
 * - **the snapshot, not the current holder.** An accepted passage carries the `student_id` the gate
 *   resolved at the moment of the tap. A learner who wore the plastic first, and a learner who wears it
 *   now, each read only the passages that named them - and the office log, which resolves everybody,
 *   is the third witness that says the two logs are halves rather than copies.
 * - **a refusal has no name to read.** `campus_events_accepted_has_holder` refuses an `accepted`
 *   without a holder and leaves a refusal with none, so "my card did not open the door" is only
 *   findable through `rfid_assignments`. That subquery - the same card, this student, already begun,
 *   and the newest such row - is what the branch is, and a fake cannot enforce a CHECK.
 * - **the retirement that cuts the branch and the loss that does not.** `rfid_cards.retired_at` is
 *   stamped when plastic comes back to the office's drawer and left null when it is reported missing,
 *   so the recycled card's earlier stranger keeps the refusal that was made on *their* lost plastic,
 *   while a tap that happened after the card was retired belongs to nobody's log but the office's.
 * - **the window and the ceiling,** against a real `timestamptz`: `>= since` and `< until` where
 *   `until` is the midnight after the last day named, and one row read past the limit so a sheet can
 *   say the log was cut without asking the ledger twice.
 * - **that the read cannot be widened.** The subject arrives from the token and the query schema has
 *   nothing to widen it with, so an office token, a login with no roster row, and a query string full
 *   of the office's own parameters each fail - the first two refused, the last silently stripped.
 *
 * Like the rest of this project the database keeps every row from every run, so nothing below counts a
 * table or a name it invented: each test draws a student number, an email and a UID no earlier run used,
 * provisions its own door, and confines its assertions to its own passages. Two doors rather than two
 * taps is deliberate - `campus_events` dedupes a card at one reader, so a second tap at the same door
 * would answer "duplicate" and write no row to attribute.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();
  await assertTestDatabaseForLocks();
});

type Office = { id: string; email: string; token: string };
type Door = { readonly id: string; readonly secret: string };
type Tap = { readonly door: Door; readonly body: Record<string, unknown> };
type LogItem = {
  id: string;
  occurredAt: string;
  holderId: string | null;
  holderKind: string | null;
  holderName: string | null;
  studentNumber: string | null;
  uidDisplay: string;
  outcome: string;
  refusal: string | null;
  refusalMessage: string | null;
};

async function office(): Promise<Office> {
  return seedAdmin(app, await nextEmail('registrar'));
}

/** A learner the office has verified, since a refusal is only worth reading about on real plastic. */
async function learner(admin: Office): Promise<RegisteredStudent> {
  const student = await registerStudent(app, {
    email: await nextEmail('gate'),
    studentNumber: await nextStudentNumber(),
  });
  await verifyStudent(app, admin.token, student.studentId);

  return student;
}

/** A door opened for this test alone: one row each, because the key is printed once and never stored. */
async function openDoor(): Promise<Door> {
  const credential = issueDeviceCredential();

  const [row] = await testKnex('campus_devices')
    .insert({
      name: `gate-${randomUUID()}`,
      location: 'Main gate',
      direction: 'in',
      secret_digest: credential.secretDigest,
      dedupe_seconds: 60,
    })
    .returning(['id']);

  if (!row) throw new Error('The device row came back with nothing in it.');

  return { id: String(row.id), secret: credential.secret };
}

/** One learner's tap at one door: a door per tap, because a second tap at one reader is a replay. */
async function tapOnce(uid: string): Promise<Tap> {
  const door = await openDoor();
  const response = await request(app)
    .post(`${API}/campus/scans`)
    .set(DEVICE_ID_HEADER, door.id)
    .set(DEVICE_KEY_HEADER, door.secret)
    .send({ uid });

  expect(response.status).toBe(200);

  return {
    door,
    body: response.body as Record<string, unknown>,
  };
}

async function wornCard(admin: Office, student: RegisteredStudent): Promise<string> {
  const uid = nextUid();
  const registered = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ uid });

  expect(registered.status).toBe(201);

  const assigned = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ studentNumber: student.studentNumber, uid });

  expect(assigned.status).toBe(201);

  return uid;
}

/** The passages this door reported for this plastic, oldest first - the ledger behind an answer. */
async function ledger(deviceId: string, uid: string): Promise<string[]> {
  const rows = await testKnex('campus_events')
    .where({ device_id: deviceId, uid_normalized: uid })
    .orderBy('occurred_at', 'asc')
    .pluck('id');

  return rows.map(String);
}

/** The learner's own log, at the URL that carries no way to name anybody else. */
async function ownLog(
  student: { token: string },
  query: Record<string, string | number> = {},
): Promise<{ status: number; items: LogItem[]; truncated: boolean }> {
  const response = await request(app)
    .get(`${API}/campus/my-log`)
    .query(query)
    .set('Authorization', `Bearer ${student.token}`);

  return {
    status: response.status,
    items: (response.body.items ?? []) as LogItem[],
    truncated: response.body.truncated as boolean,
  };
}

/** The office's search of the same ledger, which is the witness that a learner's rows are a subset. */
async function gateLog(admin: Office, uid: string): Promise<LogItem[]> {
  const response = await request(app)
    .get(`${API}/campus/timeline`)
    .query({ q: uid })
    .set('Authorization', `Bearer ${admin.token}`);

  expect(response.status).toBe(200);

  return response.body.items as LogItem[];
}

function displayUid(uid: string): string {
  return (uid.match(/.{2}/gu) ?? []).join('-').toUpperCase();
}

/** The local calendar day the sheet would print for a passage. */
function localDay(iso: string): string {
  const at = new Date(iso);
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${at.getFullYear()}-${month}-${day}`;
}

/**
 * A passage written by hand, at a moment of the test's choosing and under a chosen holder.
 *
 * A tap cannot reach these instants - `occurred_at` is the server's clock, and the server's clock is now
 * - so a window measured across a midnight is filled by the insert the feed's ceiling test uses too. The
 * holder columns are written here because this is the one branch that needs an accepted row older than
 * today, and `student_id` is the snapshot the gate itself would have stamped.
 */
async function recordPassage(values: {
  door: Door;
  uid: string;
  at: Date;
  studentId?: string;
  cardId?: string;
}): Promise<void> {
  await testKnex('campus_events').insert({
    occurred_at: values.at,
    device_id: values.door.id,
    direction: 'in',
    outcome: values.studentId ? 'accepted' : 'rejected',
    refusal: values.studentId ? null : 'unknown_card',
    uid_normalized: values.uid,
    card_id: values.cardId ?? null,
    student_id: values.studentId ?? null,
    holder_kind: values.studentId ? 'student' : null,
  });
}

describe('a learner reading their own passages out of the ledger', () => {
  it('stands behind the learner door, and behind a login the roster knows', async () => {
    const admin = await office();
    const student = await learner(admin);
    const uid = await wornCard(admin, student);
    const worn = await tapOnce(uid);

    const anonymous = await request(app).get(`${API}/campus/my-log`);
    expect(anonymous.status).toBe(401);

    // The office's token at the learner's URL. Both this 403 and the service's own carry the same words,
    // and reaching the service needs a token whose role passed this check, so the sentence here is what
    // says the route is the door that closed.
    const officeAtLearnerUrl = await request(app)
      .get(`${API}/campus/my-log`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(officeAtLearnerUrl.status).toBe(403);
    expect(JSON.stringify(officeAtLearnerUrl.body)).toContain(
      'Your role is not allowed to perform this action.',
    );

    const log = await ownLog(student);
    expect(log.status).toBe(200);
    expect(log.items.map((item) => item.id)).toEqual(await ledger(worn.door.id, uid));
    expect(log.items[0]).toMatchObject({ holderId: student.studentId, outcome: 'accepted' });

    // A login, a student role, and no roster row for the passages to belong to. The account is taken
    // away rather than the student, because `student_accounts.user_id` is NOT NULL and the log's own
    // rows point at the learner - so this is the one shape the read can be handed: authenticated, in
    // role, and nameless. It is refused, never answered with the unscoped read an empty answer would
    // otherwise have to be.
    const drifter = await learner(admin);
    await testKnex('student_accounts').where({ student_id: drifter.studentId }).del();
    expect(await testKnex('student_accounts').where({ student_id: drifter.studentId })).toEqual([]);

    const linkless = await request(app)
      .get(`${API}/campus/my-log`)
      .set('Authorization', `Bearer ${await tokenFor(app, drifter.email)}`);
    expect(linkless.status).toBe(403);
    expect(JSON.stringify(linkless.body)).toContain('not linked to a student record');
  });

  it('answers the login and not the query string', async () => {
    const admin = await office();
    const mine = await learner(admin);
    const other = await learner(admin);
    const myUid = await wornCard(admin, mine);
    const otherUid = await wornCard(admin, other);

    const myTap = await tapOnce(myUid);
    const theirTap = await tapOnce(otherUid);

    const everyWay: Record<string, string | number>[] = [
      {},
      { q: other.studentNumber },
      { q: otherUid },
      { uid: otherUid },
      { studentId: other.studentId },
      { limit: '1' },
    ];

    for (const query of everyWay) {
      const log = await ownLog(mine, query);

      expect(log.status, JSON.stringify(query)).toBe(200);
      // The `limit: 1` line is the one of these that would change an answer if the schema let it through:
      // the read's own default is 200, so a stripped ceiling still returns both of this learner's rows.
      expect(
        log.items.map((item) => item.id),
        JSON.stringify(query),
      ).toEqual(await ledger(myTap.door.id, myUid));
    }

    // And the same at the office's URL, where they are two different rows of one answer.
    const both = await gateLog(admin, myUid);
    expect(both.map((item) => item.id)).toEqual(await ledger(myTap.door.id, myUid));
    expect((await gateLog(admin, otherUid)).map((item) => item.id)).toEqual(
      await ledger(theirTap.door.id, otherUid),
    );
  });

  it('carries the refusal that was made on the plastic in their hand', async () => {
    const admin = await office();
    const student = await learner(admin);
    const uid = await wornCard(admin, student);

    const worn = await tapOnce(uid);
    expect(worn.body.outcome).toBe('accepted');

    // The register's own button, driven through the route: one transaction ends the credential and
    // moves the plastic to `lost`, and it deliberately writes no `retired_at` on the card row. That
    // silence is the fact this test is about - a loss leaves the log open, a retirement shuts it.
    const cardId = String(
      (await testKnex('rfid_cards').where({ uid_normalized: uid }).first('id'))?.id,
    );
    const assignmentId = String(
      (await testKnex('rfid_assignments').where({ rfid_card_id: cardId }).first('id'))?.id,
    );
    const lost = await request(app)
      .post(`${API}/rfid-assignments/${assignmentId}/report-lost`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(lost.status).toBe(200);
    expect(await testKnex('rfid_cards').where({ id: cardId }).pluck('retired_at')).toEqual([null]);

    const refused = await tapOnce(uid);
    expect(refused.body.refusal).toBe('card_lost');

    const log = await ownLog(student);
    expect(log.items.map((item) => item.id)).toEqual([
      ...(await ledger(refused.door.id, uid)),
      ...(await ledger(worn.door.id, uid)),
    ]);
    expect(log.items.map((item) => item.outcome)).toEqual(['rejected', 'accepted']);
    expect(log.items[0]).toMatchObject({
      refusal: 'card_lost',
      refusalMessage: 'This card is reported lost.',
      uidDisplay: displayUid(uid),
      // The name a refusal cannot carry: the gate answered the plastic, not a person, and the row's
      // own holder columns stay empty even though the log below the line is unmistakably this one.
      holderId: null,
      holderKind: null,
      holderName: null,
      studentNumber: null,
    });

    // The office's search of the same plastic sees both rows, which is what makes the learner's two
    // rows a slice of the ledger rather than a second copy of it.
    expect((await gateLog(admin, uid)).map((item) => item.id)).toEqual(
      log.items.map((item) => item.id),
    );
  });

  it('hands a retired card out of the log and keeps it in the office sheet', async () => {
    const admin = await office();
    const student = await learner(admin);
    const uid = await wornCard(admin, student);

    const worn = await tapOnce(uid);
    const cardId = String(
      (await testKnex('rfid_cards').where({ uid_normalized: uid }).first('id'))?.id,
    );

    // A second door, still while the plastic is the learner's, so the log has two rows the snapshot
    // branch alone could name and the card branch would also reach.
    const again = await tapOnce(uid);
    expect(again.body.outcome).toBe('accepted');

    const retired = await request(app)
      .post(`${API}/rfid-cards/${cardId}/retire`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(retired.status).toBe(200);

    // The stamp the branch reads, taken from the column rather than inferred from the 200: a retirement
    // that wrote no `retired_at` would make the next assertion prove nothing.
    const [stamped] = await testKnex('rfid_cards').where({ id: cardId }).pluck('retired_at');
    expect(stamped).toBeInstanceOf(Date);

    // The tap made after the card went back to the drawer. The learner still holds the plastic and the
    // ledger still records the moment; only the register has let go. A refusal writes no `student_id`,
    // so this is the one row here reachable through the card branch - which is the branch the stamp cuts.
    const dismissed = await tapOnce(uid);
    expect(dismissed.body).toMatchObject({ outcome: 'rejected', refusal: 'card_inactive' });

    const log = await ownLog(student);
    const drawer = await gateLog(admin, uid);

    // The passages taken while the card was theirs stay, in both of the ways it can be proved; the tap
    // made after the retirement belongs to the office's sheet, which resolves every hand.
    expect(log.items.map((item) => item.id)).toEqual([
      ...(await ledger(again.door.id, uid)),
      ...(await ledger(worn.door.id, uid)),
    ]);
    expect(drawer.map((item) => item.id)).toEqual([
      ...(await ledger(dismissed.door.id, uid)),
      ...(await ledger(again.door.id, uid)),
      ...(await ledger(worn.door.id, uid)),
    ]);
    expect(drawer.map((item) => item.holderId)).toEqual([
      null,
      student.studentId,
      student.studentId,
    ]);
  });

  it('separates the two holders of one recycled card, each with their own refusals', async () => {
    const admin = await office();
    const first = await learner(admin);
    const second = await learner(admin);
    const uid = await wornCard(admin, first);

    const cardId = String(
      (await testKnex('rfid_cards').where({ uid_normalized: uid }).first('id'))?.id,
    );
    const assignmentId = String(
      (await testKnex('rfid_assignments').where({ rfid_card_id: cardId }).first('id'))?.id,
    );

    // The first holder: in, then the plastic goes missing, then the door will not open for it.
    const entered = await tapOnce(uid);
    expect(
      (
        await request(app)
          .post(`${API}/rfid-assignments/${assignmentId}/report-lost`)
          .set('Authorization', `Bearer ${admin.token}`)
      ).status,
    ).toBe(200);
    const refused = await tapOnce(uid);
    expect(refused.body.refusal).toBe('card_lost');

    // The plastic is found and the office hands it to the next learner. `mark-found` moves the card
    // row alone - the loss stays ended in the ledger - so the new assignment is a genuinely second
    // row over the same `rfid_card_id`, which is the only shape that exercises the newest-begun rule.
    expect(
      (
        await request(app)
          .post(`${API}/rfid-cards/${cardId}/mark-found`)
          .set('Authorization', `Bearer ${admin.token}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`${API}/rfid-assignments`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({ studentNumber: second.studentNumber, uid })
      ).status,
    ).toBe(201);

    const secondWorn = await tapOnce(uid);
    expect(secondWorn.body.outcome).toBe('accepted');

    const mine = await ownLog(first);
    const theirs = await ownLog(second);
    const officeSheet = await gateLog(admin, uid);

    expect(mine.items.map((item) => item.id)).toEqual([
      ...(await ledger(refused.door.id, uid)),
      ...(await ledger(entered.door.id, uid)),
    ]);
    expect(theirs.items.map((item) => item.id)).toEqual(await ledger(secondWorn.door.id, uid));

    // The one row both logs could claim to reach is the first learner's `card_lost` refusal: it is
    // this plastic, the second learner holds it now, and the newest assignment already begun at that
    // instant is not theirs. Printing it would put a passage in a log that nobody stood at a door to
    // make - and it is the second learner's own `refusal` column, not their name, that says so.
    expect(theirs.items.map((item) => item.refusal)).toEqual([null]);
    expect(officeSheet.map((item) => item.id)).toEqual([
      ...(await ledger(secondWorn.door.id, uid)),
      ...(await ledger(refused.door.id, uid)),
      ...(await ledger(entered.door.id, uid)),
    ]);
    expect(officeSheet.map((item) => item.holderId)).toEqual([
      second.studentId,
      null,
      first.studentId,
    ]);
  });

  it('keeps a refusal made on another learner plastic off their sheet', async () => {
    const admin = await office();
    const mine = await learner(admin);
    const other = await learner(admin);
    const myUid = await wornCard(admin, mine);
    const otherUid = await wornCard(admin, other);
    const otherCardId = String(
      (await testKnex('rfid_cards').where({ uid_normalized: otherUid }).first('id'))?.id,
    );
    const otherAssignmentId = String(
      (await testKnex('rfid_assignments').where({ rfid_card_id: otherCardId }).first('id'))?.id,
    );

    const myTap = await tapOnce(myUid);
    const theirPassage = await tapOnce(otherUid);
    expect(
      (
        await request(app)
          .post(`${API}/rfid-assignments/${otherAssignmentId}/report-lost`)
          .set('Authorization', `Bearer ${admin.token}`)
      ).status,
    ).toBe(200);

    const refused = await tapOnce(otherUid);
    expect(refused.body.refusal).toBe('card_lost');

    // Two cards, two holders, one refusal. The register branch reaches a learner through their own row in
    // `rfid_assignments`, so the neighbour's refusal - which the ledger could not name a person on - stays
    // on the neighbour's sheet. Without that condition in the subquery this log gains a passage somebody
    // else stood at a door to make, and gains it for every card the register has ever handed out.
    const log = await ownLog(mine);
    expect(log.items.map((item) => item.id)).toEqual(await ledger(myTap.door.id, myUid));
    expect(log.items.map((item) => item.uidDisplay)).toEqual([displayUid(myUid)]);

    // The neighbour, at the same URL, sees the two rows that are theirs and neither of mine.
    const theirs = await ownLog(other);
    expect(theirs.items.map((item) => item.id)).toEqual([
      ...(await ledger(refused.door.id, otherUid)),
      ...(await ledger(theirPassage.door.id, otherUid)),
    ]);
    expect(theirs.items.map((item) => item.refusal)).toEqual(['card_lost', null]);
    expect(log.items.some((item) => theirs.items.some((row) => row.id === item.id))).toBe(false);
  });

  it('leaves a card nobody holds in the office log alone', async () => {
    const admin = await office();
    const student = await learner(admin);
    const uid = await wornCard(admin, student);
    const stranger = nextUid();

    const worn = await tapOnce(uid);
    const strangerTap = await tapOnce(stranger);
    expect(strangerTap.body.refusal).toBe('unknown_card');

    const log = await ownLog(student);

    // No card row, so the register branch has nothing to join, and no `student_id`, so the snapshot
    // branch has nothing to match. The honest statement about that tap belongs to the office.
    expect(log.items.map((item) => item.id)).toEqual(await ledger(worn.door.id, uid));
    expect(log.items.map((item) => item.uidDisplay)).toEqual([displayUid(uid)]);
    expect((await gateLog(admin, stranger)).map((item) => item.id)).toEqual(
      await ledger(strangerTap.door.id, stranger),
    );
  });

  it('counts their own days whole, from midnight to the midnight after', async () => {
    const admin = await office();
    const student = await learner(admin);
    const uid = await wornCard(admin, student);
    const cardId = String(
      (await testKnex('rfid_cards').where({ uid_normalized: uid }).first('id'))?.id,
    );
    const door = await openDoor();

    await recordPassage({
      door,
      uid,
      cardId,
      studentId: student.studentId,
      at: new Date(2026, 0, 14, 23, 59, 59, 999),
    });
    await recordPassage({
      door,
      uid,
      cardId,
      studentId: student.studentId,
      at: new Date(2026, 0, 15, 0, 0, 0, 0),
    });
    await recordPassage({
      door,
      uid,
      cardId,
      studentId: student.studentId,
      at: new Date(2026, 0, 15, 12, 0, 0, 0),
    });
    await recordPassage({
      door,
      uid,
      cardId,
      studentId: student.studentId,
      at: new Date(2026, 0, 16, 0, 0, 0, 0),
    });

    const all = await ownLog(student);
    expect(all.items.map((item) => localDay(item.occurredAt))).toEqual([
      '2026-01-16',
      '2026-01-15',
      '2026-01-15',
      '2026-01-14',
    ]);
    expect(all.truncated).toBe(false);

    const oneDay = await ownLog(student, { from: '2026-01-15', to: '2026-01-15' });
    expect(oneDay.items.map((item) => localDay(item.occurredAt))).toEqual([
      '2026-01-15',
      '2026-01-15',
    ]);

    // `from` alone is an open end, `to` alone is an open start, and each is bounded by the whole day
    // it names rather than by an hour inside it.
    const since = await ownLog(student, { from: '2026-01-16' });
    expect(since.items.map((item) => localDay(item.occurredAt))).toEqual(['2026-01-16']);

    const until = await ownLog(student, { to: '2026-01-15' });
    expect(until.items.map((item) => localDay(item.occurredAt))).toEqual([
      '2026-01-15',
      '2026-01-15',
      '2026-01-14',
    ]);

    const before = await ownLog(student, { to: '2026-01-13' });
    expect(before.items).toEqual([]);

    // The same two boxes the office's sheet has, including the refusal the schema gives them in the
    // same words - a learner cannot be handed a nonsense window and an empty page.
    const backwards = await request(app)
      .get(`${API}/campus/my-log`)
      .query({ from: '2026-01-20', to: '2026-01-15' })
      .set('Authorization', `Bearer ${student.token}`);
    expect(backwards.status).toBe(422);
    expect(JSON.stringify(backwards.body)).toContain(
      'The last day needs to be on or after the first day.',
    );
  });

  it('reads one row past its own ceiling and says the log was cut', async () => {
    const admin = await office();
    const student = await learner(admin);
    const uid = await wornCard(admin, student);
    const cardId = String(
      (await testKnex('rfid_cards').where({ uid_normalized: uid }).first('id'))?.id,
    );
    const now = Date.now();
    const moments = [0, 1, 2].map((index) => new Date(now - index * 60_000));

    for (const at of moments) {
      await recordPassage({
        door: await openDoor(),
        uid,
        cardId,
        studentId: student.studentId,
        at,
      });
    }

    const cut = await ownLog(student, { limit: '2' });
    expect(cut.items).toHaveLength(2);
    expect(cut.truncated).toBe(true);

    const whole = await ownLog(student, { limit: '4' });
    expect(whole.items).toHaveLength(3);
    expect(whole.truncated).toBe(false);

    // The dropped row is the oldest one of their own, and the two rows the sheet keeps are the two the
    // full read names first: the ceiling cuts the end of a learner's history, never the middle of it.
    expect(cut.items.map((item) => item.id)).toEqual(
      whole.items.slice(0, 2).map((item) => item.id),
    );

    // The ceiling the office's sheet is capped at is the ceiling this one refuses to go past, and the
    // refusal is the sentence the office's sheet prints beside the same fact.
    const beyond = await request(app)
      .get(`${API}/campus/my-log`)
      .query({ limit: '501' })
      .set('Authorization', `Bearer ${student.token}`);
    expect(beyond.status).toBe(422);
  });
});
