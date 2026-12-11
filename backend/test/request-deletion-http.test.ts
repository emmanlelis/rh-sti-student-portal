import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/http/errors.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { jpegBuffer, pngBuffer } from './support/image-fixtures.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeTestApp,
  openDraft,
  people,
  studentIdOf,
  TEST_PASSWORD,
  type TestApp,
  verifyAccount,
} from './support/make-test-app.js';

/**
 * The office's three ways of getting rid of a request, over HTTP.
 *
 * Two facts hold this screen together and both are service behaviour, so both are provable without a
 * database: a delete hides the request from every read that asks "what may I work on", and a purge is
 * refused wherever a card or a replacement was filed from the request. The first is the point of the
 * soft state, the second is the point of the hard one.
 *
 * What is deliberately *not* claimed here is that PostgreSQL enforced any of it. That `id_records`
 * really refuses the `DELETE` the purge attempts, and that the history row dies only for the one
 * statement holding the purge ticket, are trigger-and-FK rules - `request-deletion-integration.test.ts`
 * owns them, and a unit test that read green here would not have proved them.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;
let adminToken: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(async () => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
  adminToken = await tokenFor(admin.email);
});

async function tokenFor(email: string): Promise<string> {
  const response = await request(app)
    .post(`${API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });
  return response.body.accessToken as string;
}

async function uploadBoth(email: string, applicationId: string): Promise<void> {
  const token = await tokenFor(email);
  for (const [type, bytes] of [
    ['photo', jpegBuffer(120, 150)],
    ['signature', pngBuffer(200, 60)],
  ] as const) {
    const response = await request(app)
      .post(`${API}/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('type', type)
      .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' });
    expect(response.status).toBe(201);
  }
}

/** A submitted application waiting in the queue - the state a Delete button is offered on. */
async function submitApplication(email = juan.email): Promise<string> {
  const applicationId = (await openDraft(app, email, COMPLETE_INFORMATION)).id;
  await uploadBoth(email, applicationId);
  await verifyAccount(app, studentIdOf(email));

  const response = await request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${await tokenFor(email)}`);
  expect(response.status).toBe(200);
  return applicationId;
}

function remove(applicationId: string, token = adminToken) {
  return request(app)
    .delete(`${API}/applications/${applicationId}`)
    .set('Authorization', `Bearer ${token}`);
}

function restore(applicationId: string, token = adminToken) {
  return request(app)
    .post(`${API}/applications/${applicationId}/restore`)
    .set('Authorization', `Bearer ${token}`);
}

function purge(applicationId: string, token = adminToken) {
  return request(app)
    .delete(`${API}/applications/${applicationId}/purge`)
    .set('Authorization', `Bearer ${token}`);
}

function folder(token = adminToken) {
  return request(app).get(`${API}/applications/deleted`).set('Authorization', `Bearer ${token}`);
}

async function queueIds(): Promise<string[]> {
  const response = await request(app)
    .get(`${API}/review/queue`)
    .set('Authorization', `Bearer ${adminToken}`);
  return (response.body.items as { applicationId: string }[]).map((item) => item.applicationId);
}

/** The keys the uploads of this application wrote, read back from the documents the API stored. */
function keysOf(applicationId: string): string[] {
  return fixture.documents.rows
    .filter((row) => row.applicationId === applicationId)
    .map((row) => row.storageKey);
}

describe('the delete', () => {
  it('moves a submitted request to Recently Deleted and answers with where it went', async () => {
    const applicationId = await submitApplication();
    fixture.applications.adminNames.set(admin.id, 'R. Registrar');

    const response = await remove(applicationId);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ applicationId, state: 'deleted' });

    const folderResponse = await folder();
    expect(folderResponse.body.total).toBe(1);
    expect(folderResponse.body.items[0]).toMatchObject({
      applicationId,
      studentNumber: juan.number,
      fullName: 'Juan Dela Cruz',
      status: 'submitted',
      deletedByFullName: 'R. Registrar',
      hasCard: false,
      hasSuccessor: false,
    });
    expect(typeof folderResponse.body.items[0].deletedAt).toBe('string');
  });

  it('takes the request out of every worklist without touching the row', async () => {
    const applicationId = await submitApplication();

    expect(await queueIds()).toContain(applicationId);
    expect((await remove(applicationId)).status).toBe(200);

    expect(await queueIds()).not.toContain(applicationId);

    // The student's own list, and the detail both roles read: a request the office put away is not
    // one either of them can be shown, and the row behind the answer is still there to restore.
    const mine = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);
    expect(mine.body.items).toHaveLength(0);

    const detail = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detail.status).toBe(404);

    expect(fixture.applications.rows.map((row) => row.id)).toContain(applicationId);
  });

  it('frees the student to file a new request, which is the whole point of not destroying it', async () => {
    const first = await submitApplication();
    await remove(first);

    const second = await request(app)
      .post(`${API}/applications`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`)
      .send({});

    expect(second.status).toBe(200);
    expect(second.body.application.id).not.toBe(first);
    expect(second.body.application).toMatchObject({ status: 'draft', isEditable: true });
  });

  it('refuses a second delete of the same request and keeps the folder at one row', async () => {
    const applicationId = await submitApplication();

    expect((await remove(applicationId)).status).toBe(200);
    const again = await remove(applicationId);

    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/already in Recently Deleted/u);
    expect((await folder()).body.total).toBe(1);
  });

  it('answers an id that was never an application with 404', async () => {
    const response = await remove('00000000-0000-4000-8000-000000000000');

    expect(response.status).toBe(404);
    expect((await folder()).body.total).toBe(0);
  });
});

describe('the restore', () => {
  it('puts the request back in the queue with the status it was set aside with', async () => {
    const applicationId = await submitApplication();
    await remove(applicationId);

    const response = await restore(applicationId);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ applicationId, state: 'restored' });

    expect(await queueIds()).toContain(applicationId);
    expect((await folder()).body.total).toBe(0);
  });

  it('refuses a request nobody deleted, because there is nothing to bring back', async () => {
    const applicationId = await submitApplication();

    const response = await restore(applicationId);

    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/not deleted/u);
    expect(await queueIds()).toContain(applicationId);
  });
});

describe('the purge', () => {
  it('refuses a request that is not in the folder, and says which step is missing', async () => {
    const applicationId = await submitApplication();

    const response = await purge(applicationId);

    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/Delete this request first/u);
    expect(fixture.applications.rows).toHaveLength(1);
  });

  it('removes the request, its decisions and the bytes its documents pointed at', async () => {
    const applicationId = await submitApplication();
    const keys = keysOf(applicationId);
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(fixture.storage.objects.has(key)).toBe(true);

    // The fake models the identity tables, so the join from `student_documents` to the storage key is
    // supplied here - from the rows the uploads above actually wrote, not from a key invented below.
    fixture.applications.storedKeys.set(applicationId, keys);
    await remove(applicationId);

    const response = await purge(applicationId);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      purged: true,
      applicationNumber: expect.any(String),
      cardErased: false,
    });

    expect(fixture.applications.rows).toHaveLength(0);
    expect(fixture.applications.history.entries).toHaveLength(0);
    expect(fixture.storage.keysDeleted).toEqual(expect.arrayContaining(keys));
    expect((await folder()).body.total).toBe(0);
  });

  it('takes an issued card with the request, and says so in the answer', async () => {
    const applicationId = await submitApplication();
    await remove(applicationId);
    fixture.applications.cardOf.set(applicationId, 'issued');

    const response = await purge(applicationId);

    expect(response.status).toBe(200);
    expect(response.body.cardErased).toBe(true);

    expect(fixture.applications.rows).toHaveLength(0);
    expect((await folder()).body.total).toBe(0);
  });

  it('refuses where the card was itself replaced, and leaves the request in the folder', async () => {
    const applicationId = await submitApplication();
    await remove(applicationId);
    fixture.applications.cardOf.set(applicationId, 'superseded');

    const response = await purge(applicationId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.requestHasSuccessor);
    expect(response.body.error.message).toMatch(/newer card first/u);

    expect(fixture.applications.rows).toHaveLength(1);
    expect((await folder()).body.items[0]).toMatchObject({
      hasCard: true,
      hasSuccessor: true,
    });
  });

  it('refuses while a replacement on the request is still open', async () => {
    const applicationId = await submitApplication();
    await remove(applicationId);
    fixture.applications.openReplacementOf.add(applicationId);

    const response = await purge(applicationId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.requestHasOpenReplacement);
    expect(response.body.error.message).toMatch(/Reject or withdraw the replacement first/u);

    // The filing is the unfinished act, so the refusal has to leave everything the next move needs.
    expect(fixture.applications.rows).toHaveLength(1);
    expect(fixture.applications.history.entries).toHaveLength(1);
    expect((await folder()).body.items[0]).toMatchObject({ hasOpenReplacement: true });
  });

  it('answers the successor first where a card is both superseded and still filed for', async () => {
    // Not a tidiness rule: the transaction checks the plastic before the paperwork, and an operator
    // told to withdraw a filing whose card has already been replaced would be sent on an errand that
    // does not free the purge.
    const applicationId = await submitApplication();
    await remove(applicationId);
    fixture.applications.cardOf.set(applicationId, 'superseded');
    fixture.applications.openReplacementOf.add(applicationId);

    const response = await purge(applicationId);

    expect(response.body.error.code).toBe(ERROR_CODES.requestHasSuccessor);
  });
});

describe('the folder, and who may open it', () => {
  it('is the office’s: a student is refused the list and every one of the three moves', async () => {
    const applicationId = await submitApplication();
    await remove(applicationId);
    const studentToken = await tokenFor(juan.email);

    expect((await folder(studentToken)).status).toBe(403);
    expect((await restore(applicationId, studentToken)).status).toBe(403);
    expect((await purge(applicationId, studentToken)).status).toBe(403);

    // Deleting one's own paperwork is the temptation this screen exists to deny.
    expect((await remove(applicationId, studentToken)).status).toBe(403);

    expect((await folder()).body.total).toBe(1);
  });

  it('refuses anybody who has not signed in', async () => {
    const applicationId = await submitApplication();

    expect((await request(app).get(`${API}/applications/deleted`)).status).toBe(401);
    expect((await request(app).delete(`${API}/applications/${applicationId}`)).status).toBe(401);
  });

  it('holds every deleted request, and only those', async () => {
    const juanId = await submitApplication(juan.email);
    const mariaId = await submitApplication(maria.email);
    const kept = (await openDraft(app, juan.email)).id;

    await remove(juanId);
    await remove(mariaId);

    const response = await folder();

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
    expect(
      (response.body.items as { applicationId: string }[]).map((item) => item.applicationId).sort(),
    ).toEqual([juanId, mariaId].sort());
    expect(kept).toBeTruthy();

    // The draft the office never touched is still the student's to work on.
    expect(await queueIds()).toEqual([]);
    const mine = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);
    expect(mine.body.items.map((row: { id: string }) => row.id)).toEqual([kept]);
  });

  it('is not reached by the route that names one application by id', async () => {
    // `/applications/deleted` is registered before `/applications/:applicationId`; a reorder would
    // answer this request with a 404 about an application called "deleted".
    const response = await folder();

    expect(response.status).toBe(200);
    expect(response.body.items).toEqual([]);
  });
});
