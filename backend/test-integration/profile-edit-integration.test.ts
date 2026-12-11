import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { storageRoot } from '../src/config/env.js';
import { sqlErrorCode, testKnex, uniqueEmail } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  fetchBytes,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  tokenFor,
  upload,
  verifyStudentAccount,
} from './support/live-app.js';

/**
 * The profile the student now writes themselves, against a real PostgreSQL.
 *
 * The unit suite (`profile-edit.test.ts`, `profile-photo.test.ts`) proves the routes decide the right
 * thing on in-memory rows. What only a database can answer is everything below the decision, and the
 * list is short but not empty:
 *
 * - the columns move in one transaction - and three of them only for the office, since the name and the
 *   birthday are what the account was verified against - so a profile that names a second student's
 *   login leaves *both* rows exactly where they were. `users_email_unique` is the one refusal the schema
 *   raises and the service only translates, and an unrolled half-write there is a student whose roster
 *   says one name while the login says another;
 * - the address is stored the way the `users_email_lowercase` CHECK demands, which the fake has no
 *   equivalent of: a service that forgot to normalise would 500 here rather than quietly pass;
 * - the avatar is three columns that arrive together and leave together, which
 *   `students_profile_photo_coherent` is what makes true. One test writes half a reference with raw
 *   SQL to show the rule is in the schema and not only in the migration's prose;
 * - the bytes live on a real volume, so replacing a picture can be shown to remove the file it
 *   displaced rather than leave an orphan for the sweep to find;
 * - and the ruling the whole feature turns on: a profile save touches the roster and the login, and
 *   nothing of the application that already froze its own copy of those fields.
 *
 * `resetTestData` truncates and empties the storage directory before every test, so each one registers
 * whom it asserts about.
 */

const CORRECTED = {
  firstName: 'Dana',
  middleName: 'Lacsamana',
  lastName: 'Ocampo',
  course: 'BS Information Technology',
  yearLevel: '3',
  address: 'Brgy. Alungon, Bacolod City',
  contactNumber: '+63 917 555 0142',
};

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

function profileBody(overrides: Record<string, unknown> = {}) {
  return { ...CORRECTED, email: uniqueEmail('dana'), ...overrides };
}

async function patchProfile(token: string, studentId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/students/${studentId}/profile`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

async function rosterColumnsOf(studentId: string): Promise<Record<string, unknown>> {
  const row = await testKnex('students').where({ id: studentId }).first<Record<string, unknown>>();
  return { ...(row ?? {}) };
}

async function loginOf(studentId: string): Promise<Record<string, unknown>> {
  const row = await testKnex('users as u')
    .join('student_accounts as sa', 'sa.user_id', 'u.id')
    .where({ 'sa.student_id': studentId })
    .select('u.email', 'u.full_name')
    .first<Record<string, unknown>>();
  return { ...(row ?? {}) };
}

async function uploadPicture(
  token: string,
  studentId: string,
  body: Buffer,
  filename = 'holiday.jpg',
) {
  return request(app)
    .post(`${API}/students/${studentId}/profile-photo`)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', body, { filename, contentType: 'application/octet-stream' });
}

async function removePicture(token: string, studentId: string) {
  return request(app)
    .delete(`${API}/students/${studentId}/profile-photo`)
    .set('Authorization', `Bearer ${token}`);
}

function existsOnVolume(key: string): Promise<boolean> {
  return access(join(storageRoot, key)).then(
    () => true,
    () => false,
  );
}

describe('the student corrects their own roster row', () => {
  it('moves the five columns it owns and the login beside them, in one answer', async () => {
    const student = await registerStudent(app, { seed: 61 });
    const email = uniqueEmail('dana');

    const response = await patchProfile(student.token, student.studentId, {
      ...profileBody(),
      email,
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: student.studentId,
      // The number the school issued is not in the body it sent, and is not in the answer either - it
      // is the one field on this screen the student has no door to.
      studentNumber: student.studentNumber,
      // The two names the body restated are the two the sign-up recorded. They are what the account was
      // verified against, so the save takes everything else and leaves these where the roster has them.
      firstName: 'Juan',
      middleName: 'Lacsamana',
      lastName: 'Dela Cruz',
      course: 'BS Information Technology',
      yearLevel: '3',
      address: 'Brgy. Alungon, Bacolod City',
      contactNumber: '+63 917 555 0142',
    });

    const roster = await rosterColumnsOf(student.studentId);
    expect(roster).toMatchObject({
      first_name: 'Juan',
      middle_name: 'Lacsamana',
      last_name: 'Dela Cruz',
      course: 'BS Information Technology',
      year_level: '3',
      address: 'Brgy. Alungon, Bacolod City',
      contact_number: '+63 917 555 0142',
      student_number: student.studentNumber,
    });

    // `users.full_name` is what the header of every screen introduces the person by. It follows the row
    // that was written, not the body that was sent: a header reading "Dana Ocampo" over a roster saying
    // "Juan Dela Cruz" would advertise a correction the school never made.
    expect(await loginOf(student.studentId)).toEqual({
      email,
      full_name: 'Juan Dela Cruz',
    });
  });

  it('writes NULL for a box the student cleared, but not for the birthday the blank named', async () => {
    const student = await registerStudent(app, { seed: 62 });

    const response = await patchProfile(student.token, student.studentId, {
      firstName: 'Dana',
      middleName: '   ',
      lastName: 'Ocampo',
      email: student.email,
      course: '',
      yearLevel: '',
      dateOfBirth: '',
      address: '',
      contactNumber: '',
    });

    // Five boxes are a student's own to empty: the API takes the blank as the whole story and the
    // reader shows each one back as "Not on file".
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      middleName: null,
      course: null,
      yearLevel: null,
      address: null,
      contactNumber: null,
    });
    expect(await rosterColumnsOf(student.studentId)).toMatchObject({
      middle_name: null,
      course: null,
      year_level: null,
      address: null,
      contact_number: null,
    });
    // The sixth blank is the birthday the account was verified against, and clearing it is not a
    // correction but a disappearance - the card would print without the one fact the office checked.
    // `users.full_name` follows the same refusal (proved beside), so the two name parts of this body
    // never reach the roster either.
    expect(response.body.dateOfBirth).toBe('2006-03-14');
    expect(response.body.firstName).toBe('Juan');
    expect(response.body.lastName).toBe('Dela Cruz');
  });

  it('leaves the birthday to the office, which corrects it through the same route', async () => {
    const student = await registerStudent(app, { seed: 70, dateOfBirth: '2006-03-14' });

    const ownHand = await patchProfile(
      student.token,
      student.studentId,
      profileBody({ dateOfBirth: '2005-11-02' }),
    );

    expect(ownHand.status).toBe(200);
    expect(ownHand.body.dateOfBirth).toBe('2006-03-14');

    // The column is a `date`, which the driver hands back as a Date at local midnight rather than the
    // string the screen shows; `to_char` reads the day the office would read out of the table. A save
    // that skipped the column leaves the recorded day; only the office's write moves it.
    const birthDay = async () =>
      (
        await testKnex('students')
          .where({ id: student.studentId })
          .select(testKnex.raw(`to_char(date_of_birth, 'YYYY-MM-DD') as birth_day`))
          .first<{ birth_day: string }>()
      )?.birth_day;

    expect(await birthDay()).toBe('2006-03-14');

    const office = await seedAdmin(app);
    const corrected = await patchProfile(
      office.token,
      student.studentId,
      profileBody({ dateOfBirth: '2005-11-02' }),
    );

    expect(corrected.status).toBe(200);
    expect(corrected.body.dateOfBirth).toBe('2005-11-02');
    expect(await birthDay()).toBe('2005-11-02');
  });

  it('refuses an address another login holds, and leaves both students where they were', async () => {
    // The case the fake can only imitate. The write is a transaction over `students` and `users`, and
    // the refusal arrives from `users_email_unique` partway through it: the roster update has already
    // happened by then. A rollback that missed is a student renamed on the roster whose login still
    // answers to the old address, and nothing on the screen would say so.
    const owner = await registerStudent(app, { seed: 63 });
    const other = await registerStudent(app, { seed: 64 });

    const response = await patchProfile(other.token, other.studentId, {
      ...profileBody(),
      firstName: 'Someone',
      lastName: 'Else',
      email: owner.email,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('EMAIL_IN_USE');

    expect(await loginOf(other.studentId)).toEqual({
      email: other.email,
      full_name: 'Juan Dela Cruz',
    });
    expect(await rosterColumnsOf(other.studentId)).toMatchObject({
      first_name: 'Juan',
      last_name: 'Dela Cruz',
    });
    expect(await loginOf(owner.studentId)).toMatchObject({ email: owner.email });
  });

  it('stores the address lower-cased, and signs in with it afterwards', async () => {
    const student = await registerStudent(app, { seed: 65 });

    // `users_email_lowercase` is a CHECK, and `emailSchema` is the one place it is satisfied: a
    // service that wrote what it was handed would be refused by the database, and the student would
    // get a 500 for pressing Save.
    const response = await patchProfile(
      student.token,
      student.studentId,
      profileBody({ email: 'Dana.OCAMPO@RH-STI.EDU.PH' }),
    );

    expect(response.status).toBe(200);
    expect((await loginOf(student.studentId)).email).toBe('dana.ocampo@rh-sti.edu.ph');

    // The address they will use tomorrow, through the door the login actually walks. `tokenFor` throws
    // on anything but a 200, so reaching for the type is the assertion.
    const relogin = await tokenFor(app, 'dana.ocampo@rh-sti.edu.ph');
    expect(typeof relogin).toBe('string');

    // Surrounding space is not part of an address, but `z.email()` reads it as one, so the box is
    // trimmed by the form rather than forgiven by the API. Pinned because the refusal is the reason
    // `normalizeProfile` exists on the other end.
    const padded = await patchProfile(
      student.token,
      student.studentId,
      profileBody({ email: '  dana.ocampo@rh-sti.edu.ph  ' }),
    );
    expect(padded.status).toBe(422);
  });

  it('is not another student, and not nobody', async () => {
    const owner = await registerStudent(app, { seed: 66 });
    const other = await registerStudent(app, { seed: 67 });

    const wrongOwner = await patchProfile(other.token, owner.studentId, profileBody());
    expect(wrongOwner.status).toBe(403);

    const anonymous = await request(app)
      .patch(`${API}/students/${owner.studentId}/profile`)
      .send(profileBody());
    expect(anonymous.status).toBe(401);

    expect(await rosterColumnsOf(owner.studentId)).toMatchObject({
      first_name: 'Juan',
      last_name: 'Dela Cruz',
    });
  });

  it('is the office too, and is not a name that is not a student', async () => {
    const student = await registerStudent(app, { seed: 68 });
    const office = await seedAdmin(app);

    const written = await patchProfile(office.token, student.studentId, profileBody());
    expect(written.status).toBe(200);
    expect(written.body.lastName).toBe('Ocampo');

    const missing = await patchProfile(
      office.token,
      '66666666-6666-4666-8666-666666666666',
      profileBody(),
    );
    expect(missing.status).toBe(404);
  });

  it('refuses a body with a box missing or a name over the column cap', async () => {
    const student = await registerStudent(app, { seed: 69 });

    const { email, ...noEmail } = profileBody();
    expect(email).toBeTruthy();
    const partial = await patchProfile(student.token, student.studentId, noEmail);
    expect(partial.status).toBe(422);

    const tooLong = await patchProfile(
      student.token,
      student.studentId,
      profileBody({ lastName: 'N'.repeat(81) }),
    );
    expect(tooLong.status).toBe(422);
    expect(tooLong.body.error.details[0].message).toContain('too long');

    expect(await rosterColumnsOf(student.studentId)).toMatchObject({ last_name: 'Dela Cruz' });
  });
});

describe('the roster is not the request', () => {
  it('leaves the snapshot a draft application already froze exactly where it was', async () => {
    // The ruling the feature was built under: the profile is the school's record of the person, the
    // application is what that person asked for on the day they asked. Renaming a course on the profile
    // must not re-write a request somebody may already be judging.
    const student = await registerStudent(app, { seed: 70 });
    await verifyStudentAccount(app, student);
    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);

    const before = await testKnex('id_applications')
      .where({ id: draft.id })
      .first<Record<string, unknown>>();
    const viewBefore = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`);

    const written = await patchProfile(
      student.token,
      student.studentId,
      profileBody({
        email: student.email,
        course: 'BS Computer Engineering',
        yearLevel: '4',
        address: 'Rizal Street, Bacolod City',
        contactNumber: '+63 928 445 0117',
      }),
    );
    expect(written.status).toBe(200);

    const after = await testKnex('id_applications')
      .where({ id: draft.id })
      .first<Record<string, unknown>>();
    const viewAfter = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`);

    expect(after).toEqual(before);
    expect(after).toMatchObject({
      grade: COMPLETE_INFORMATION.grade,
      track: COMPLETE_INFORMATION.track,
      cluster: COMPLETE_INFORMATION.cluster,
    });
    expect(viewAfter.body.application.information).toEqual(viewBefore.body.application.information);
    expect(viewAfter.body.application.information.track).toBe(COMPLETE_INFORMATION.track);
  });
});

describe('the picture on the account', () => {
  it('takes three columns together, keeps the bytes on the volume, and streams them back', async () => {
    const student = await registerStudent(app, { seed: 71 });
    const bytes = pngBuffer(220, 280);

    const response = await uploadPicture(student.token, student.studentId, bytes, 'me.png');

    expect(response.status).toBe(200);
    const photo = response.body.profilePhoto as {
      mimeType: string;
      updatedAt: string;
      contentPath: string;
    };
    expect(photo.mimeType).toBe('image/png');
    // The path the browser is handed is an API path, not a location in the volume.
    expect(photo.contentPath).toBe(`${API}/students/${student.studentId}/profile-photo/content`);

    const roster = await rosterColumnsOf(student.studentId);
    const key = String(roster.profile_photo_key);
    expect(key.startsWith('profile-photos/')).toBe(true);
    expect(key.endsWith('.png')).toBe(true);
    expect(roster.profile_photo_mime).toBe('image/png');
    expect(roster.profile_photo_updated_at).toBeInstanceOf(Date);
    expect(new Date(roster.profile_photo_updated_at as Date).toISOString()).toBe(photo.updatedAt);

    // The filename said `.png` because it was typed that way; the bytes are what the column records.
    expect(await existsOnVolume(key)).toBe(true);

    const content = await fetchBytes(app, photo.contentPath, student.token);
    expect(content.status).toBe(200);
    expect(content.body).toEqual(bytes);
    expect(content.headers['content-type']).toBe('image/png');
    expect(content.headers['cache-control']).toBe('private, no-store');
  });

  it('stores what the bytes are when the file is called something else', async () => {
    const student = await registerStudent(app, { seed: 72 });

    const response = await uploadPicture(
      student.token,
      student.studentId,
      jpegBuffer(180, 240),
      '../../uploads/PHOTO final.png',
    );

    expect(response.status).toBe(200);
    expect(response.body.profilePhoto.mimeType).toBe('image/jpeg');
    expect(
      String((await rosterColumnsOf(student.studentId)).profile_photo_key).endsWith('.jpg'),
    ).toBe(true);
  });

  it('refuses bytes that are not a picture, and writes nothing anywhere', async () => {
    const student = await registerStudent(app, { seed: 73 });

    const response = await request(app)
      .post(`${API}/students/${student.studentId}/profile-photo`)
      .set('Authorization', `Bearer ${student.token}`)
      .attach('file', Buffer.from('a script pretending to be a face'), 'face.exe');

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('file');
    expect(await rosterColumnsOf(student.studentId)).toMatchObject({
      profile_photo_key: null,
      profile_photo_mime: null,
      profile_photo_updated_at: null,
    });
  });

  it('moves the row and destroys the object it displaced', async () => {
    const student = await registerStudent(app, { seed: 74 });

    await uploadPicture(student.token, student.studentId, jpegBuffer(120, 160), 'first.jpg');
    const first = String((await rosterColumnsOf(student.studentId)).profile_photo_key);

    await uploadPicture(student.token, student.studentId, pngBuffer(120, 160), 'second.png');
    const second = String((await rosterColumnsOf(student.studentId)).profile_photo_key);

    expect(second).not.toBe(first);
    expect(await existsOnVolume(second)).toBe(true);
    // An orphan is not merely untidy here: the sweep only knows the shape it was given, and a volume
    // that quietly grows by one picture per student per week is a disk that fills up.
    expect(await existsOnVolume(first)).toBe(false);
  });

  it('clears all three columns, and is content to be told twice', async () => {
    const student = await registerStudent(app, { seed: 75 });
    await uploadPicture(student.token, student.studentId, jpegBuffer(100, 130), 'one.jpg');
    const key = String((await rosterColumnsOf(student.studentId)).profile_photo_key);

    for (const _attempt of [1, 2]) {
      const response = await removePicture(student.token, student.studentId);

      expect(response.status).toBe(200);
      expect(response.body.profilePhoto).toBeNull();
      expect(await rosterColumnsOf(student.studentId)).toMatchObject({
        profile_photo_key: null,
        profile_photo_mime: null,
        profile_photo_updated_at: null,
      });
    }

    expect(await existsOnVolume(key)).toBe(false);

    const gone = await fetchBytes(
      app,
      `${API}/students/${student.studentId}/profile-photo/content`,
      student.token,
    );
    expect(gone.status).toBe(404);
  });

  it('is refused by the schema when only half of the reference arrives', async () => {
    // `students_profile_photo_coherent` is the reason the API can hand a browser a path without
    // checking that the picture exists. The migration's own text is read by a contract test; this is
    // the rule firing in the database.
    const student = await registerStudent(app, { seed: 76 });

    const failure = await testKnex('students')
      .where({ id: student.studentId })
      .update({ profile_photo_key: 'profile-photos/ab/orphan.png' })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(sqlErrorCode(failure)).toBe('23514');
    expect(String((failure as Error).message)).toContain('students_profile_photo_coherent');
  });

  it('is not the photograph the card is printed from', async () => {
    const student = await registerStudent(app, { seed: 77 });
    await verifyStudentAccount(app, student);
    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));

    const cardBefore = await testKnex('student_documents')
      .where({ application_id: draft.id, document_type: 'photo' })
      .first<Record<string, unknown>>();
    expect(cardBefore).toBeDefined();

    await uploadPicture(student.token, student.studentId, pngBuffer(90, 120), 'avatar.png');
    await patchProfile(student.token, student.studentId, profileBody({ email: student.email }));

    // Two objects in one volume, named by two different rows, and only one of them a reviewer judged.
    const cardAfter = await testKnex('student_documents')
      .where({ application_id: draft.id, document_type: 'photo' })
      .first<Record<string, unknown>>();
    expect(cardAfter).toEqual(cardBefore);
    expect(await testKnex('student_documents').where({ application_id: draft.id })).toHaveLength(1);
  });
});
