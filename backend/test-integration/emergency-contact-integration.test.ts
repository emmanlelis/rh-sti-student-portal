import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { sqlErrorCode, testKnex } from './support/db.js';
import {
  API,
  PASSWORD,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  setEmergencyContact,
} from './support/live-app.js';

/**
 * The emergency contact as a real PostgreSQL sees it.
 *
 * The PATCH schema is a polite version of the rule `students_emergency_contact_coherent` enforces,
 * and a polite version is exactly what a fake database cannot be held to. Three claims here are only
 * answerable against the constraint itself:
 *
 * - a contact written straight to the table, past every route, is refused when it is in pieces.
 *   No zod validator is in that path; if the CHECK were the loose `btrim(x) <> ''` form, this is
 *   the test that would notice;
 * - a row with all three columns NULL is not merely tolerated but *legal*, which is what makes both
 *   "leave the accounts that predate this alone" and "sign-up asks for nobody" schema facts rather
 *   than promises;
 * - the value that comes back out of `students` is the value that went in, on both read surfaces
 *   that are allowed to see it, and `null` on an account that never supplied one - rather than an
 *   empty string, which would print a label with nothing after it.
 *
 * `resetTestData` truncates the data tables before every test, so each test registers the student
 * whose rows it asserts on.
 */

const CONTACT = {
  name: 'Rosa Dela Cruz',
  relation: 'Mother',
  number: '+63 917 555 0180',
};

const NOTHING_ON_FILE = {
  emergency_contact_name: null,
  emergency_contact_relation: null,
  emergency_contact_number: null,
};

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

/** The three columns, read as one value, in the shape the API returns them. */
async function contactColumnsOf(studentId: string): Promise<Record<string, unknown>> {
  const row = await testKnex('students')
    .where({ id: studentId })
    .select('emergency_contact_name', 'emergency_contact_relation', 'emergency_contact_number')
    .first();
  return { ...(row ?? {}) };
}

async function expectCheckViolation(
  constraint: string,
  action: () => Promise<unknown>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    expect(sqlErrorCode(error), 'expected a CHECK violation').toBe('23514');
    const message = String((error as Error).message);
    expect(message, message).toContain(constraint);
    return;
  }
  throw new Error(`Expected PostgreSQL to refuse with 23514 naming ${constraint}; it succeeded.`);
}

describe('sign-up asks for nobody', () => {
  it('opens the account with all three columns empty', async () => {
    const student = await registerStudent(app, { seed: 1 });

    // The account works, and the office has nobody to call yet - which is the state the student
    // changes on the application, not the one that blocks them from signing up.
    expect(await contactColumnsOf(student.studentId)).toEqual(NOTHING_ON_FILE);
  });

  it('takes a body that still carries the three, and files nothing of it', async () => {
    // A stale sign-up page, a bookmarked script, a browser that resends what it had. The request
    // succeeds - the contact is not required - and none of it reaches the row, because the register
    // schema does not read those names. A refusal here would lock a student out over a field the
    // form no longer shows them.
    const response = await request(app).post(`${API}/auth/register`).send({
      studentNumber: '2026-05061',
      firstName: 'Colin',
      lastName: 'Reyes',
      dateOfBirth: '2006-01-09',
      address: 'Villaramon, Bacolod City',
      contactNumber: '+63 917 555 0199',
      emergencyContactName: CONTACT.name,
      emergencyContactRelation: CONTACT.relation,
      emergencyContactNumber: CONTACT.number,
      email: 'colin.reyes@rh-sti.edu.ph',
      password: PASSWORD,
      confirmPassword: PASSWORD,
    });

    expect(response.status).toBe(201);

    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${String(response.body.accessToken)}`);
    expect(me.status).toBe(200);
    expect(me.body.student.emergencyContact).toBeNull();

    const account = await testKnex('student_accounts')
      .where({ user_id: String(response.body.user.id) })
      .select('student_id')
      .first<{ student_id: string }>();
    expect(await contactColumnsOf(String(account?.student_id))).toEqual(NOTHING_ON_FILE);
  });

  it('keeps a contact the office already recorded on the roster row', async () => {
    // The state an import leaves behind: a roster row that came with somebody to call. No route
    // can produce it - registration writes the student and the account together - so the row is
    // inserted, with all three parts, because the CHECK would refuse it with two.
    const [recorded] = await testKnex('students')
      .insert({
        student_number: '2026-05062',
        first_name: 'Nena',
        last_name: 'Bactol',
        course: 'BS Hospitality Management',
        emergency_contact_name: 'Tasya Bactol',
        emergency_contact_relation: 'Sister',
        emergency_contact_number: '+63 917 555 0111',
      })
      .returning('id');
    const rosterId = String(recorded?.id);

    const student = await registerStudent(app, {
      studentNumber: '2026-05062',
      firstName: 'Nena',
      lastName: 'Bactol',
    });

    // The account landed on the row that already existed, and the registrar's answer survived: the
    // sign-up write fills the blanks of that row and reaches none of these three columns.
    expect(student.studentId).toBe(rosterId);
    expect(await contactColumnsOf(rosterId)).toEqual({
      emergency_contact_name: 'Tasya Bactol',
      emergency_contact_relation: 'Sister',
      emergency_contact_number: '+63 917 555 0111',
    });
  });
});

describe('the constraint, written past every route', () => {
  it('refuses a contact that is missing a part', async () => {
    const student = await registerStudent(app, { seed: 2 });
    await setEmergencyContact(app, student, CONTACT);

    await expectCheckViolation('students_emergency_contact_coherent', () =>
      testKnex('students').where({ id: student.studentId }).update({
        emergency_contact_number: null,
      }),
    );

    // Refused, so the row still holds the whole contact: no partial write survived the failure.
    expect(await contactColumnsOf(student.studentId)).toEqual({
      emergency_contact_name: CONTACT.name,
      emergency_contact_relation: CONTACT.relation,
      emergency_contact_number: CONTACT.number,
    });
  });

  it('refuses a part that is only whitespace, which is how a blank gets recorded as a fact', async () => {
    const student = await registerStudent(app, { seed: 3 });
    await setEmergencyContact(app, student, CONTACT);

    // The form trims and the schema refuses an empty string, so the only way this value reaches a
    // column is a writer that skipped both. `length(btrim(...)) > 0` is what catches it, and a
    // CHECK written as `btrim(x) <> ''` would pass on the NULL it is not supposed to describe.
    await expectCheckViolation('students_emergency_contact_coherent', () =>
      testKnex('students').where({ id: student.studentId }).update({
        emergency_contact_name: '   ',
      }),
    );
  });

  it('accepts an account that has no contact at all, which is every account sign-up opens', async () => {
    const student = await registerStudent(app, { seed: 4 });

    // All three NULL is the shape a new account is in, and it is legal: removing one alone is the
    // first test above and is refused, so "nobody has typed a contact yet" is the only blank the
    // schema admits.
    expect(await contactColumnsOf(student.studentId)).toEqual(NOTHING_ON_FILE);

    // And the read surfaces answer that shape with null rather than an invented contact.
    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${student.token}`);
    expect(me.status).toBe(200);
    expect(me.body.student.emergencyContact).toBeNull();

    const administrator = await seedAdmin(app);
    const record = await request(app)
      .get(`${API}/students/${student.studentId}`)
      .set('Authorization', `Bearer ${administrator.token}`);
    expect(record.status).toBe(200);
    expect(record.body.emergencyContact).toBeNull();
  });
});

describe('the contact reaches the people entitled to it', () => {
  it('comes back on the student’s own session and on the administrator’s record', async () => {
    const student = await registerStudent(app, { seed: 5 });
    await setEmergencyContact(app, student, CONTACT);
    const administrator = await seedAdmin(app);

    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${student.token}`);
    expect(me.status).toBe(200);
    expect(me.body.student.emergencyContact).toEqual({
      name: CONTACT.name,
      relation: CONTACT.relation,
      number: CONTACT.number,
    });

    const record = await request(app)
      .get(`${API}/students/${student.studentId}`)
      .set('Authorization', `Bearer ${administrator.token}`);
    expect(record.status).toBe(200);
    expect(record.body.emergencyContact).toEqual({
      name: CONTACT.name,
      relation: CONTACT.relation,
      number: CONTACT.number,
    });
  });

  it('is not on the roster page, where nobody has decided to open a student', async () => {
    const student = await registerStudent(app, { seed: 6 });
    await setEmergencyContact(app, student, CONTACT);
    const administrator = await seedAdmin(app);

    const list = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${administrator.token}`);
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBeGreaterThan(0);

    // Deliberate, and cheap to undo by accident: `emergencyContact` is personal data about somebody
    // who is not in the room, and the list is a work queue, not a record.
    expect(list.body.items[0]).not.toHaveProperty('emergencyContact');
  });

  it('is not for another student, and not readable without a session at all', async () => {
    const owner = await registerStudent(app, { seed: 7 });
    await setEmergencyContact(app, owner, CONTACT);
    const other = await registerStudent(app, { seed: 8 });

    const peek = await request(app)
      .get(`${API}/students/${owner.studentId}`)
      .set('Authorization', `Bearer ${other.token}`);
    expect(peek.status).toBe(403);

    const anonymous = await request(app).get(`${API}/students/${owner.studentId}`);
    expect(anonymous.status).toBe(401);

    // The row the refusals protected is still whole.
    expect(await contactColumnsOf(owner.studentId)).toMatchObject({
      emergency_contact_name: CONTACT.name,
    });
  });
});
