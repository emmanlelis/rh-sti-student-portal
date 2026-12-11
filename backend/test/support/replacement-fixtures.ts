import type { Express } from 'express';
import request from 'supertest';
import { expect } from 'vitest';

import type { ApplicationStatus, IdRecordStatus } from '@rh-sti/shared';

import {
  API,
  COMPLETE_INFORMATION,
  bearerToken,
  openDraft,
  people,
  studentIdOf,
  type TestApp,
  verifyAccount,
} from './make-test-app.js';
import type { FakeCard } from './fake-replacements-repository.js';
import { jpegBuffer, pngBuffer } from './image-fixtures.js';

/**
 * The state the replacement routes are handed, earned through the real API.
 *
 * The application half is not written by hand. The student drafts, uploads two real images,
 * submits and is approved by a real administrator through the real decision route, so `A_old`
 * reaches `approved` the way the workflow produces it and the status history is the one the
 * review service actually wrote.
 *
 * Two things cannot be earned, and both are gaps in what the office would have to do rather than
 * shortcuts taken here:
 *
 * - a *released* card. The printing phase gave `id_records` a writer and Phase 5D gave
 *   `ready_for_release` one, but neither reaches `released` - that is 5E - so a replacement's
 *   original card, which Stage A will only accept in that status, is supplied to {@link FakeCard}.
 * - The statuses after `approved` that a replacement can be asked about (`rfid_assigned`,
 *   `ready_for_release`, `released`) - `ready_for_release` now has a writer, but only as a pair with
 *   a printed card, and a replacement's original has its own card to look after - and the ledger's
 *   own CHECK says those, along with `for_printing`, which Phase 5C gave a writer but which a
 *   replacement's original cannot reach again, are among the statuses a suspended application can be
 *   restored to. Proving the restoration is exact for each of them therefore goes through
 *   {@link advanceOldApplication}, which is the honest name for the same gap.
 */

const { admin } = people;

/** Both current files, uploaded by the student who owns the draft. */
export async function uploadBoth(
  app: Express,
  email: string,
  applicationId: string,
): Promise<void> {
  const token = await bearerToken(app, email);
  for (const [type, bytes] of [
    ['photo', jpegBuffer(220, 280)],
    ['signature', pngBuffer(260, 90)],
  ] as const) {
    const response = await request(app)
      .post(`${API}/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('type', type)
      .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' });

    expect(response.status, `${type} upload failed`).toBe(201);
  }
}

/** An approved application, and a card that reached the student's hands. */
export async function approvedCardOf(
  fixture: TestApp,
  app: Express,
  email: string,
  studentId: string,
  cardStatus: IdRecordStatus = 'released',
): Promise<FakeCard> {
  const draft = await openDraft(app, email, COMPLETE_INFORMATION);
  await uploadBoth(app, email, draft.id);
  await verifyAccount(app, studentId);

  const token = await bearerToken(app, email);
  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/submit`)
        .set('Authorization', `Bearer ${token}`)
        .send()
    ).status,
  ).toBe(200);

  expect(
    (
      await request(app)
        .post(`${API}/applications/${draft.id}/decision`)
        .set('Authorization', `Bearer ${await bearerToken(app, admin.email)}`)
        .send({ decision: 'approve' })
    ).status,
  ).toBe(200);

  return fixture.replacements.addCard({
    applicationId: draft.id,
    applicationStudentId: studentId,
    cardStatus,
  });
}

/**
 * The account decision, through the route that writes it.
 *
 * Setting `accounts[i].status` on the identity fake would be the fixture asserting its own
 * shorthand: the route is what ties a `verified` verdict to the who-and-when
 * `student_accounts_verification_coherent` demands, and it is the only way the office can withdraw
 * access at all. `pending` is deliberately not offered - `accountStatusUpdateSchema` refuses it, so
 * a test that wants that status says so where it uses it.
 */
export async function accountStatus(
  app: Express,
  email: string,
  status: 'verified' | 'rejected' | 'disabled',
): Promise<void> {
  const response = await request(app)
    .patch(`${API}/students/${studentIdOf(email)}/account`)
    .set('Authorization', `Bearer ${await bearerToken(app, admin.email)}`)
    .send({ status });

  if (response.status !== 200) {
    throw new Error(
      `Account decision "${status}" failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
}

/**
 * The five statuses the ledger's CHECK says a suspended application can be restored to, which is
 * what a resolution test has to walk.
 */
export const RESTORE_TARGETS = [
  'approved',
  'for_printing',
  'rfid_assigned',
  'ready_for_release',
  'released',
] as const satisfies readonly ApplicationStatus[];

export type RestoreTarget = (typeof RESTORE_TARGETS)[number];

/**
 * Put an already-approved application into a status the workflow does not reach here.
 *
 * `approved` is the one target the routes above reach on their own. Since Phase 5C, `for_printing`
 * has a writer too - the office cutting a card moves its application, and `id-records.test.ts`
 * earns that status rather than supplying it - but a replacement's `A_old` already holds a card by
 * the time Stage A reads it, so moving it again by hand is what a restoration walk needs. The last
 * three statuses still have no writer at all, so a test that wants the restoration to be exact for
 * each of them supplies the status here and takes no credit for it.
 */
export function advanceOldApplication(
  fixture: TestApp,
  applicationId: string,
  status: RestoreTarget,
): void {
  fixture.applications.setStatus(applicationId, status);
}

/** The ids a resolution needs, read out of a successful Stage A call. */
export type Opened = {
  readonly requestId: string;
  readonly newApplicationId: string;
};

/** Ask for a replacement, and fail the test loudly if the fixture could not make it. */
export async function openReplacement(
  app: Express,
  token: string,
  idRecordId: string,
  body: Record<string, unknown> = { reasonType: 'lost' },
): Promise<Opened> {
  const response = await request(app)
    .post(`${API}/replacement-requests`)
    .set('Authorization', `Bearer ${token}`)
    .send({ idRecordId, ...body });

  if (response.status !== 200) {
    throw new Error(
      `Opening a replacement request failed: ${response.status} ${JSON.stringify(response.body)}`,
    );
  }

  return {
    requestId: response.body.request.id as string,
    newApplicationId: response.body.request.resultingApplicationId as string,
  };
}

/** The student ending their own request. */
export function withdrawRequest(app: Express, token: string, requestId: string) {
  return request(app)
    .post(`${API}/replacement-requests/${requestId}/withdraw`)
    .set('Authorization', `Bearer ${token}`)
    .send();
}

export const REJECTION_REASON = 'The office found the card in the drawer.';

/** The administrator refusing a request. */
export function rejectRequest(
  app: Express,
  token: string,
  requestId: string,
  body: Record<string, unknown> = { reason: REJECTION_REASON },
) {
  return request(app)
    .post(`${API}/replacement-requests/${requestId}/reject`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

/**
 * The administrator issuing the card an approved request asks for.
 *
 * No body: everything an issuance needs is already in the ledger, so the request id is the whole
 * input. POST rather than PUT because the answer is a card that did not exist a moment ago.
 */
export function issueRequest(app: Express, token: string, requestId: string) {
  return request(app)
    .post(`${API}/replacement-requests/${requestId}/issue`)
    .set('Authorization', `Bearer ${token}`)
    .send();
}
