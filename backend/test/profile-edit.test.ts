import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PHONE_MESSAGE } from '@rh-sti/shared';

import {
  API,
  COMPLETE_INFORMATION,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  testPasswordHash,
  TEST_PASSWORD,
  type TestApp,
} from './support/make-test-app.js';

/**
 * The student correcting their own roster row, on the in-memory graph.
 *
 * The fake has no `users_email_unique` index and no `CHECK` on the columns, so those are proved
 * against PostgreSQL in `profile-edit-integration.test.ts`. What belongs here is everything in front
 * of the storage: which boxes a student may write and which they may not, what a body that is not a
 * whole profile costs, whose login an address can be moved onto, and the claim the whole design rests
 * on - that a profile edit changes the record and never the paperwork frozen beside it.
 *
 * The three columns the account was verified against - the first name, the last name and the birthday -
 * are refused by being left out of the write rather than by an error the student could argue with, on
 * the same precedent the student number already sets on this route. The office reaches the same route
 * for the same columns, which is what makes the rule about the actor and not about the field.
 *
 * That last one is the reason this suite is worth having at all. `id_applications.information` is what
 * a reviewer judged; a save here that quietly rewrote it would put words on an approved application
 * that nobody approved.
 */

const { juan, maria, admin } = people;

/** Every box the route takes, filled - the shape one request must carry. */
const PROFILE = {
  firstName: 'Juan',
  middleName: 'Dela Cruz',
  lastName: 'Alvarez',
  email: 'juan@rh-sti.edu.ph',
  course: 'BS Information Technology',
  yearLevel: '3',
  address: 'Purok 4, Brgy. Alungon',
  contactNumber: '+63 917 555 0142',
};

let fixture: TestApp;
let app: Express;
let hash: string;

beforeAll(async () => {
  hash = await testPasswordHash();
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(hash);
  app = fixture.app;
});

async function patchAs(email: string, studentId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/students/${studentId}/profile`)
    .set('Authorization', `Bearer ${await bearerToken(app, email)}`)
    .send(body);
}

/** The row the fake holds, read from the same array the routes write. */
function rowOf(studentId: string) {
  const student = fixture.auth.students.find((row) => row.id === studentId);
  if (!student) throw new Error(`The fixture has no student ${studentId}.`);
  return student;
}

function userOf(userId: string) {
  const user = fixture.auth.users.find((row) => row.id === userId);
  if (!user) throw new Error(`The fixture has no login ${userId}.`);
  return user;
}

describe('the student writing their own record', () => {
  it('takes the whole profile and answers with the row as it now reads', async () => {
    const response = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      lastName: 'Dela Cruz',
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: juan.studentId,
      firstName: 'Juan',
      middleName: 'Dela Cruz',
      lastName: 'Dela Cruz',
      course: 'BS Information Technology',
      yearLevel: '3',
      address: 'Purok 4, Brgy. Alungon',
      contactNumber: '+63 917 555 0142',
    });
    expect(rowOf(juan.studentId).middleName).toBe('Dela Cruz');
    expect(rowOf(juan.studentId).course).toBe('BS Information Technology');
  });

  it('leaves the name and the birthday where the roster has them, whatever the body says', async () => {
    // The three columns the account was verified against are the office's to correct. The rest of the
    // profile still saves, which is what makes this a rule about those columns rather than a refusal of
    // the request: a student who moved house mid-argument with the registrar still gets the move.
    const attempt = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      firstName: 'Juan Antonio',
      dateOfBirth: '2004-03-14',
    });

    expect(attempt.status).toBe(200);
    expect(rowOf(juan.studentId)).toMatchObject({
      firstName: 'Juan',
      lastName: 'Dela Cruz',
      dateOfBirth: null,
    });
    expect(rowOf(juan.studentId).middleName).toBe('Dela Cruz');

    // And the copy of the name beside the login follows the roster, not the body. A header that read
    // "Juan Antonio Alvarez" over a row that says "Juan Dela Cruz" would introduce the student by a
    // name the school never recorded.
    expect(userOf(juan.id).fullName).toBe('Juan Dela Cruz');
  });

  it('carries a corrected name onto the login, but only when the office is the one correcting it', async () => {
    const response = await patchAs(admin.email, juan.studentId, {
      ...PROFILE,
      firstName: 'Juan Antonio',
      lastName: 'Alvarez',
      dateOfBirth: '2004-03-14',
    });

    expect(response.status).toBe(200);
    expect(userOf(juan.id).fullName).toBe('Juan Antonio Alvarez');
    expect(rowOf(juan.studentId)).toMatchObject({
      firstName: 'Juan Antonio',
      lastName: 'Alvarez',
      dateOfBirth: '2004-03-14',
    });
  });

  it('stores the address lower-cased, so a retyped capital is the same account', async () => {
    // `users.email` is unique and stored lower-case, which makes the case part of the identity as far
    // as an index is concerned. A save that kept the student's capitals would refuse the next one as a
    // second registration - or, worse, let a second account be opened on the same address.
    const response = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      email: 'Juan.DelaCruz@RH-STI.edu.ph',
    });

    expect(response.status).toBe(200);
    expect(response.body.email).toBeUndefined();
    expect(userOf(juan.id).email).toBe('juan.delacruz@rh-sti.edu.ph');
  });

  it('signs in at the new address, which is the only proof that moving a login worked', async () => {
    await patchAs(juan.email, juan.studentId, { ...PROFILE, email: 'new.juan@rh-sti.edu.ph' });

    const response = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: 'new.juan@rh-sti.edu.ph', password: TEST_PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body.user.email).toBe('new.juan@rh-sti.edu.ph');
  });

  it('clears a box left empty, rather than keeping the answer it was given', async () => {
    await patchAs(juan.email, juan.studentId, PROFILE);

    const second = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      middleName: '',
      course: '   ',
      yearLevel: '',
      address: '',
      contactNumber: '',
    });

    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      middleName: null,
      course: null,
      yearLevel: null,
      address: null,
      contactNumber: null,
    });
  });

  it('leaves the columns this route does not own where they are', async () => {
    // Grade level, date of birth, sex, the school email and the emergency contact are facts the office
    // or the application record; a body that names them must not move them, and a body that omits them
    // must not clear them either.
    await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      gradeLevel: '11',
      schoolEmail: 'x@y.z',
    });

    expect(rowOf(juan.studentId)).toMatchObject({ gradeLevel: null, schoolEmail: null });
  });

  it('will not move the student number, whatever the body names', async () => {
    const attempt = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      studentNumber: '2099-00001',
    });

    expect(attempt.status).toBe(200);
    expect(attempt.body.studentNumber).toBe(juan.number);
    expect(rowOf(juan.studentId).studentNumber).toBe(juan.number);
  });
});

describe('a body that is not a whole profile', () => {
  it('refuses a required box missing, and names the box it misses', async () => {
    for (const omitted of ['firstName', 'lastName', 'email'] as const) {
      const attempt = await patchAs(juan.email, juan.studentId, {
        ...PROFILE,
        [omitted]: undefined,
      });

      expect(attempt.status, omitted).toBe(422);
      expect(
        attempt.body.error.details.map((issue: { path: string }) => issue.path),
        omitted,
      ).toContain(omitted);
    }

    expect(rowOf(juan.studentId).middleName).toBeNull();
  });

  it('refuses a name that is only spaces, which is how a blank becomes a recorded fact', async () => {
    const attempt = await patchAs(juan.email, juan.studentId, { ...PROFILE, firstName: '    ' });

    expect(attempt.status).toBe(422);
    expect(attempt.body.error.details[0].message).toBe('First name is required.');
  });

  it('holds every box to the ceiling the application form already uses', async () => {
    const tooLongName = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      firstName: 'N'.repeat(81),
    });
    expect(tooLongName.status).toBe(422);
    expect(tooLongName.body.error.details[0].message).toBe('First name is too long.');

    const tooLongCourse = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      course: 'C'.repeat(200),
    });
    expect(tooLongCourse.status).toBe(422);
    expect(tooLongCourse.body.error.details[0].message).toContain('too long');
  });

  it('refuses a contact number that cannot be dialled, and an email that is not one', async () => {
    const badNumber = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      contactNumber: 'call me after five',
    });
    expect(badNumber.status).toBe(422);
    expect(badNumber.body.error.details[0].message).toBe(PHONE_MESSAGE);

    const badEmail = await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      email: 'not-an-email',
    });
    expect(badEmail.status).toBe(422);
  });
});

describe('who else may write it', () => {
  it('refuses one student another student’s record, and refuses it before writing', async () => {
    const attempt = await patchAs(maria.email, juan.studentId, PROFILE);

    expect(attempt.status).toBe(403);
    expect(rowOf(juan.studentId).lastName).toBe('Dela Cruz');
  });

  it('refuses a request with no session at all', async () => {
    const anonymous = await request(app)
      .patch(`${API}/students/${juan.studentId}/profile`)
      .send(PROFILE);

    expect(anonymous.status).toBe(401);
  });

  it('lets the office write it, because the guard that reads a record is the guard that writes one', async () => {
    const attempt = await patchAs(admin.email, juan.studentId, PROFILE);

    expect(attempt.status).toBe(200);
    expect(rowOf(juan.studentId).course).toBe('BS Information Technology');
  });

  it('has no record to write for a name that is not a student', async () => {
    const attempt = await patchAs(admin.email, '00000000-0000-4000-8000-000000000000', PROFILE);

    expect(attempt.status).toBe(404);
  });

  it('refuses an address another login already holds, and writes nothing', async () => {
    const attempt = await patchAs(juan.email, juan.studentId, { ...PROFILE, email: maria.email });

    expect(attempt.status).toBe(409);
    expect(attempt.body.error.code).toBe('EMAIL_IN_USE');
    expect(attempt.body.error.message).toBe('That email is already registered.');

    expect(rowOf(juan.studentId).lastName).toBe('Dela Cruz');
    expect(userOf(juan.id).email).toBe(juan.email);
    expect(userOf(maria.id).email).toBe(maria.email);
  });
});

describe('the application, holding what it was told', () => {
  it('carries none of the correction: the snapshot is what the office judged', async () => {
    const draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);
    const token = await bearerToken(app, juan.email);

    const before = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${token}`);

    await patchAs(juan.email, juan.studentId, {
      ...PROFILE,
      course: 'BS Hospitality Management',
      address: 'Sitio Malipay, Bacolod City',
    });

    const after = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${token}`);

    // The six answers the draft recorded are the six it still reports, including the track the
    // profile has just renamed to a course of the roster's own. `students` is what the record says;
    // `id_applications.information` is what the student claimed, and only a new application changes
    // the second.
    expect(after.body.application.information).toEqual(before.body.application.information);
    expect(after.body.application.information.track).toBe('TechPro Track');
  });
});
