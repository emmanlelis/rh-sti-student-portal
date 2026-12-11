import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MAX_DECISION_REASON_CHARACTERS } from '@rh-sti/shared';

import { hashPassword } from '../src/modules/auth/password.js';
import {
  API,
  bearerToken,
  makeTestApp,
  people,
  TEST_PASSWORD,
  type TestApp,
} from './support/make-test-app.js';
import {
  advanceOldApplication,
  approvedCardOf,
  openReplacement,
  REJECTION_REASON,
  rejectRequest,
  RESTORE_TARGETS,
  withdrawRequest,
  type RestoreTarget,
} from './support/replacement-fixtures.js';

/**
 * Stage B's refusals: an administrator rejecting a replacement request, and a student withdrawing
 * one they opened.
 *
 * The applications are earned through the real routes - see `approvedCardOf` - and the two things
 * no implemented route can produce are named there: the card, and the four statuses after
 * `approved`. Everything else in this file is a sequence of HTTP calls.
 *
 * What is under test is not the shape of the answer, which the Stage A file covers, but who may
 * give it, what it does to the three rows it touches, and what happens when the row a caller read
 * is not the row the transaction finds.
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

const tokenFor = (email: string) => bearerToken(app, email);

type Opened = {
  readonly requestId: string;
  readonly newApplicationId: string;
  readonly oldApplicationId: string;
  readonly idRecordId: string;
  readonly token: string;
};

/** An open request: an approved application, a released card, and a replacement draft. */
async function openFor(email = juan.email, studentId = juan.studentId): Promise<Opened> {
  const card = await approvedCardOf(fixture, app, email, studentId);
  const token = await tokenFor(email);
  const opened = await openReplacement(app, token, card.idRecordId);

  return {
    ...opened,
    oldApplicationId: card.applicationId,
    idRecordId: card.idRecordId,
    token,
  };
}

/** Put an application that is already `approved` into one of the other four restoration targets. */
async function openedWithOldAt(status: RestoreTarget): Promise<Opened> {
  const card = await approvedCardOf(fixture, app, juan.email, juan.studentId);
  advanceOldApplication(fixture, card.applicationId, status);
  const token = await tokenFor(juan.email);
  const opened = await openReplacement(app, token, card.idRecordId);

  expect(row(card.applicationId)?.status).toBe('replacement_requested');
  expect(ledger(opened.requestId)?.previousApplicationStatus).toBe(status);

  return { ...opened, oldApplicationId: card.applicationId, idRecordId: card.idRecordId, token };
}

function row(applicationId: string) {
  return fixture.applications.rows.find((application) => application.id === applicationId);
}

function ledger(requestId: string) {
  return fixture.replacements.requests.find((request) => request.id === requestId);
}

/** Put a replacement draft through the pipeline as far as a decision. */
async function decideOnReplacementApplication(
  token: string,
  applicationId: string,
  decision: 'approve' | 'request_correction',
): Promise<void> {
  expect(
    (
      await request(app)
        .post(`${API}/applications/${applicationId}/submit`)
        .set('Authorization', `Bearer ${token}`)
        .send()
    ).status,
  ).toBe(200);

  const response = await request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${await tokenFor(admin.email)}`)
    .send(
      decision === 'approve'
        ? { decision }
        : { decision, reason: 'The photograph is a screenshot.', items: { photo: 'rejected' } },
    );

  expect(response.status).toBe(200);
}

/**
 * A hook that acts once.
 *
 * `interfereWithDecision` stands in for the writer that got a row changed between the service's
 * unlocked pre-read and the resolution's read of the locked ledger, and it runs *inside* a call to
 * the same route - a concurrent request, in other words. Without the latch the inner call would
 * interfere with itself.
 */
function once(action: () => unknown) {
  let fired = false;
  return async () => {
    if (fired) return;
    fired = true;
    await action();
  };
}

/** Install a hook, run the assertion, and leave no hook for the next test. */
async function interfering(
  action: () => unknown,
  then: () => Promise<request.Response>,
): Promise<request.Response> {
  fixture.replacements.interfereWithDecision = once(action);
  try {
    return await then();
  } finally {
    fixture.replacements.interfereWithDecision = null;
  }
}

describe('the student withdrawing', () => {
  it('ends the draft, restores the original and closes the ledger', async () => {
    const opened = await openFor();
    const response = await withdrawRequest(app, opened.token, opened.requestId);

    expect(response.status).toBe(200);
    expect(response.body.request).toMatchObject({
      id: opened.requestId,
      status: 'withdrawn',
      reviewedBy: juan.id,
      reviewedByRole: 'student',
      reviewNotes: null,
      previousApplicationStatus: 'approved',
    });
    expect(typeof response.body.request.reviewedAt).toBe('string');

    expect(response.body.application).toMatchObject({
      id: opened.newApplicationId,
      status: 'cancelled',
    });
    expect(response.body.restoredApplication).toMatchObject({
      id: opened.oldApplicationId,
      status: 'approved',
    });

    // A withdrawal is not a judgement, so the application keeps neither a reviewer nor a reason.
    expect(row(opened.newApplicationId)).toMatchObject({
      status: 'cancelled',
      reviewedBy: null,
      decisionReason: null,
      // The draft was never submitted, and `cancelled` says so: the timestamp stays NULL.
      submittedAt: null,
    });
    expect(row(opened.oldApplicationId)?.status).toBe('approved');
    expect(ledger(opened.requestId)?.status).toBe('withdrawn');
  });

  it('records both halves of the change in the history', async () => {
    const opened = await openFor();
    await withdrawRequest(app, opened.token, opened.requestId);

    expect(fixture.applications.history.forApplication(opened.newApplicationId)).toEqual([
      expect.objectContaining({
        fromStatus: 'draft',
        toStatus: 'cancelled',
        changedBy: juan.id,
        changedByRole: 'student',
        reason: null,
      }),
    ]);

    expect(fixture.applications.history.forApplication(opened.oldApplicationId).at(-1)).toEqual(
      expect.objectContaining({
        fromStatus: 'replacement_requested',
        toStatus: 'approved',
        changedBy: juan.id,
        changedByRole: 'student',
        // The restoration needs no explanation: the history table demands one only for a
        // refusal, and putting an application back is not one.
        reason: null,
      }),
    );
  });

  it('hands the student back the application, so a replacement can be requested again', async () => {
    // The restoration is not bookkeeping. `A_old` comes back to `approved`, the withdrawn draft is
    // no longer editable, and so the student is exactly where they were before: eligible again,
    // on the same card.
    const opened = await openFor();
    await withdrawRequest(app, opened.token, opened.requestId);

    const again = await request(app)
      .post(`${API}/replacement-requests`)
      .set('Authorization', `Bearer ${opened.token}`)
      .send({ idRecordId: opened.idRecordId, reasonType: 'lost' });

    expect(again.status).toBe(200);
    expect(again.body.request.id).not.toBe(opened.requestId);
    expect(again.body.request.previousApplicationStatus).toBe('approved');
  });
});

describe('the administrator rejecting', () => {
  it('ends the draft with the refusal on the record and restores the original', async () => {
    const opened = await openFor();
    const response = await rejectRequest(app, await tokenFor(admin.email), opened.requestId);

    expect(response.status).toBe(200);
    expect(response.body.request).toMatchObject({
      status: 'rejected',
      reviewedBy: admin.id,
      reviewedByRole: 'admin',
      reviewNotes: REJECTION_REASON,
    });

    expect(row(opened.newApplicationId)).toMatchObject({
      status: 'rejected',
      // An administrator's refusal is a judgement about the application too, so the row carries
      // who made it and why, the way a Phase 3 decision does.
      reviewedBy: admin.id,
      decisionReason: REJECTION_REASON,
      submittedAt: null,
    });
    expect(row(opened.oldApplicationId)?.status).toBe('approved');
    expect(ledger(opened.requestId)?.status).toBe('rejected');
  });

  it('records the refusal with its reason and the restoration without one', async () => {
    const opened = await openFor();
    await rejectRequest(app, await tokenFor(admin.email), opened.requestId);

    expect(fixture.applications.history.forApplication(opened.newApplicationId)).toEqual([
      expect.objectContaining({
        fromStatus: 'draft',
        toStatus: 'rejected',
        changedBy: admin.id,
        changedByRole: 'admin',
        reason: REJECTION_REASON,
      }),
    ]);
    expect(fixture.applications.history.forApplication(opened.oldApplicationId).at(-1)).toEqual(
      expect.objectContaining({
        fromStatus: 'replacement_requested',
        toStatus: 'approved',
        changedByRole: 'admin',
        reason: null,
      }),
    );
  });

  it('asks for the reason before it lets the refusal through', async () => {
    const opened = await openFor();
    const adminToken = await tokenFor(admin.email);

    const missing = await rejectRequest(app, adminToken, opened.requestId, {});
    expect(missing.status).toBe(422);
    expect(missing.body.error.details).toEqual([{ path: 'reason', message: expect.any(String) }]);

    expect((await rejectRequest(app, adminToken, opened.requestId, { reason: '   ' })).status).toBe(
      422,
    );
    expect(
      (
        await rejectRequest(app, adminToken, opened.requestId, {
          reason: 'x'.repeat(MAX_DECISION_REASON_CHARACTERS + 1),
        })
      ).status,
    ).toBe(422);

    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.newApplicationId)?.status).toBe('draft');
    expect(fixture.replacements.decisionWrites).toHaveLength(0);
  });
});

describe('who may resolve a request', () => {
  it('refuses a student trying to reject', async () => {
    const opened = await openFor();
    const response = await rejectRequest(app, opened.token, opened.requestId);

    expect(response.status).toBe(403);
    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.newApplicationId)?.status).toBe('draft');
  });

  it('refuses an administrator trying to withdraw', async () => {
    const opened = await openFor();
    const response = await withdrawRequest(app, await tokenFor(admin.email), opened.requestId);

    expect(response.status).toBe(403);
    expect(ledger(opened.requestId)?.status).toBe('open');
  });

  it('refuses a student reaching for another student’s request', async () => {
    const opened = await openFor();
    const response = await withdrawRequest(app, await tokenFor(maria.email), opened.requestId);

    expect(response.status).toBe(403);
    expect(response.body.error.message).toBe(
      'This replacement request belongs to another student.',
    );
    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.newApplicationId)?.status).toBe('draft');
    expect(row(opened.oldApplicationId)?.status).toBe('replacement_requested');
  });

  it('requires a token on both routes', async () => {
    const opened = await openFor();

    expect(
      (await request(app).post(`${API}/replacement-requests/${opened.requestId}/withdraw`).send())
        .status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post(`${API}/replacement-requests/${opened.requestId}/reject`)
          .send({ reason: REJECTION_REASON })
      ).status,
    ).toBe(401);
  });

  it('says which request is not there', async () => {
    const absent = '0f8fad5b-d9cb-469f-a165-70867728950e';

    expect((await withdrawRequest(app, await tokenFor(juan.email), absent)).status).toBe(404);
    expect((await rejectRequest(app, await tokenFor(admin.email), absent)).status).toBe(404);
  });

  it('refuses an identifier that is not a uuid', async () => {
    const response = await withdrawRequest(app, await tokenFor(juan.email), 'request-1');

    expect(response.status).toBe(422);
    expect(response.body.error.details?.[0]?.path).toBe('requestId');
  });
});

describe('the state of the replacement application', () => {
  it('lets the student withdraw a draft they have already submitted', async () => {
    // A submitted application is still nobody's judgement, so `cancelled` is reachable from it:
    // the same rule that lets a student cancel an ordinary application covers their own replacement.
    const opened = await openFor();
    expect(
      (
        await request(app)
          .post(`${API}/applications/${opened.newApplicationId}/submit`)
          .set('Authorization', `Bearer ${opened.token}`)
          .send()
      ).status,
    ).toBe(200);

    const response = await withdrawRequest(app, opened.token, opened.requestId);

    expect(response.status).toBe(200);
    expect(row(opened.newApplicationId)?.status).toBe('cancelled');
    expect(row(opened.oldApplicationId)?.status).toBe('approved');
  });

  it('lets the administrator reject a draft that is already approved', async () => {
    // Reaching an approved replacement is what the printing phase does with it; refusing one is
    // not on the map, so an office that changed its mind is told the application is decided.
    const opened = await openFor();
    await decideOnReplacementApplication(opened.token, opened.newApplicationId, 'approve');

    const response = await rejectRequest(app, await tokenFor(admin.email), opened.requestId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_RESOLVABLE');
    expect(ledger(opened.requestId)?.status).toBe('open');
  });

  it('refuses both once the replacement is back with the student for correction', async () => {
    // `needs_correction` leads only to `submitted`, so neither ending is available while a request
    // is open - which is why the office resolves the request before or after the review, not
    // during it.
    const opened = await openFor();
    await decideOnReplacementApplication(
      opened.token,
      opened.newApplicationId,
      'request_correction',
    );
    expect(row(opened.newApplicationId)?.status).toBe('needs_correction');

    const withdraw = await withdrawRequest(app, opened.token, opened.requestId);
    expect(withdraw.status).toBe(409);
    expect(withdraw.body.error.code).toBe('REPLACEMENT_NOT_RESOLVABLE');
    expect(withdraw.body.error.message).toContain('needs_correction');

    const reject = await rejectRequest(app, await tokenFor(admin.email), opened.requestId);
    expect(reject.status).toBe(409);
    expect(reject.body.error.code).toBe('REPLACEMENT_NOT_RESOLVABLE');

    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.oldApplicationId)?.status).toBe('replacement_requested');
  });

  it('refuses a withdrawal of a replacement the office already approved', async () => {
    const opened = await openFor();
    await decideOnReplacementApplication(opened.token, opened.newApplicationId, 'approve');

    const response = await withdrawRequest(app, opened.token, opened.requestId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_RESOLVABLE');
    expect(response.body.error.message).toContain('approved');
    // The refusal answers the replacement request; it does not undo the decision on the
    // application, and `A_old` stays suspended until somebody resolves the ledger.
    expect(row(opened.newApplicationId)?.status).toBe('approved');
    expect(row(opened.oldApplicationId)?.status).toBe('replacement_requested');
  });
});

describe('restoring the original exactly', () => {
  for (const status of RESTORE_TARGETS) {
    it(`puts a "${status}" application back where it was when the student withdraws`, async () => {
      // Only `approved` is reachable through the routes; the rest come from the fixture, because
      // the printing phase that writes them does not exist yet.
      const opened = await openedWithOldAt(status);
      const response = await withdrawRequest(app, opened.token, opened.requestId);

      expect(response.status).toBe(200);
      expect(row(opened.oldApplicationId)?.status).toBe(status);
      expect(response.body.restoredApplication.status).toBe(status);
    });

    it(`puts a "${status}" application back where it was when the office rejects`, async () => {
      const opened = await openedWithOldAt(status);
      const response = await rejectRequest(app, await tokenFor(admin.email), opened.requestId);

      expect(response.status).toBe(200);
      expect(row(opened.oldApplicationId)?.status).toBe(status);
      expect(ledger(opened.requestId)).toMatchObject({
        status: 'rejected',
        previousApplicationStatus: status,
      });
    });
  }
});

describe('asking twice', () => {
  it('answers the second withdrawal with the one that happened', async () => {
    const opened = await openFor();
    const first = await withdrawRequest(app, opened.token, opened.requestId);
    const written = fixture.applications.history.entries.length;

    const second = await withdrawRequest(app, opened.token, opened.requestId);

    expect(second.status).toBe(200);
    expect(second.body.request).toEqual(first.body.request);
    expect(fixture.replacements.decisionWrites).toHaveLength(1);
    expect(fixture.applications.history.entries).toHaveLength(written);
  });

  it('refuses the other answer to a request that already has one', async () => {
    const opened = await openFor();
    await withdrawRequest(app, opened.token, opened.requestId);

    const reject = await rejectRequest(app, await tokenFor(admin.email), opened.requestId);

    expect(reject.status).toBe(409);
    expect(reject.body.error.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(reject.body.error.message).toContain('withdrawn');
    expect(fixture.replacements.decisionWrites).toHaveLength(1);
    expect(row(opened.newApplicationId)?.status).toBe('cancelled');
  });

  it('refuses a withdrawal of a request the office already rejected', async () => {
    const opened = await openFor();
    await rejectRequest(app, await tokenFor(admin.email), opened.requestId);

    const withdraw = await withdrawRequest(app, opened.token, opened.requestId);

    expect(withdraw.status).toBe(409);
    expect(withdraw.body.error.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(withdraw.body.error.message).toContain('rejected');
  });

  it('treats a request the printing phase issued as resolved', async () => {
    // `issued` is neither decision, so neither route may write over it: the card exists, and the
    // ledger is the record of that.
    const opened = await openFor();
    fixture.replacements.setStatus(opened.requestId, 'issued');

    const withdraw = await withdrawRequest(app, opened.token, opened.requestId);
    const reject = await rejectRequest(app, await tokenFor(admin.email), opened.requestId);

    expect(withdraw.status).toBe(409);
    expect(withdraw.body.error.message).toContain('issued');
    expect(reject.status).toBe(409);
    expect(reject.body.error.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(row(opened.newApplicationId)?.status).toBe('draft');
    expect(fixture.replacements.decisionWrites).toHaveLength(0);
  });
});

describe('when the pre-read was a photograph', () => {
  it('takes the answer a concurrent withdrawal already wrote', async () => {
    // The transaction's path rather than the fast path: another withdrawal lands between the
    // unlocked read and the ledger lock, and this caller asked for the same ending.
    const opened = await openFor();

    const response = await interfering(
      () => withdrawRequest(app, opened.token, opened.requestId),
      () => withdrawRequest(app, opened.token, opened.requestId),
    );

    expect(response.status).toBe(200);
    expect(response.body.request.status).toBe('withdrawn');
    expect(row(opened.newApplicationId)?.status).toBe('cancelled');
    // Two transactions reached the ledger - that is the race - and one of them found it already
    // closed, so the cancellation is on the record once and the restoration happened once.
    expect(fixture.replacements.decisionWrites).toHaveLength(2);
    expect(fixture.applications.history.forApplication(opened.newApplicationId)).toHaveLength(1);
    expect(
      fixture.applications.history
        .forApplication(opened.oldApplicationId)
        .filter((entry) => entry.fromStatus === 'replacement_requested'),
    ).toHaveLength(1);
  });

  it('refuses to resolve a request a concurrent call already ended differently', async () => {
    const opened = await openFor();

    const reject = await interfering(
      () => withdrawRequest(app, opened.token, opened.requestId),
      async () => rejectRequest(app, await tokenFor(admin.email), opened.requestId),
    );

    expect(reject.status).toBe(409);
    expect(reject.body.error.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(ledger(opened.requestId)?.status).toBe('withdrawn');
    expect(row(opened.oldApplicationId)?.status).toBe('approved');
  });

  it('re-reads the replacement application rather than trusting the pre-read', async () => {
    // The office approves the replacement between the two reads. Withdrawing it afterwards would
    // end an application that has already been granted, so the graph is asked again.
    const opened = await openFor();

    const response = await interfering(
      () => decideOnReplacementApplication(opened.token, opened.newApplicationId, 'approve'),
      () => withdrawRequest(app, opened.token, opened.requestId),
    );

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_RESOLVABLE');
    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.oldApplicationId)?.status).toBe('replacement_requested');
  });

  it('refuses to restore an application that is no longer suspended', async () => {
    // No route can do this to a live request - it is the shape of a row that should not exist - so
    // the answer is a server error rather than a second restoration.
    const opened = await openFor();
    const written = fixture.applications.history.entries.length;

    const response = await interfering(
      () => fixture.applications.setStatus(opened.oldApplicationId, 'approved'),
      () => withdrawRequest(app, opened.token, opened.requestId),
    );

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.newApplicationId)?.status).toBe('draft');
    expect(fixture.applications.history.entries).toHaveLength(written);
  });

  it('refuses a captured status the suspended application cannot be restored to', async () => {
    const opened = await openFor();

    const response = await interfering(
      () =>
        fixture.replacements.editRequest(opened.requestId, {
          previousApplicationStatus: 'draft',
        }),
      () => withdrawRequest(app, opened.token, opened.requestId),
    );

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.oldApplicationId)?.status).toBe('replacement_requested');
  });

  it('refuses a ledger whose rows do not describe the same replacement', async () => {
    const opened = await openFor();
    const other = await openFor(maria.email, maria.studentId);

    const response = await interfering(
      () =>
        fixture.replacements.editRequest(opened.requestId, {
          resultingApplicationId: other.newApplicationId,
        }),
      () => withdrawRequest(app, opened.token, opened.requestId),
    );

    expect(response.status).toBe(500);
    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(row(opened.newApplicationId)?.status).toBe('draft');
    expect(ledger(other.requestId)?.status).toBe('open');
  });
});
