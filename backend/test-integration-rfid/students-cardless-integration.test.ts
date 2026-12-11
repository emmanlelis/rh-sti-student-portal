import type { Express } from 'express';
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
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';

/**
 * The roster's card question, executed by PostgreSQL.
 *
 * `?card=none` is one `NOT EXISTS` inside the builder that feeds both the rows and the count, and the
 * three things worth proving are all SQL rather than JavaScript: that the clause reads
 * `rfid_assignments.status` and nothing else - so a lost, retired or replaced card puts the student
 * back in the list while they still hold no working plastic; that an existence test does not multiply
 * a page the way a join to the same table would, which matters because a replacement chain is several
 * rows for one student; and that `total` narrows with the rows, since the screen prints that number
 * beside the toggle instead of asking for it twice.
 *
 * This is also the only place the filter can be tested at all. The shared project's `resetTestData`
 * cannot remove a committed `rfid_assignments` row without its `TRUNCATE … CASCADE` refusing, so an
 * assignment written there would break every test after it; this project has no reset, which is why
 * every assertion below is about a student this file registered, found by the number it drew, and
 * never about how many rows the table holds.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

type Office = { id: string; email: string; token: string };

type Body = {
  items: { studentNumber: string }[];
  total: number;
  totalPages: number;
};

async function office(): Promise<Office> {
  return seedAdmin(app, await nextEmail('registrar'));
}

async function verifiedStudent(admin: Office): Promise<RegisteredStudent> {
  const student = await registerStudent(app, {
    email: await nextEmail('student'),
    studentNumber: await nextStudentNumber(),
  });
  await verifyStudent(app, admin.token, student.studentId);
  return student;
}

/** Tag the plastic and put it in a pocket, both through the routes the desk uses. */
async function giveCard(
  admin: Office,
  student: RegisteredStudent,
): Promise<{ assignmentId: string; uid: string }> {
  const uid = nextUid();

  const card = await request(app)
    .post(`${API}/rfid-cards`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ uid });
  expect(card.status).toBe(201);

  const assignment = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ studentNumber: student.studentNumber, uid });
  expect(assignment.status).toBe(201);

  return { assignmentId: String(assignment.body.assignment.id), uid };
}

async function end(
  admin: Office,
  assignmentId: string,
  move: 'report-lost' | 'retire',
): Promise<void> {
  const response = await request(app)
    .post(`${API}/rfid-assignments/${assignmentId}/${move}`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send();

  expect(response.status).toBe(200);
}

/**
 * One student's row, asked for the way the screen asks: the number typed into the search box, with
 * the toggle's clause appended. The number is unique, so `total` is either 0 or 1 and cannot be
 * confused with the size of the roster.
 */
async function rowOf(admin: Office, studentNumber: string, extra = ''): Promise<Body> {
  const response = await request(app)
    .get(`${API}/students?search=${encodeURIComponent(studentNumber)}${extra}`)
    .set('Authorization', `Bearer ${admin.token}`);

  expect(response.status).toBe(200);
  return response.body as Body;
}

async function statusesOf(studentId: string): Promise<string[]> {
  const rows = await testKnex('rfid_assignments')
    .where({ student_id: studentId })
    .orderBy('created_at')
    .select('status');
  return rows.map((row) => String(row.status));
}

describe('who the card question leaves in the list', () => {
  it('keeps a student who has never held plastic, and refuses a value that is not the question', async () => {
    const admin = await office();
    const student = await registerStudent(app, {
      email: await nextEmail('student'),
      studentNumber: await nextStudentNumber(),
    });

    const asked = await rowOf(admin, student.studentNumber, '&card=none');
    const plain = await rowOf(admin, student.studentNumber);

    // No account decision was ever made about this student, and it changes nothing: the question is
    // about the card in their hand, and a roster row with no login is still a row with no card.
    expect(asked.items.map((row) => row.studentNumber)).toEqual([student.studentNumber]);
    expect(asked.total).toBe(1);
    expect(plain.total).toBe(1);

    const refused = await request(app)
      .get(`${API}/students?card=some`)
      .set('Authorization', `Bearer ${admin.token}`);

    expect(refused.status).toBe(422);
    expect(refused.body.error.details[0].path).toBe('card');
  });

  it('takes the student out while the card is live and puts them back when it is reported lost', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const { assignmentId } = await giveCard(admin, student);

    const held = await rowOf(admin, student.studentNumber, '&card=none');
    const listed = await rowOf(admin, student.studentNumber);

    expect(listed.total).toBe(1);
    expect(held).toMatchObject({ items: [], total: 0, totalPages: 1 });

    await end(admin, assignmentId, 'report-lost');

    // Back on the list because the rule is the owner's *no live credential* rule of 2026-11-28: the
    // row is still there, closed, and the plastic is gone - which is exactly the student the office
    // needs to see when it asks who is waiting for a card.
    const lost = await rowOf(admin, student.studentNumber, '&card=none');
    expect(lost.total).toBe(1);
    expect(await statusesOf(student.studentId)).toEqual(['lost']);
  });

  it('counts one student once across a replacement chain, and holds them out until no card is live', async () => {
    const admin = await office();
    const student = await verifiedStudent(admin);
    const first = await giveCard(admin, student);

    const secondUid = nextUid();
    await request(app)
      .post(`${API}/rfid-cards`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ uid: secondUid });
    const replaced = await request(app)
      .post(`${API}/rfid-assignments/${first.assignmentId}/replace`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ studentId: student.studentId, uid: secondUid });
    expect(replaced.status).toBe(200);

    // Two assignment rows, one student row, `total` one: an existence test rather than a join is what
    // keeps the page length and the count equal, and the student stays out because the newest card is
    // live even though the first one was closed.
    const both = await rowOf(admin, student.studentNumber);
    expect(both.items).toHaveLength(1);
    expect(both.total).toBe(1);
    expect(await rowOf(admin, student.studentNumber, '&card=none')).toMatchObject({ total: 0 });
    expect(await statusesOf(student.studentId)).toEqual(['replaced', 'assigned']);

    await end(admin, String(replaced.body.assignment.id), 'retire');

    // Now nothing is live - a `replaced` predecessor and a `retired` successor - and the student is
    // waiting for plastic again, which a rule that looked at any row would have hidden for good.
    expect(await rowOf(admin, student.studentNumber, '&card=none')).toMatchObject({
      items: [{ studentNumber: student.studentNumber }],
      total: 1,
    });
    expect(await statusesOf(student.studentId)).toEqual(['replaced', 'retired']);
  });
});

describe('the card question inside a section', () => {
  it('narrows the queue it is asked from rather than replacing it', async () => {
    const admin = await office();
    const waiting = await registerStudent(app, {
      email: await nextEmail('student'),
      studentNumber: await nextStudentNumber(),
    });
    const carded = await verifiedStudent(admin);
    await giveCard(admin, carded);

    const pendingCardless = await rowOf(
      admin,
      waiting.studentNumber,
      '&accountStatus=pending&card=none',
    );
    const verifiedCardless = await rowOf(
      admin,
      carded.studentNumber,
      '&accountStatus=verified&card=none',
    );
    const verifiedAlone = await rowOf(admin, carded.studentNumber, '&accountStatus=verified');

    // The pending student answers both questions; the carded one answers the section and not the
    // toggle, and the count follows the pair rather than the section alone.
    expect(pendingCardless.total).toBe(1);
    expect(verifiedCardless).toMatchObject({ items: [], total: 0 });
    expect(verifiedAlone.total).toBe(1);
  });
});
