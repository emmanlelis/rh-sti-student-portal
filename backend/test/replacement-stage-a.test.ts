import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { IdRecordStatus } from '@rh-sti/shared';

import { hashPassword } from '../src/modules/auth/password.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeTestApp,
  openDraft,
  people,
  TEST_PASSWORD,
  type TestApp,
  verifyAccount,
} from './support/make-test-app.js';
import type { FakeCard } from './support/fake-replacements-repository.js';
import {
  accountStatus,
  approvedCardOf,
  uploadBoth as sharedUploadBoth,
} from './support/replacement-fixtures.js';

/**
 * Stage A on the in-memory graph: what a student may ask for, what gets created, and what the
 * answer is when they may not.
 *
 * The application half of the fixture is earned, not written. The student drafts, uploads two
 * real images, submits and is approved by a real administrator through the real routes, so
 * `A_old` reaches `approved` the way the workflow produces it and the status history is the one
 * the review service actually wrote.
 *
 * The card is the exception, and cannot be otherwise: `id_records` has no writer until the
 * printing phase, so no sequence of requests can put a card in a student's hands. Its status is
 * therefore supplied to {@link FakeCard}, and that single field is the only state in this file
 * that a route could not have produced.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
});

async function tokenFor(email: string): Promise<string> {
  const response = await request(app)
    .post(`${API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });
  return response.body.accessToken as string;
}

async function uploadBoth(email: string, applicationId: string): Promise<void> {
  await sharedUploadBoth(app, email, applicationId);
}

/** The state Stage A is handed: an approved application, and a card that reached the student. */
function cardOfApprovedApplication(
  email: string,
  studentId: string,
  cardStatus: IdRecordStatus = 'released',
): Promise<FakeCard> {
  return approvedCardOf(fixture, app, email, studentId, cardStatus);
}

async function openRequest(token: string, body: Record<string, unknown>) {
  return request(app)
    .post(`${API}/replacement-requests`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

const LOST_CARD = { reasonType: 'lost' };

describe('creating the request', () => {
  it('suspends the old application and hands back both halves of the new one', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(200);
    expect(response.body.request).toMatchObject({
      studentId: juan.studentId,
      idRecordId: card.idRecordId,
      status: 'open',
      reasonType: 'lost',
      reasonDetail: null,
      previousApplicationStatus: 'approved',
    });
    expect(response.body.request.resultingApplicationId).toBe(response.body.application.id);

    expect(fixture.applications.rows.find((row) => row.id === card.applicationId)?.status).toBe(
      'replacement_requested',
    );
  });

  it('records the suspension in the history the student reads', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    await openRequest(await tokenFor(juan.email), { idRecordId: card.idRecordId, ...LOST_CARD });

    expect(fixture.applications.history.forApplication(card.applicationId).at(-1)).toMatchObject({
      fromStatus: 'approved',
      toStatus: 'replacement_requested',
      changedByRole: 'student',
      reason: null,
    });
  });

  it('gives the student a replacement draft that carries the approved information', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    const replacement = fixture.applications.rows.find(
      (row) => row.id === response.body.request.resultingApplicationId,
    );
    expect(replacement).toMatchObject({
      type: 'replacement',
      status: 'draft',
      studentId: juan.studentId,
      fullName: 'Juan Dela Cruz',
      grade: '12',
      section: 'Mabini',
      track: 'TechPro Track',
      cluster: 'Maritime',
      contactNumber: '09171234567',
    });
    expect(replacement?.submittedAt).toBeNull();

    // Ready to submit the moment it exists: the snapshot came across with the copies, so the
    // only thing a replacement application is missing is whatever the student chooses to correct.
    expect(response.body.application.readiness.canSubmit).toBe(true);
  });

  it('copies both files to keys of their own, pending and at version one', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });
    const newId = response.body.request.resultingApplicationId as string;

    const originals = fixture.documents.rows.filter(
      (row) => row.applicationId === card.applicationId,
    );
    const copies = fixture.documents.rows.filter((row) => row.applicationId === newId);

    expect(copies.map((row) => row.documentType).sort()).toEqual(['photo', 'signature']);
    for (const copy of copies) {
      const original = originals.find((row) => row.documentType === copy.documentType);
      expect(original).toBeDefined();
      expect(copy.storageKey).not.toBe(original?.storageKey);
      expect(copy.sha256).toBe(original?.sha256);
      expect(copy.sizeBytes).toBe(original?.sizeBytes);
      expect(copy.widthPx).toBe(original?.widthPx);
      expect(copy.reviewStatus).toBe('pending');
      expect(copy.version).toBe(1);
      expect(copy.isCurrent).toBe(true);
      // The bytes travel unchanged, which is the whole argument for copying rather than asking
      // the student for a new photograph.
      expect(fixture.storage.objects.get(copy.storageKey)).toEqual(
        fixture.storage.objects.get(original!.storageKey),
      );
    }
    // The originals keep their rows and their verdicts: nothing about the old application is
    // rewritten by a replacement being requested.
    expect(originals.every((row) => row.isCurrent)).toBe(true);
    expect(originals.map((row) => row.reviewStatus)).toEqual(['pending', 'pending']);
  });

  it('records the reason detail it is given and nothing it is not', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      reasonType: 'damaged',
      reasonDetail: 'The laminate split along the edge.',
    });

    expect(response.body.request.reasonDetail).toBe('The laminate split along the edge.');
    expect(fixture.replacements.writes).toHaveLength(1);
    expect(fixture.replacements.writes[0]?.reasonDetail).toBe('The laminate split along the edge.');

    const plain = await openRequest(await tokenFor(maria.email), {
      idRecordId: (await cardOfApprovedApplication(maria.email, maria.studentId)).idRecordId,
      ...LOST_CARD,
    });
    expect(plain.body.request.reasonDetail).toBeNull();
  });
});

describe('asking twice', () => {
  it('returns the request that exists instead of opening a second one', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const token = await tokenFor(juan.email);

    const first = await openRequest(token, { idRecordId: card.idRecordId, ...LOST_CARD });
    const second = await openRequest(token, { idRecordId: card.idRecordId, ...LOST_CARD });

    expect(second.status).toBe(200);
    expect(second.body.request.id).toBe(first.body.request.id);
    expect(second.body.application.id).toBe(first.body.application.id);

    expect(fixture.replacements.requests).toHaveLength(1);
    expect(fixture.replacements.writes).toHaveLength(1);
    expect(fixture.documents.rows.filter((row) => row.isCurrent)).toHaveLength(4);
    // Two files copied, and the second call copied nothing.
    expect(fixture.storage.keysWritten).toHaveLength(4);
  });

  it('does not treat its own replacement draft as a conflicting application', async () => {
    // The order is the whole test. `A_new` is a draft, so it occupies the editable slot; a
    // second POST that consulted the editable guard first would answer 409 about a refresh of a
    // page that had been accepted.
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const token = await tokenFor(juan.email);

    const first = await openRequest(token, { idRecordId: card.idRecordId, ...LOST_CARD });
    expect(
      fixture.applications.rows.find((row) => row.id === first.body.request.resultingApplicationId)
        ?.status,
    ).toBe('draft');

    const second = await openRequest(token, { idRecordId: card.idRecordId, ...LOST_CARD });
    expect(second.status).toBe(200);
    expect(second.body.error).toBeUndefined();
  });
});

describe('who may ask', () => {
  it('refuses a card that belongs to another student', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const response = await openRequest(await tokenFor(maria.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(403);
    expect(fixture.replacements.requests).toHaveLength(0);
  });

  it('believes the application, not the card, when the two name different students', async () => {
    // The case the rule exists for: `id_records.student_id` has no foreign key, so a row can
    // name the caller while the application behind it names somebody else. Ownership is read
    // through the application, so the answer is 403 rather than a way in.
    const draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);
    await uploadBoth(juan.email, draft.id);

    const card = fixture.replacements.addCard({
      applicationId: draft.id,
      applicationStudentId: juan.studentId,
      cardStudentId: maria.studentId,
    });

    const response = await openRequest(await tokenFor(maria.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(403);
    expect(fixture.replacements.requests).toHaveLength(0);
  });

  it('tells the real owner that the row is corrupt, instead of refusing them', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const corrupt = fixture.replacements.addCard({
      applicationId: card.applicationId,
      applicationStudentId: juan.studentId,
      cardStudentId: maria.studentId,
    });

    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: corrupt.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(fixture.replacements.requests).toHaveLength(0);
  });

  it("refuses an administrator, who requests nothing on a student's behalf", async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    expect(
      (
        await openRequest(await tokenFor(admin.email), {
          idRecordId: card.idRecordId,
          ...LOST_CARD,
        })
      ).status,
    ).toBe(403);
  });

  it('requires a token', async () => {
    const response = await request(app).post(`${API}/replacement-requests`).send(LOST_CARD);
    expect(response.status).toBe(401);
  });
});

describe('eligibility', () => {
  for (const status of [
    'pending_print',
    'printed',
    'ready_for_release',
    'replaced',
    'deactivated',
  ] as const) {
    it(`refuses a card that is "${status}", because it never reached the student`, async () => {
      const card = await cardOfApprovedApplication(juan.email, juan.studentId, status);
      const response = await openRequest(await tokenFor(juan.email), {
        idRecordId: card.idRecordId,
        ...LOST_CARD,
      });

      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
      expect(response.body.error.message).toContain(status);
      expect(fixture.replacements.requests).toHaveLength(0);
      expect(fixture.applications.rows.filter((row) => row.type === 'replacement')).toHaveLength(0);
      expect(fixture.applications.rows.find((row) => row.id === card.applicationId)?.status).toBe(
        'approved',
      );
    });
  }

  it('refuses a released card whose application was never approved', async () => {
    // The card alone is not the rule. An application still in the pipeline has no value in
    // `replacement_requests_previous_status_valid` that would describe it, so restoring it later
    // would be guesswork.
    const draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);
    const card = fixture.replacements.addCard({
      applicationId: draft.id,
      applicationStudentId: juan.studentId,
    });

    // Verified, because a pending account is now refused first and would answer this test with a
    // different 409 than the one it is about.
    await verifyAccount(app, juan.studentId);

    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('draft');
    expect(fixture.replacements.requests).toHaveLength(0);
  });

  it('refuses while the student has an unsubmitted application of their own', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    // Earned, not inserted: the draft route creates a second draft once the first is approved.
    const second = await openDraft(app, juan.email, COMPLETE_INFORMATION);

    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('EDITABLE_APPLICATION_EXISTS');
    expect(fixture.applications.rows.find((row) => row.id === second.id)?.status).toBe('draft');
    expect(fixture.replacements.requests).toHaveLength(0);
    // Refused before a single byte was copied: only the two uploads are in storage.
    expect(fixture.storage.keysWritten).toHaveLength(2);
  });

  it('says which card does not exist', async () => {
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      ...LOST_CARD,
    });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });
});

describe('the body', () => {
  it('asks for an explanation when the reason is "other"', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      reasonType: 'other',
    });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual([
      { path: 'reasonDetail', message: 'Describe the reason so the office can act on it.' },
    ]);
    expect(fixture.replacements.writes).toHaveLength(0);
  });

  it('rejects a reason that is not in the vocabulary', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      reasonType: 'left_it_on_the_bus',
    });

    expect(response.status).toBe(422);
    expect(response.body.error.details?.[0]?.path).toBe('reasonType');
  });

  it('rejects an identifier that is not a uuid', async () => {
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: 'card-1',
      ...LOST_CARD,
    });

    expect(response.status).toBe(422);
    expect(response.body.error.details?.[0]?.path).toBe('idRecordId');
  });
});

describe('when the transaction refuses', () => {
  it('answers the lost race generically and removes the files it copied', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    fixture.replacements.loseOpenRace = true;

    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
    expect(fixture.replacements.requests).toHaveLength(0);

    // Four keys written across two applications, then the two copies deleted again.
    expect(fixture.storage.keysWritten).toHaveLength(4);
    expect(fixture.storage.keysDeleted).toHaveLength(2);
    expect(fixture.storage.objects).toHaveLength(2);
  });
});

describe('the student the request is opened for', () => {
  /**
   * Move a verified account back to `pending`, which no route can do.
   *
   * `accountStatusUpdateSchema` offers three statuses and `pending` is not one of them - a decided
   * account does not go back and erase its own verdict - while PostgreSQL still stores the row,
   * because `student_accounts_verification_coherent` constrains only `verified`. What is left is
   * the inherited paperwork the gate exists for: an application approved and a card handed over
   * while the account was verified, and a status column that has since been reset outside these
   * routes. The status is supplied here; the application, the verdict and the card are earned.
   */
  function accountBackToPending(): void {
    fixture.auth.unverifyAccount(juan.studentId);
    expect(fixture.auth.accountStatusFor(juan.studentId)).toBe('pending');
  }

  /**
   * Ask, and require both the refusal and the unchanged world.
   *
   * The counts are snapshotted rather than written as literals because the fixtures differ in how
   * many rows they earned on the way here. What does not differ is what a refusal costs: nothing.
   * `A_new`, its two copied documents, the ledger row and the suspension history are one
   * transaction, and the eligibility guard sits in front of every write - including the storage
   * copies the service stages before it calls the repository.
   */
  async function refuseStudent(card: FakeCard, token: string, about: string): Promise<void> {
    const before = {
      requests: fixture.replacements.requests.length,
      applications: fixture.applications.rows.length,
      documents: fixture.documents.rows.length,
      history: fixture.applications.history.entries.length,
      storage: fixture.storage.keysWritten.length,
    };

    const response = await openRequest(token, { idRecordId: card.idRecordId, ...LOST_CARD });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain(about);

    expect(fixture.replacements.requests).toHaveLength(before.requests);
    expect(fixture.applications.rows).toHaveLength(before.applications);
    expect(fixture.documents.rows).toHaveLength(before.documents);
    expect(fixture.applications.history.entries).toHaveLength(before.history);
    expect(fixture.storage.keysWritten).toHaveLength(before.storage);

    // The suspension is the write the guard is there to prevent, so the application the request
    // would have parked is still where the office left it.
    expect(fixture.applications.rows.find((row) => row.id === card.applicationId)?.status).toBe(
      'approved',
    );
    expect(card.cardStatus).toBe('released');
  }

  it('refuses a student whose account is not verified', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    accountBackToPending();

    await refuseStudent(card, await tokenFor(juan.email), 'pending');
  });

  it('refuses a rejected account and a disabled one by the same code, in words that name which', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);

    await accountStatus(app, juan.email, 'rejected');
    await refuseStudent(card, await tokenFor(juan.email), 'rejected');

    // Re-verified, then withdrawn: the same code about a different status, and the sentence is what
    // tells the office which desk to go back to.
    await verifyAccount(app, juan.studentId);

    // `disabled` locks the login, so the token is minted while the account still answers. The guard
    // reads the row and not the token: a session that outlived its access is refused all the same.
    const token = await tokenFor(juan.email);
    await accountStatus(app, juan.email, 'disabled');
    await refuseStudent(card, token, 'disabled');
  });

  it('refuses a student who has no account at all, from the layer that reads it first', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    const token = await tokenFor(juan.email);

    // The application's foreign key is on `students`, not on `student_accounts`, so a roster row with
    // no login behind it is a state the schema admits, and the eligibility message has a sentence for
    // it. On *this* route the request never reaches that sentence: `resolveStudentScope` turns a
    // token into a student row by reading the same account, and without it the caller has no record
    // to ask on behalf of - a 403 before the guard. Issuance is where the missing account arrives as
    // `ID_RECORD_STUDENT_NOT_ELIGIBLE`, because there the caller is an administrator.
    const index = fixture.auth.accounts.findIndex(
      (account) => account.studentId === juan.studentId,
    );
    expect(index).not.toBe(-1);
    fixture.auth.accounts.splice(index, 1);

    const before = fixture.applications.rows.length;
    const response = await openRequest(token, { idRecordId: card.idRecordId, ...LOST_CARD });

    expect(response.status).toBe(403);
    expect(fixture.replacements.requests).toHaveLength(0);
    expect(fixture.applications.rows).toHaveLength(before);
  });

  it('refuses a student whose roster row has been withdrawn', async () => {
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    // No implemented route writes `students.deleted_at`; the harness hook stands in for it, and the
    // candidate read does not filter it - the gate has to see the stamp to refuse on it.
    fixture.auth.deleteStudent(juan.studentId);

    await refuseStudent(card, await tokenFor(juan.email), 'withdrawn');
  });

  it('opens the request as soon as the account is verified again', async () => {
    // The gate is a read of the current row, not a verdict remembered: nothing about the first
    // refusal makes the second call fail, and the student whose account is put right is handed the
    // request they were refused a moment ago.
    const card = await cardOfApprovedApplication(juan.email, juan.studentId);
    accountBackToPending();

    expect(
      (await openRequest(await tokenFor(juan.email), { idRecordId: card.idRecordId, ...LOST_CARD }))
        .status,
    ).toBe(409);

    await verifyAccount(app, juan.studentId);
    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(200);
    expect(response.body.request.status).toBe('open');
    expect(fixture.replacements.requests).toHaveLength(1);
  });

  it('refuses the student before it reports the card that was never handed over', async () => {
    // Both refusals are true of this request, and they send the office to different desks: a card
    // still on the shelf is the printing pipeline's, an unverified student is the record's. The
    // transaction asks about the student first, so the pre-read has to as well.
    const card = await cardOfApprovedApplication(juan.email, juan.studentId, 'ready_for_release');
    accountBackToPending();

    const response = await openRequest(await tokenFor(juan.email), {
      idRecordId: card.idRecordId,
      ...LOST_CARD,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).not.toContain('ready_for_release');
    expect(fixture.replacements.requests).toHaveLength(0);
  });
});
