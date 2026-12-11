import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/http/errors.js';
import type {
  AccountPurgeCounts,
  AccountPurgeRefusal,
} from '../src/modules/students/repository.js';
import { studentRow } from './support/fake-auth-repository.js';
import { jpegBuffer } from './support/image-fixtures.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  testPasswordHash,
  type TestApp,
} from './support/make-test-app.js';

/**
 * What a Delete forever order is answered with.
 *
 * The rule this tier holds is the one the route cannot delegate: erasing a student is not the
 * paperwork question asked harder, it is a different question - what did they own, and does anything
 * outside their own set still point into it. So the tests below are about the answer's shape (one
 * number per table, never a total), the sweep it promises (the files leave with the rows), the one
 * refusal that is not a count, and the fact that the ledger keeps the record even though nothing
 * else does.
 *
 * What is deliberately *not* proved here is that the counts are the truth. The fake models the
 * identity tables, so the ten numbers arrive through a plan that says "suppose this student has a
 * card and two requests". Whether PostgreSQL erases exactly those rows - the three per-record tickets
 * opening five append-only tables, the foreign keys refusing a chain that leaves the student's set,
 * the files and the roster row and the login all going in one transaction - is
 * `student-erasure-integration.test.ts`, which needs a database and says so. A unit test that believed
 * it had proved the deleting would be the worse kind of green.
 */

const { juan, maria, admin } = people;

/** The numbers one plan carries, written out so an assertion can name the table it belongs to. */
const OWNED: AccountPurgeCounts = {
  applications: 2,
  documents: 1,
  statusHistory: 4,
  cards: 1,
  printEvents: 3,
  replacementRequests: 1,
  rfidCards: 1,
  rfidAssignments: 2,
  visits: 0,
  gateEvents: 5,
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

async function adminToken(): Promise<string> {
  return bearerToken(app, admin.email);
}

function erase(studentId: string, token: string) {
  return request(app)
    .delete(`${API}/students/${studentId}/purge`)
    .set('Authorization', `Bearer ${token}`);
}

/** The three rows one account is, all still in place. */
function stillExists(userId: string, studentId: string): boolean {
  return (
    fixture.auth.students.some((row) => row.id === studentId) &&
    fixture.auth.accounts.some((row) => row.studentId === studentId) &&
    fixture.auth.users.some((row) => row.id === userId)
  );
}

async function rosterIds(token: string): Promise<string[]> {
  const response = await request(app)
    .get(`${API}/students`)
    .set('Authorization', `Bearer ${token}`);

  return (response.body.items as { id: string }[]).map((row) => row.id);
}

/** Put an object in the volume through the provider's own key rule, and hand back the key. */
async function storeObject(key: string): Promise<string> {
  await fixture.storage.put(key, Buffer.from('uploaded with the application'));
  return key;
}

describe('the erasure: an account and everything it owned', () => {
  it('answers with one number per table, and never with a total', async () => {
    fixture.auth.setPurgePlan(juan.studentId, { counts: OWNED });

    const response = await erase(juan.studentId, await adminToken());

    // `purged` rather than a deleted flag because the office asked for a thing to stop existing, and
    // the ten counts are the receipt: each is the number of rows that came out of one named table, so
    // `applications: 2` is checkable against what the desk remembers filing. A single total would be a
    // number nobody can weigh, and is why the shape is per table all the way to the screen.
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ purged: true, sessionsEnded: 0, ...OWNED });
    expect(response.body).not.toHaveProperty('total');
  });

  it('takes the roster row, the link and the login, and closes the sign-in', async () => {
    const response = await erase(juan.studentId, await adminToken());

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ purged: true, sessionsEnded: 0 });
    expect(stillExists(juan.id, juan.studentId)).toBe(false);
    expect(await rosterIds(await adminToken())).toEqual([maria.studentId]);

    const attempt = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: TEST_PASSWORD });
    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe(ERROR_CODES.invalidCredentials);
  });

  it('ends the live sessions and says how many it ended', async () => {
    await bearerToken(app, juan.email);
    expect(fixture.auth.liveSessionCount(juan.id)).toBe(1);

    const response = await erase(juan.studentId, await adminToken());

    // Counted before the rows went, because afterwards there is nothing left to count, and the office
    // needs the number to know whether the student was signed in when the order landed.
    expect(response.body.sessionsEnded).toBe(1);
    expect(fixture.auth.liveSessionCount(juan.id)).toBe(0);
  });

  it('sweeps every file the destroyed rows pointed at', async () => {
    const documentKey = await storeObject('documents/1a/1a5f0d0e-1111-4aaa-8bbb-cccccccc1234.jpg');
    await request(app)
      .post(`${API}/students/${juan.studentId}/profile-photo`)
      .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`)
      .attach('file', jpegBuffer(300, 400), 'holiday-photo.jpg');

    const photoKey = fixture.auth.students.find((row) => row.id === juan.studentId)!.profilePhoto!
      .storageKey;
    expect(fixture.storage.objects.has(photoKey)).toBe(true);

    fixture.auth.setPurgePlan(juan.studentId, { storageKeys: [documentKey] });
    const response = await erase(juan.studentId, await adminToken());

    expect(response.status).toBe(200);
    // The uploaded picture is found through the roster row rather than the plan, which is how the SQL
    // repository reads it (`students.profile_photo_key`), so a test cannot forget it and a fixture
    // cannot claim a key the account never held.
    expect(fixture.storage.objects.size).toBe(0);
    expect(fixture.storage.keysDeleted).toEqual([documentKey, photoKey]);
  });

  it('counts the documents it found keys for', async () => {
    const first = await storeObject('documents/2b/2b5f0d0e-2222-4aaa-8bbb-cccccccc2345.jpg');
    const second = await storeObject('documents/3c/3c5f0d0e-3333-4aaa-8bbb-cccccccc3456.jpg');

    fixture.auth.setPurgePlan(juan.studentId, { storageKeys: [first, second] });

    const response = await erase(juan.studentId, await adminToken());

    // One row is one file, so the count and the list are the same fact read two ways; a plan that
    // stated `documents: 1` beside two keys would be the fixture contradicting itself, and this is the
    // assertion that would catch it.
    expect(response.body.documents).toBe(2);
  });

  it('erases a student who owned nothing without touching a file', async () => {
    const response = await erase(juan.studentId, await adminToken());

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      purged: true,
      sessionsEnded: 0,
      applications: 0,
      documents: 0,
      statusHistory: 0,
      cards: 0,
      printEvents: 0,
      replacementRequests: 0,
      rfidCards: 0,
      rfidAssignments: 0,
      visits: 0,
      gateEvents: 0,
    });
    expect(fixture.storage.keysDeleted).toEqual([]);
  });

  it('destroys what the delete only hides', async () => {
    // The pair the owner ruled on 2026-11-30. Delete hides the account and keeps the file; erase takes
    // the file with it. The plan states the rows because the fake has no tables to hold them - and the
    // fact that only *this* route is handed one is the whole distinction: the withdrawal consults no
    // counts, no paperwork and no plan, so there is nothing on file that can hold it up.
    fixture.auth.setPurgePlan(juan.studentId, { counts: { applications: 1, cards: 1 } });

    const withdrawn = await request(app)
      .delete(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${await adminToken()}`);
    expect(withdrawn.status).toBe(204);
    expect(stillExists(juan.id, juan.studentId)).toBe(true);

    // Erasing from the shelf, on a row the roster no longer lists: the purge reads the student by id
    // and not through the filtered helper, which is what lets the office finish a withdrawal it started.
    const erased = await erase(juan.studentId, await adminToken());
    expect(erased.status).toBe(200);
    expect(erased.body).toMatchObject({ purged: true, applications: 1, cards: 1 });
    expect(stillExists(juan.id, juan.studentId)).toBe(false);
  });
});

describe('the refusal: a record outside the student that points in', () => {
  const REFUSALS: readonly (readonly [AccountPurgeRefusal, string])[] = [
    ['card_successor', 'Erase the newer card'],
    ['assignment_successor', 'the RFID shelf'],
  ];

  it.each(REFUSALS)(
    'answers %s with a named order to work in, and destroys nothing',
    async (which, nextMove) => {
      fixture.auth.setPurgePlan(juan.studentId, { refusal: which, counts: OWNED });

      const response = await erase(juan.studentId, await adminToken());

      // 409, not 400: the request is well-formed and the school's own ledger is what refuses it. The
      // counts stay out of the body because they describe rows that still exist, and a refusal that
      // listed them would read as a receipt for a destruction that did not happen.
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe(ERROR_CODES.accountEraseHasSuccessor);
      expect(response.body.error.message).toContain(nextMove);

      expect(stillExists(juan.id, juan.studentId)).toBe(true);
      expect(fixture.auth.deletions).toHaveLength(0);
      expect(await rosterIds(await adminToken())).toContain(juan.studentId);
    },
  );

  it('keeps the two refusals apart, because they are different desks', async () => {
    fixture.auth.setPurgePlan(juan.studentId, { refusal: 'card_successor' });
    const card = await erase(juan.studentId, await adminToken());

    fixture.auth.setPurgePlan(juan.studentId, { refusal: 'assignment_successor' });
    const rfid = await erase(juan.studentId, await adminToken());

    expect(card.body.error.message).toContain('card issued');
    expect(card.body.error.message).not.toContain('RFID credential');
    expect(rfid.body.error.message).toContain('RFID credential');
    expect(rfid.body.error.message).not.toContain('cut as its replacement');
  });
});

describe('the ledger: an erasure is still a record', () => {
  it('writes the same evidence row a deletion writes', async () => {
    await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${await adminToken()}`)
      .send({ status: 'disabled' });

    const response = await erase(juan.studentId, await adminToken());

    expect(response.status).toBe(200);
    expect(fixture.auth.deletions).toHaveLength(1);
    expect(fixture.auth.deletions[0]).toEqual({
      userId: juan.id,
      studentId: juan.studentId,
      email: juan.email,
      fullName: 'Juan Dela Cruz',
      studentNumber: juan.number,
      // Earned through the decision route rather than assigned: what the ledger keeps is the status the
      // account held when the order landed, whatever the erasure was asked to do about the paperwork.
      accountStatus: 'disabled',
      deletedBy: admin.id,
      deletedByRole: 'admin',
      deletedAt: expect.any(Date),
    });
  });

  it('shows up on the Recently Deleted shelf the soft delete uses', async () => {
    const token = await adminToken();
    expect((await erase(juan.studentId, token)).status).toBe(200);

    const ledger = await request(app)
      .get(`${API}/account-deletions`)
      .set('Authorization', `Bearer ${token}`);

    // The screen has no "how" column, and that is the ruling rather than an omission: the office needs
    // to know the account is gone and who ordered it, and a destroyed student cannot be distinguished
    // from a deleted one because there is nothing left of either to compare.
    expect(ledger.body.items).toHaveLength(1);
    expect(ledger.body.items[0]).toMatchObject({
      studentNumber: juan.number,
      email: juan.email,
      deletedByFullName: 'R. Registrar',
    });
  });

  it('refuses a second erasure of the same student, and writes no second record', async () => {
    const token = await adminToken();

    expect((await erase(juan.studentId, token)).status).toBe(200);
    expect((await erase(juan.studentId, token)).status).toBe(404);

    expect(fixture.auth.deletions).toHaveLength(1);
  });
});

describe('who may order an erasure, and of what', () => {
  it('refuses the student the erasure of their own account', async () => {
    const response = await erase(juan.studentId, await bearerToken(app, juan.email));

    expect(response.status).toBe(403);
    expect(stillExists(juan.id, juan.studentId)).toBe(true);
    expect(fixture.auth.deletions).toHaveLength(0);
  });

  it('refuses anybody who has not signed in', async () => {
    const response = await request(app).delete(`${API}/students/${juan.studentId}/purge`);

    expect(response.status).toBe(401);
    expect(stillExists(juan.id, juan.studentId)).toBe(true);
  });

  it('answers an unknown id with 404, not with a refusal', async () => {
    const response = await erase(randomUUID(), await adminToken());

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe(ERROR_CODES.notFound);
    expect(fixture.auth.deletions).toHaveLength(0);
  });

  it('answers a roster row that never registered with the same 404', async () => {
    const orphanId = randomUUID();
    fixture.auth.students.push(
      studentRow({
        id: orphanId,
        studentNumber: '2026-00505',
        firstName: 'Never',
        lastName: 'Signed Up',
      }),
    );

    const response = await erase(orphanId, await adminToken());

    // There is no account to widen into an erasure, and the office must not be told a student with no
    // login owned records. The roster row is left where it is - this path erases accounts, not the
    // registrar's manual entry.
    expect(response.status).toBe(404);
    expect(fixture.auth.deletions).toHaveLength(0);
    expect(fixture.auth.students.some((row) => row.id === orphanId)).toBe(true);
  });
});
