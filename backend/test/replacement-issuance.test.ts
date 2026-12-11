import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword } from '../src/modules/auth/password.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  verifyAccount,
  type TestApp,
} from './support/make-test-app.js';
import type { FakeCard } from './support/fake-replacements-repository.js';
import {
  accountStatus,
  approvedCardOf,
  issueRequest,
  openReplacement,
  rejectRequest,
  withdrawRequest,
} from './support/replacement-fixtures.js';

/**
 * Stage C's issuance: the office turning an approved replacement request into a card.
 *
 * The state is earned the way the workflow earns it - the original application goes through the
 * real draft, upload, submit and approve routes, the request through Stage A, and the replacement
 * application through submit and approve - so the only fact supplied by hand is the card itself,
 * which no implemented phase writes. That single gap is named in `approvedCardOf`. The eligibility
 * block at the end supplies two more, and says so where it does: an account back to `pending` and a
 * withdrawn roster row, neither of which any route can produce.
 *
 * What is under test is who may ask, what four rows move and one row appears as, and what each
 * refusal costs. The row-level guarantees - the constraints, the locks, the all-or-nothing
 * commit - are the integration suite's, because a fake process cannot interleave two
 * transactions. {@link FakeReplacementsRepository.interfereWithIssuance} stands in for the second
 * writer where a guard exists only because the service's pre-read can be stale.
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
const adminToken = () => tokenFor(admin.email);

type Issuable = {
  readonly requestId: string;
  readonly newApplicationId: string;
  readonly oldApplicationId: string;
  readonly idRecordId: string;
  readonly card: FakeCard;
  readonly token: string;
};

/** Put a replacement application through the pipeline as far as an approval. */
async function submitAndApprove(email: string, applicationId: string): Promise<void> {
  expect(
    (
      await request(app)
        .post(`${API}/applications/${applicationId}/submit`)
        .set('Authorization', `Bearer ${await tokenFor(email)}`)
        .send()
    ).status,
  ).toBe(200);

  expect(
    (
      await request(app)
        .post(`${API}/applications/${applicationId}/decision`)
        .set('Authorization', `Bearer ${await adminToken()}`)
        .send({ decision: 'approve' })
    ).status,
  ).toBe(200);
}

/** An open request whose replacement application nobody has judged yet. */
async function openedFor(email = juan.email, studentId = juan.studentId): Promise<Issuable> {
  const card = await approvedCardOf(fixture, app, email, studentId);
  const token = await tokenFor(email);
  const opened = await openReplacement(app, token, card.idRecordId);

  return {
    requestId: opened.requestId,
    newApplicationId: opened.newApplicationId,
    oldApplicationId: card.applicationId,
    idRecordId: card.idRecordId,
    card,
    token,
  };
}

/** An open request whose replacement application the office has already approved. */
async function issuableFor(email = juan.email, studentId = juan.studentId): Promise<Issuable> {
  const opened = await openedFor(email, studentId);
  await submitAndApprove(email, opened.newApplicationId);
  return opened;
}

function row(applicationId: string) {
  return fixture.applications.rows.find((application) => application.id === applicationId);
}

function ledger(requestId: string) {
  return fixture.replacements.requests.find((request) => request.id === requestId);
}

/** The card rows written for one application - zero before issuance, one after, never two. */
function cardsFor(applicationId: string): readonly FakeCard[] {
  return fixture.replacements.cards.filter((card) => card.applicationId === applicationId);
}

/**
 * The cards issuance creates, counted by their own `issue_type` rather than by the application
 * they point at - a scenario that moves an existing card's application must not be able to make
 * the "nothing was issued" assertion pass or fail by accident.
 */
function replacementCards(): readonly FakeCard[] {
  return fixture.replacements.cards.filter((card) => card.issueType === 'replacement');
}

function entriesFor(applicationId: string) {
  return fixture.applications.history.entries.filter(
    (entry) => entry.applicationId === applicationId,
  );
}

function lastEntryFor(applicationId: string) {
  const entries = entriesFor(applicationId);
  const last = entries[entries.length - 1];
  if (!last) throw new Error(`No history was written for ${applicationId}.`);
  return last;
}

/**
 * The hook runs inside the issuance, between the service's unlocked pre-read and the rows the
 * transaction reads under its locks, so a test can describe a second writer without a second
 * connection. The latch is what stops an act that itself calls a route from interfering twice.
 */
function once(action: () => void | Promise<unknown>) {
  let fired = false;
  return async () => {
    if (fired) return;
    fired = true;
    await action();
  };
}

async function interferingIssuance(
  opened: Issuable,
  action: () => void | Promise<unknown>,
): Promise<request.Response> {
  fixture.replacements.interfereWithIssuance = once(action);
  try {
    return await issueRequest(app, await adminToken(), opened.requestId);
  } finally {
    fixture.replacements.interfereWithIssuance = null;
  }
}

/** Nothing an issuance writes, in the state a refusal must leave it in. */
function expectNothingIssued(opened: Issuable) {
  expect(ledger(opened.requestId)?.status).toBe('open');
  expect(row(opened.newApplicationId)?.status).toBe('approved');
  expect(replacementCards()).toHaveLength(0);
  expect(entriesFor(opened.oldApplicationId).some((entry) => entry.toStatus === 'replaced')).toBe(
    false,
  );
}

describe('the administrator issuing a replacement card', () => {
  it('retires the old card, creates exactly one new one and ends the request', async () => {
    const opened = await issuableFor();

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    expect(response.status).toBe(200);
    expect(response.body.request).toMatchObject({
      id: opened.requestId,
      status: 'issued',
      studentId: juan.studentId,
      idRecordId: opened.idRecordId,
      resultingApplicationId: opened.newApplicationId,
      previousApplicationStatus: 'approved',
      reviewedBy: admin.id,
      reviewedByRole: 'admin',
      reviewNotes: null,
    });
    expect(typeof response.body.request.reviewedAt).toBe('string');

    expect(response.body.record).toMatchObject({
      studentId: juan.studentId,
      applicationId: opened.newApplicationId,
      issueType: 'replacement',
      replacedFromRecordId: opened.idRecordId,
      status: 'pending_print',
    });
    expect(response.body.replacedApplication).toMatchObject({
      id: opened.oldApplicationId,
      status: 'replaced',
    });

    // The four rows that moved and the one that appeared, read from the fixture rather than from
    // the response the service just built.
    expect(cardsFor(opened.newApplicationId)).toHaveLength(1);
    expect(opened.card.cardStatus).toBe('replaced');
    expect(row(opened.oldApplicationId)?.status).toBe('replaced');
    expect(ledger(opened.requestId)?.status).toBe('issued');
  });

  it('moves the replacement application it cut from and records the original as replaced', async () => {
    const opened = await issuableFor();
    await issueRequest(app, await adminToken(), opened.requestId);

    // A card exists, so its application is on the printing desk's list - the same rule a first-issue
    // card follows, and the reason a replacement chain never waits on a status no writer produces.
    // Issuance is still not a *judgement* about `A_new`: the review already made that, and nothing
    // here touches `reviewed_by` or `decision_reason`.
    expect(row(opened.newApplicationId)?.status).toBe('for_printing');
    expect(entriesFor(opened.newApplicationId).some((entry) => entry.toStatus === 'replaced')).toBe(
      false,
    );

    expect(lastEntryFor(opened.newApplicationId)).toMatchObject({
      fromStatus: 'approved',
      toStatus: 'for_printing',
      changedBy: admin.id,
      changedByRole: 'admin',
      reason: null,
    });

    expect(lastEntryFor(opened.oldApplicationId)).toMatchObject({
      fromStatus: 'replacement_requested',
      toStatus: 'replaced',
      changedBy: admin.id,
      changedByRole: 'admin',
      // A card being reissued is neither a refusal nor a correction, which is the only two
      // destinations the history's own rule asks an explanation for.
      reason: null,
    });
  });

  it('carries the printed number from the card it supersedes', async () => {
    const opened = await issuableFor();
    const before = opened.card.idNumber;

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    // 5A documents that a card is reissued with the same number and this phase has no generator,
    // so the new row repeats the old one rather than inventing a second identity.
    expect(response.body.record.idNumber).toBe(before);
    expect(cardsFor(opened.newApplicationId)[0]?.idNumber).toBe(before);
    expect(cardsFor(opened.newApplicationId)[0]?.idRecordId).not.toBe(opened.idRecordId);
  });

  it('answers a second request with the card that exists, not another one', async () => {
    const opened = await issuableFor();
    const first = await issueRequest(app, await adminToken(), opened.requestId);
    const second = await issueRequest(app, await adminToken(), opened.requestId);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.record.id).toBe(first.body.record.id);
    expect(second.body.request.status).toBe('issued');

    expect(cardsFor(opened.newApplicationId)).toHaveLength(1);
    expect(fixture.replacements.cards).toHaveLength(2);
    // The repeat never reached the transaction: the ledger was already closed when the service
    // read it, so the answer came from the rows that exist.
    expect(fixture.replacements.issuanceWrites).toHaveLength(1);
  });

  it('describes the request it issued only once', async () => {
    const opened = await issuableFor();
    await issueRequest(app, await adminToken(), opened.requestId);
    await issueRequest(app, await adminToken(), opened.requestId);

    expect(
      entriesFor(opened.oldApplicationId).filter((entry) => entry.toStatus === 'replaced'),
    ).toHaveLength(1);

    // The repeat is the moment a second `approved -> for_printing` would have been written had the
    // idempotent exit not returned first: the application is already past `approved`, so re-running
    // the eligibility question would refuse, and re-answering it from the rows would move a status
    // that has moved and record a transition nobody made.
    expect(
      entriesFor(opened.newApplicationId).filter((entry) => entry.toStatus === 'for_printing'),
    ).toHaveLength(1);
    expect(row(opened.newApplicationId)?.status).toBe('for_printing');
  });

  it('refuses a request id that is not in the ledger', async () => {
    const response = await issueRequest(app, await adminToken(), juan.studentId);

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });
});

describe('who may issue', () => {
  it('refuses the student whose own card it is', async () => {
    const opened = await issuableFor();

    const response = await issueRequest(app, opened.token, opened.requestId);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN');
    expectNothingIssued(opened);
  });

  it('refuses somebody else’s student', async () => {
    const opened = await issuableFor();
    const otherToken = await tokenFor(maria.email);

    const response = await issueRequest(app, otherToken, opened.requestId);

    expect(response.status).toBe(403);
    expectNothingIssued(opened);
  });

  it('refuses an unauthenticated request', async () => {
    const opened = await issuableFor();

    const response = await request(app)
      .post(`${API}/replacement-requests/${opened.requestId}/issue`)
      .send();

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
    expectNothingIssued(opened);
  });
});

describe('issuing a request that is not open', () => {
  it('refuses after the student withdraws', async () => {
    // A withdrawal is only legal while the replacement application has not been judged, so this
    // request never becomes issuable - the ledger closes first.
    const opened = await openedFor();
    expect((await withdrawRequest(app, opened.token, opened.requestId)).status).toBe(200);

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(ledger(opened.requestId)?.status).toBe('withdrawn');
    expect(replacementCards()).toHaveLength(0);
    // The withdrawal restored the original; an issuance on top of it would have closed it again.
    expect(row(opened.oldApplicationId)?.status).toBe('approved');
    expect(row(opened.newApplicationId)?.status).toBe('cancelled');
  });

  it('refuses after the office rejects the request', async () => {
    const opened = await openedFor();
    expect((await rejectRequest(app, await adminToken(), opened.requestId)).status).toBe(200);

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(ledger(opened.requestId)?.status).toBe('rejected');
    expect(replacementCards()).toHaveLength(0);
    expect(opened.card.cardStatus).toBe('released');
  });

  it('refuses a ledger that closed between the read and the lock', async () => {
    const opened = await issuableFor();

    // No route can produce this particular interleaving: an approved `A_new` has no edge to
    // `cancelled` or `rejected`, so a refusal has nowhere to land once the request is issuable. The
    // closed status is therefore supplied by the hook, which stands in for a writer outside this
    // system. The reachable version of the same branch - a second issuance - is the next test, and
    // needs no help.
    const response = await interferingIssuance(opened, () =>
      fixture.replacements.setStatus(opened.requestId, 'withdrawn'),
    );

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(ledger(opened.requestId)?.status).toBe('withdrawn');
    expect(replacementCards()).toHaveLength(0);
    expect(opened.card.cardStatus).toBe('released');
  });

  it('answers the card another issuance created when it loses that race', async () => {
    const opened = await issuableFor();

    const response = await interferingIssuance(opened, async () =>
      issueRequest(app, await adminToken(), opened.requestId),
    );

    // Not a conflict: the second caller asked for the same outcome and got it, described from the
    // row that exists.
    expect(response.status).toBe(200);
    expect(response.body.request.status).toBe('issued');
    expect(cardsFor(opened.newApplicationId)).toHaveLength(1);
    expect(fixture.replacements.cards).toHaveLength(2);
  });
});

describe('issuing against an application that is not approved', () => {
  it('refuses a replacement application the student has not submitted', async () => {
    const opened = await openedFor();

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_ISSUABLE');
    expect(response.body.error.message).toContain('draft');
    expect(ledger(opened.requestId)?.status).toBe('open');
    expect(cardsFor(opened.newApplicationId)).toHaveLength(0);
  });

  it('refuses a replacement application still under review', async () => {
    const opened = await openedFor();
    expect(
      (
        await request(app)
          .post(`${API}/applications/${opened.newApplicationId}/submit`)
          .set('Authorization', `Bearer ${opened.token}`)
          .send()
      ).status,
    ).toBe(200);

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_ISSUABLE');
    expect(response.body.error.message).toContain('submitted');
    expect(row(opened.newApplicationId)?.status).toBe('submitted');
    expect(cardsFor(opened.newApplicationId)).toHaveLength(0);
  });
});

describe('issuing against a card that is not in the student’s hands', () => {
  // The five statuses are the ones `id_records_status_valid` allows. A card cannot be
  // `for_printing` or `approved` - those belong to the application - and a fake that let this file
  // write one would be describing a row PostgreSQL refuses to hold.
  it('refuses a card the printing phase has not finished with', async () => {
    const opened = await issuableFor();

    const response = await interferingIssuance(opened, () =>
      fixture.replacements.editCard(opened.idRecordId, { cardStatus: 'pending_print' }),
    );

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_ISSUABLE');
    expect(response.body.error.message).toContain('pending_print');
    expectNothingIssued(opened);
  });

  it('refuses a card that was taken out of circulation', async () => {
    const opened = await issuableFor();

    const response = await interferingIssuance(opened, () =>
      fixture.replacements.editCard(opened.idRecordId, { cardStatus: 'deactivated' }),
    );

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('REPLACEMENT_NOT_ISSUABLE');
    expect(response.body.error.message).toContain('deactivated');
    expectNothingIssued(opened);
  });

  it('refuses a card that has already been replaced', async () => {
    const opened = await issuableFor();

    const response = await interferingIssuance(opened, () =>
      fixture.replacements.editCard(opened.idRecordId, { cardStatus: 'replaced' }),
    );

    expect(response.status).toBe(409);
    expectNothingIssued(opened);
  });
});

/**
 * The rows the ledger names can contradict each other, and nothing in the schema stops them:
 * `id_records.student_id` carries no foreign key by 5A's decision, and no constraint compares a
 * card's application with the request's. A row that disagrees cannot be fixed by the student
 * asking again, so each of these is the server error the repository's guards describe.
 */
const disagreements: readonly {
  readonly name: string;
  readonly act: (opened: Issuable) => void;
}[] = [
  {
    name: 'a ledger that names a different student',
    act: (opened) =>
      fixture.replacements.editRequest(opened.requestId, { studentId: maria.studentId }),
  },
  {
    name: 'a ledger whose replacement application is another application',
    act: (opened) =>
      fixture.replacements.editRequest(opened.requestId, {
        resultingApplicationId: opened.oldApplicationId,
      }),
  },
  {
    name: 'a ledger that names a different card',
    act: (opened) =>
      fixture.replacements.editRequest(opened.requestId, {
        // A uuid no `id_records` row could have: the guard compares the locked ledger with the
        // id the pre-read named, so the row it points at never needs to exist.
        idRecordId: '00000000-0000-4000-8000-000000000000',
      }),
  },
  {
    name: 'a card belonging to a different application',
    act: (opened) =>
      fixture.replacements.editCard(opened.idRecordId, {
        applicationId: opened.newApplicationId,
      }),
  },
  {
    name: 'a card belonging to a different student',
    act: (opened) =>
      fixture.replacements.editCard(opened.idRecordId, { cardStudentId: maria.studentId }),
  },
  {
    name: 'a replacement application belonging to a different student',
    act: (opened) =>
      fixture.applications.edit(opened.newApplicationId, { studentId: maria.studentId }),
  },
  {
    name: 'a replacement application that is not a replacement',
    act: (opened) => fixture.applications.edit(opened.newApplicationId, { type: 'new' }),
  },
  {
    name: 'an original application that is not suspended',
    act: (opened) => fixture.applications.setStatus(opened.oldApplicationId, 'approved'),
  },
];

describe('issuing against rows that disagree', () => {
  for (const scenario of disagreements) {
    it(`refuses ${scenario.name} without writing anything`, async () => {
      const opened = await issuableFor();

      const response = await interferingIssuance(opened, () => scenario.act(opened));

      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');
      expectNothingIssued(opened);
    });
  }

  it('creates no card for a student who did not ask', async () => {
    // The single outcome all of the guards above exist for: `id_records.student_id` carries no
    // foreign key, so a card naming somebody else is the row the schema cannot refuse and this
    // transaction must.
    const opened = await issuableFor();

    await interferingIssuance(opened, () =>
      fixture.replacements.editCard(opened.idRecordId, { cardStudentId: maria.studentId }),
    );

    expect(replacementCards()).toHaveLength(0);
    expect(ledger(opened.requestId)?.studentId).toBe(juan.studentId);
  });
});

/**
 * The first issue's student-side policy, asked of the office at the moment it cuts the card.
 *
 * Stage A's block of the same shape proves a student cannot *ask* while their record is not in good
 * standing. This one proves the ask is not a verdict: a request that opened legally, whose
 * replacement application has since been approved, still produces no `id_records` row while the
 * roster row is withdrawn or the account has stopped being one the office trusts. Same code, same
 * sentence, same desk to go back to - the student record, not the review queue.
 *
 * The status is read under the `student_accounts` lock, so the answers below are the transaction's
 * and not the pre-read's: the request that was refused is granted the moment the account is
 * verified again, and the card that already exists is restated whatever the account says now.
 */
describe('the student the card is issued to', () => {
  /**
   * Move a verified account back to `pending`, which no route can do.
   *
   * `accountStatusUpdateSchema` offers three statuses and `pending` is not among them - a decided
   * account does not go back and erase its own verdict - while PostgreSQL still stores the row,
   * because `student_accounts_verification_coherent` constrains only `verified`. Stage A's block
   * spells out the same reasoning: the status column is supplied here, and the application, the
   * verdict, the card and the request are all earned.
   */
  function accountBackToPending(): void {
    fixture.auth.unverifyAccount(juan.studentId);
    expect(fixture.auth.accountStatusFor(juan.studentId)).toBe('pending');
  }

  /**
   * Ask the office for the card, and require both the refusal and the unchanged world.
   *
   * `expectNothingIssued` is the shape every refusal in this file must leave, so it is the first
   * thing asked here; what follows is the rest of the transaction's four writes - the superseded
   * card's own status, the suspension the issuance would have ended, the documents and the history -
   * each snapshotted rather than written as a literal because the fixtures differ in how many rows
   * they earned on the way here.
   */
  async function refuseIssuance(opened: Issuable, about: string): Promise<void> {
    const before = {
      cards: fixture.replacements.cards.length,
      documents: fixture.documents.rows.length,
      history: fixture.applications.history.entries.length,
    };

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain(about);

    expectNothingIssued(opened);
    expect(row(opened.oldApplicationId)?.status).toBe('replacement_requested');
    expect(opened.card.cardStatus).toBe('released');
    expect(fixture.replacements.cards).toHaveLength(before.cards);
    expect(fixture.documents.rows).toHaveLength(before.documents);
    expect(fixture.applications.history.entries).toHaveLength(before.history);
  }

  it('refuses a student whose account is not verified', async () => {
    const opened = await issuableFor();
    accountBackToPending();

    await refuseIssuance(opened, 'pending');
  });

  it('refuses a rejected account and a disabled one by the same code, in words that name which', async () => {
    const opened = await issuableFor();

    await accountStatus(app, juan.email, 'rejected');
    await refuseIssuance(opened, 'rejected');

    // Re-verified, then withdrawn: the same code about a different status, and the sentence is what
    // tells the office which desk to go back to.
    await verifyAccount(app, juan.studentId);

    // `disabled` locks the login, and an issuance is the office's call, so nothing about the
    // student's session matters here - the guard reads the account row and not the token.
    await accountStatus(app, juan.email, 'disabled');
    await refuseIssuance(opened, 'disabled');
  });

  it('refuses a student who has no account at all', async () => {
    const opened = await issuableFor();

    // The route that would have produced this 403 for a student - `resolveStudentScope` turning a
    // token into a roster row through the same account - stands aside for an administrator, so the
    // missing row reaches the guard. Stage A's block names the split.
    const index = fixture.auth.accounts.findIndex(
      (account) => account.studentId === juan.studentId,
    );
    expect(index).not.toBe(-1);
    fixture.auth.accounts.splice(index, 1);

    await refuseIssuance(opened, 'has no account');
  });

  it('refuses a student whose roster row has been withdrawn', async () => {
    const opened = await issuableFor();
    // No implemented route writes `students.deleted_at`; the hook stands in for it, and the locked
    // read is deliberately unfiltered - the gate has to see the stamp to refuse on it.
    fixture.auth.deleteStudent(juan.studentId);

    await refuseIssuance(opened, 'withdrawn');
  });

  it('refuses an account that stopped being verified after the request was opened', async () => {
    // The whole point of the second gate. Every earlier step of this fixture happened while the
    // account was verified - Stage A read it, submit required it, the approval never looked at it -
    // and the office pulling access in between is a sequence of routes, not an interleaving.
    const opened = await issuableFor();
    await accountStatus(app, juan.email, 'disabled');

    await refuseIssuance(opened, 'disabled');

    // And the other half of the same rule: the request survives its refusal to be issued. Nothing
    // here cancels, rewrites or re-judges it, so the office that verifies the student again can
    // finish the job without asking the student to start over.
    await verifyAccount(app, juan.studentId);

    const response = await issueRequest(app, await adminToken(), opened.requestId);

    expect(response.status).toBe(200);
    expect(response.body.request.status).toBe('issued');
    expect(cardsFor(opened.newApplicationId)).toHaveLength(1);
  });

  it('refuses on what the transaction read, not on what the pre-read saw', async () => {
    const opened = await issuableFor();

    // The window the guard exists for: the request was still `open` when the service named it, and
    // the account was still verified then too. `interfereWithIssuance` revokes it between that read
    // and the locked one, which is the unit shape of a second writer committing an account decision
    // while this transaction is on its way.
    const response = await interferingIssuance(opened, () =>
      accountStatus(app, juan.email, 'rejected'),
    );

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expectNothingIssued(opened);
  });

  it('restates the card an earlier issuance created after the account loses verification', async () => {
    const opened = await issuableFor();
    const first = await issueRequest(app, await adminToken(), opened.requestId);
    expect(first.status).toBe(200);

    accountBackToPending();

    const second = await issueRequest(app, await adminToken(), opened.requestId);

    // Not a conflict, and not a repair: the eligibility question is only asked of a request that is
    // still open, so an issued card is never re-litigated, never revoked and never duplicated.
    expect(second.status).toBe(200);
    expect(second.body.record.id).toBe(first.body.record.id);
    expect(second.body.record.status).toBe('pending_print');
    expect(second.body.replacedApplication.status).toBe('replaced');

    expect(replacementCards()).toHaveLength(1);
    expect(opened.card.cardStatus).toBe('replaced');
    expect(row(opened.oldApplicationId)?.status).toBe('replaced');
    // The repeat never reached the transaction: the ledger was already closed when the service read
    // it, which is what makes the idempotency immune to the status column.
    expect(fixture.replacements.issuanceWrites).toHaveLength(1);
  });

  it('refuses the student before it reports the card that was taken out of circulation', async () => {
    // Both refusals are true of this request and they send the office to different desks: a card
    // that left circulation is the front counter's, an unverified student is the record's. The
    // transaction asks about the student first, so the route has to answer with that sentence.
    const opened = await issuableFor();
    accountBackToPending();

    const response = await interferingIssuance(opened, () =>
      fixture.replacements.editCard(opened.idRecordId, { cardStatus: 'deactivated' }),
    );

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).not.toContain('deactivated');
    expectNothingIssued(opened);
  });
});
