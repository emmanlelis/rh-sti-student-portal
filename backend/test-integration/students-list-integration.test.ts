import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer } from '../test/support/image-fixtures.js';
import { testKnex, uniqueEmail, uniqueStudentNumber } from './support/db.js';
import {
  API,
  fetchBytes,
  makeLiveApp,
  registerStudent,
  seedAdmin,
  verifyStudent,
  type RegisteredStudent,
} from './support/live-app.js';

/**
 * The admin roster list on a real server.
 *
 * The list is a two-table LEFT JOIN read across `students` → `student_accounts` → `users`, and
 * every interesting property of it belongs to SQL rather than to JavaScript: that a student the
 * office typed in before anyone signed up still appears with nulls, that one student is one row
 * rather than one row per login, that `students.deleted_at` is the column being filtered when
 * `users` has one of the same name, that `ILIKE` ignores case and escapes a wildcard, and that
 * `total` counts the filtered set so the page count is honest. The in-memory fake has the same
 * shape and none of that behaviour, so it proves the service and this file proves the query.
 *
 * The one clause not proven here is `card=none`. Writing an `rfid_assignments` row in this database
 * survives the harness's own reset, so the card question is tested against the RFID project, which
 * has no reset to break: `backend/test-integration-rfid/students-cardless-integration.test.ts`.
 *
 * As in the rest of the suite, `resetTestData` truncates `users` before every test, so each test
 * seeds the administrator whose uuid it asserts on.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to list the roster against "${name}".`);
  }
});

type ListItem = {
  id: string;
  studentNumber: string;
  lastName: string;
  email: string | null;
  isActive: boolean | null;
  accountStatus: string | null;
  profilePhoto: {
    mimeType: string;
    updatedAt: string;
    contentPath: string;
  } | null;
};

type Body = {
  items: ListItem[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
};

async function listOf(token: string, query = ''): Promise<Body> {
  const response = await request(app)
    .get(`${API}/students?${query}`)
    .set('Authorization', `Bearer ${token}`);

  expect(response.status).toBe(200);
  return response.body as Body;
}

/**
 * A roster row the way the registrar's office makes one: typed in from the class list, with no
 * login and no account behind it. Nothing in the application creates this state - registration
 * writes all three rows or none - so the only honest way to have it is to write it.
 */
async function typedInStudent(seed: number): Promise<string> {
  const [row] = await testKnex('students')
    .insert({
      student_number: uniqueStudentNumber(seed),
      first_name: 'Cedric',
      last_name: 'Villamor',
      course: 'BS Computer Engineering',
    })
    .returning('id');

  return String(row?.id);
}

describe('who appears in the list', () => {
  it('lists a self-registered student with the login and the pending decision beside them', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 1, firstName: 'Juan', lastName: 'Reyes' });

    const body = await listOf(admin.token);
    const row = body.items.find((item) => item.id === juan.studentId);

    expect(row).toMatchObject({
      studentNumber: juan.studentNumber,
      email: juan.email,
      isActive: true,
      accountStatus: 'pending',
    });
  });

  it('keeps the student the office typed in, with nulls where a login would be', async () => {
    const admin = await seedAdmin(app);
    const rosterId = await typedInStudent(2);

    const body = await listOf(admin.token);
    const row = body.items.find((item) => item.id === rosterId);

    // Not dropped for want of an account: a class list of 40 and 12 sign-ups is a list of 40,
    // and the 28 nulls are the answer to "who has not registered yet".
    expect(row).not.toBeUndefined();
    expect(row).toMatchObject({ email: null, isActive: null, accountStatus: null });
  });

  it('gives one row per student, not one per login', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 3 });
    await typedInStudent(4);

    const body = await listOf(admin.token);
    const ids = body.items.map((item) => item.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id === juan.studentId)).toHaveLength(1);
    expect(body.total).toBe(ids.length);
  });

  it('leaves the withdrawn roster row out, and keeps the student whose login was deleted', async () => {
    const admin = await seedAdmin(app);
    const withdrawn = await typedInStudent(5);
    const kept = await typedInStudent(6);

    // `users` carries a `deleted_at` of its own, so the filter has to name the table it means.
    await testKnex('students').where({ id: withdrawn }).update({ deleted_at: new Date() });

    const body = await listOf(admin.token);
    const ids = body.items.map((item) => item.id);

    expect(ids).not.toContain(withdrawn);
    expect(ids).toContain(kept);
  });

  it('does not list an administrator, who has a login but no roster row', async () => {
    const admin = await seedAdmin(app);

    const body = await listOf(admin.token);

    expect(body.items).toHaveLength(0);
    expect(body.total).toBe(0);
    expect(body.items.map((item) => item.email)).not.toContain(admin.email);
  });
});

/**
 * One pending account and one the office signed off, earned through the routes rather than
 * written into the table - so the row the list reports is a row the schema would accept.
 */
async function twoDecisions(): Promise<{
  admin: { id: string; email: string; token: string };
  pending: RegisteredStudent;
  verified: RegisteredStudent;
}> {
  const admin = await seedAdmin(app);
  const pending = await registerStudent(app, { seed: 7, firstName: 'Pia', lastName: 'Tolentino' });
  const verified = await registerStudent(app, {
    seed: 8,
    firstName: 'Vince',
    lastName: 'Tolentino',
  });
  await verifyStudent(app, admin.token, verified.studentId);
  return { admin, pending, verified };
}

describe('the queue question: who is waiting for a decision', () => {
  it('answers "pending" with the accounts nobody has decided on', async () => {
    const { admin, pending, verified } = await twoDecisions();

    const body = await listOf(admin.token, 'accountStatus=pending');
    const ids = body.items.map((item) => item.id);

    expect(ids).toContain(pending.studentId);
    expect(ids).not.toContain(verified.studentId);
    expect(body.total).toBe(ids.length);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('answers "verified" with the one the administrator signed off', async () => {
    const { admin, verified } = await twoDecisions();

    const body = await listOf(admin.token, 'accountStatus=verified');
    const ids = body.items.map((item) => item.id);

    expect(ids).toEqual([verified.studentId]);
    expect(body.total).toBe(1);

    // The list reports the same decision the account row holds, so the two surfaces cannot
    // disagree about who has been verified.
    const account = await testKnex('student_accounts')
      .where({ student_id: verified.studentId })
      .select('status', 'verified_by', 'verified_at')
      .first();
    expect(account).toMatchObject({ status: 'verified', verified_by: admin.id });
    expect(account?.verified_at).not.toBeNull();
  });

  it('refuses a status that is not one of the four before the query runs', async () => {
    const admin = await seedAdmin(app);

    const response = await request(app)
      .get(`${API}/students?accountStatus=approved`)
      .set('Authorization', `Bearer ${admin.token}`);

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('accountStatus');
  });

  it('stops a student from asking the question at all', async () => {
    const { pending } = await twoDecisions();

    const response = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${pending.token}`);

    expect(response.status).toBe(403);
  });
});

describe('what a search box matches', () => {
  it('finds the account by the address its student signs in with', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 9, firstName: 'Imelda', lastName: 'Marcos' });

    const body = await listOf(admin.token, `search=${encodeURIComponent(juan.email)}`);

    expect(body.items.map((item) => item.id)).toEqual([juan.studentId]);
    expect(body.total).toBe(1);
  });

  it('ignores case, because an administrator types names from memory', async () => {
    const admin = await seedAdmin(app);
    await registerStudent(app, { seed: 10, firstName: 'Nestor', lastName: 'Arcilla' });

    const body = await listOf(admin.token, 'search=arcilla');

    expect(body.items.map((item) => item.lastName)).toEqual(['Arcilla']);
  });

  it('reads a two-word search as two words, however the client spelled the space', async () => {
    const admin = await seedAdmin(app);
    const maria = await registerStudent(app, { seed: 13, firstName: 'Maria', lastName: 'Clavano' });
    await registerStudent(app, { seed: 14, firstName: 'Isolde', lastName: 'De los Santos' });

    // A browser's query string writes a space two ways - `%20` or `+` - and only one of them is
    // a space by the time the pattern reaches ILIKE. A name search that silently became
    // "Maria+Clavano" would return nothing, and the screen would look broken.
    const plus = await listOf(admin.token, 'search=Maria+Clavano');
    const percent = await listOf(admin.token, 'search=Maria%20Clavano');

    expect(plus.items.map((item) => item.id)).toEqual([maria.studentId]);
    expect(percent.items.map((item) => item.id)).toEqual([maria.studentId]);
  });

  it('finds the roster row that has no login yet, by its number', async () => {
    const admin = await seedAdmin(app);
    const rosterId = await typedInStudent(11);
    const number = await testKnex('students')
      .where({ id: rosterId })
      .select('student_number')
      .first<{ student_number: string }>();

    const body = await listOf(admin.token, `search=${number?.student_number}`);

    expect(body.items.map((item) => item.id)).toEqual([rosterId]);
  });

  it('treats a percent sign in the search box as a percent sign', async () => {
    const admin = await seedAdmin(app);
    await typedInStudent(12);

    const body = await listOf(admin.token, `search=${encodeURIComponent('%')}`);

    // An unescaped pattern would match every row; no student number, name or address here
    // contains one.
    expect(body.items).toHaveLength(0);
    expect(body.total).toBe(0);
  });
});

describe('paging a filtered list', () => {
  it('keeps total, totalPages and the rows in step with the filter', async () => {
    const admin = await seedAdmin(app);
    for (const seed of [20, 21, 22, 23, 24]) {
      await registerStudent(app, { seed, lastName: `Quintong${seed}` });
    }

    const first = await listOf(admin.token, 'accountStatus=pending&page=1&perPage=2');
    const third = await listOf(admin.token, 'accountStatus=pending&page=3&perPage=2');
    const past = await listOf(admin.token, 'accountStatus=pending&page=4&perPage=2');

    expect(first.total).toBe(5);
    // ceil(5 / 2) = 3 pages.
    expect(first).toMatchObject({ page: 1, perPage: 2, totalPages: 3 });
    expect(first.items).toHaveLength(2);
    expect(third.items).toHaveLength(1);
    expect(past.items).toHaveLength(0);
  });

  it('orders by student number, so a page boundary is not a coin toss', async () => {
    const admin = await seedAdmin(app);
    await registerStudent(app, { seed: 30, studentNumber: '2026-00001' });
    await registerStudent(app, { seed: 31, studentNumber: '2099-99999' });
    await registerStudent(app, { seed: 32, studentNumber: '2055-50000' });

    const body = await listOf(admin.token, 'accountStatus=pending&perPage=100');
    const numbers = body.items.map((item) => item.studentNumber);

    expect(numbers).toEqual([...numbers].sort());
    expect(numbers).toEqual(['2026-00001', '2055-50000', '2099-99999']);
  });

  it('still counts a search that matches nothing as zero, not as the whole roster', async () => {
    const admin = await seedAdmin(app);
    await registerStudent(app, { seed: 33 });

    const body = await listOf(admin.token, `search=${uniqueEmail('nobody')}`);

    expect(body).toMatchObject({ items: [], total: 0, totalPages: 1 });
  });
});

async function uploadPicture(token: string, studentId: string, bytes: Buffer, filename: string) {
  return request(app)
    .post(`${API}/students/${studentId}/profile-photo`)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', bytes, { filename, contentType: 'application/octet-stream' });
}

/**
 * The face beside the name, on the read the roster is built from.
 *
 * Since 2026-12-01 Account Management draws a picture on every row, and it draws it from this response
 * rather than a request per student - so the list carries what the record carries. What only a real
 * server answers is the shape of that carrying: that a page of twenty rows leaks no volume key anywhere
 * in one body, that the path it hands over is one the administrator's own session can walk (a row only
 * the student could load is a broken image at the desk), and that the student who never chose a picture
 * is answered with a null the row can render as initials rather than a field that is missing.
 */
describe('the avatar a row carries', () => {
  it('gives the desk a path it may read, and never the name of the file on the volume', async () => {
    const admin = await seedAdmin(app);
    const lorna = await registerStudent(app, {
      seed: 40,
      firstName: 'Lorna',
      lastName: 'Magsaysay',
    });
    const bytes = jpegBuffer(160, 213);

    const uploaded = await uploadPicture(lorna.token, lorna.studentId, bytes, 'me.jpg');
    expect(uploaded.status).toBe(200);

    const body = await listOf(admin.token);
    const row = body.items.find((item) => item.id === lorna.studentId);

    expect(row?.profilePhoto).toMatchObject({
      mimeType: 'image/jpeg',
      contentPath: `${API}/students/${lorna.studentId}/profile-photo/content`,
    });
    expect(new Date(String(row?.profilePhoto?.updatedAt)).getTime()).not.toBeNaN();

    // The whole payload, not only the row that holds the picture: a storage key anywhere in this body
    // is a filename inside the uploads directory, and the record read has never said one.
    const wire = JSON.stringify(body);
    expect(wire).not.toContain('profile-photos/');
    expect(wire).not.toContain('profile_photo_key');

    const content = await fetchBytes(app, String(row?.profilePhoto?.contentPath), admin.token);
    expect(content.status).toBe(200);
    expect(content.body).toEqual(bytes);
    expect(content.headers['cache-control']).toBe('private, no-store');
  });

  it('answers the student who never chose a picture with a null the row can render', async () => {
    const admin = await seedAdmin(app);
    const unphotographed = await registerStudent(app, { seed: 41, lastName: 'Bañaga' });
    const rosterId = await typedInStudent(42);

    const body = await listOf(admin.token);

    // Present and null, rather than absent: the row decides between a face and a pair of initials by
    // reading this field, and a missing key reads the same way as a student with no login.
    expect(
      body.items.find((item) => item.id === unphotographed.studentId)?.profilePhoto,
    ).toBeNull();
    expect(body.items.find((item) => item.id === rosterId)?.profilePhoto).toBeNull();
  });

  it('moves its answer when the student replaces the picture', async () => {
    const admin = await seedAdmin(app);
    const student = await registerStudent(app, { seed: 43, lastName: 'Salvador' });

    await uploadPicture(student.token, student.studentId, jpegBuffer(160, 213), 'first.jpg');
    const before = (await listOf(admin.token)).items.find((item) => item.id === student.studentId);

    const replacement = jpegBuffer(200, 267);
    await uploadPicture(student.token, student.studentId, replacement, 'second.jpg');
    const after = (await listOf(admin.token)).items.find((item) => item.id === student.studentId);

    // Same student, same path, different bytes - which is why the picture a desk eventually refreshes
    // is refreshed by the client's cache window and not by the roster telling it the row changed.
    expect(after?.profilePhoto?.contentPath).toBe(before?.profilePhoto?.contentPath);
    expect(after?.profilePhoto?.updatedAt).not.toBe(before?.profilePhoto?.updatedAt);

    const content = await fetchBytes(app, String(after?.profilePhoto?.contentPath), admin.token);
    expect(content.body).toEqual(replacement);
  });
});
