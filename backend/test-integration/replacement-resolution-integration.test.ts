import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { APPLICATION_STATUS_TRANSITIONS, type ApplicationStatus } from '@rh-sti/shared';

import { createReplacementsRepository } from '../src/modules/replacements/repository.js';
import { testKnex } from './support/db.js';
import { API, makeLiveApp, registerStudent } from './support/live-app.js';
import {
  createEligibleReplacementFixture,
  openReplacementRequest,
  rejectReplacementRequest,
  setStatusDirectly,
  submitApplication,
  withdrawReplacementRequest,
  type EligibleReplacementFixture,
  type ResolutionResponse,
} from './support/replacement-fixture.js';

/**
 * Phase 5B Group 2 against PostgreSQL: an administrator refusing a replacement request, and a
 * student withdrawing one.
 *
 * `backend/test/replacement-resolution.test.ts` runs the same workflow on the in-memory fakes,
 * which is where the guard ordering and the refusal vocabulary are proved. What a fake cannot
 * answer is whether the database agrees that the rows it leaves behind are legal, and four things
 * are only visible here:
 *
 * - `draft -> cancelled` and `draft -> rejected` are the two moves the schema refused until
 *   `20261108000002_never_submitted_statuses.ts`. This workflow is those two edges' only production
 *   writer, so the collision Group 1 measured is exercised end to end here and the `submitted_at`
 *   that was *not* invented is asserted.
 * - `id_applications_require_documents` is a trigger, it sits under the restore write, and it is
 *   the lever the atomicity case uses to break a transaction halfway through.
 * - the ledger's CHECKs decide what a resolved row may look like at all. A withdrawal whose
 *   `reviewed_by_role` were anything but `student` would never have reached the response.
 * - the rollback is real. A fake rolls back because its object was never mutated; this proves the
 *   second statement's failure un-does the first one's success.
 *
 * Every state is earned through a route - registration, the uploads, the submit, the approval,
 * Stage A, the resolution - except the card and the four printing statuses, which no route writes
 * yet. Those two admissions live in `support/replacement-fixture.ts`.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

const REJECTION_REASON = 'The office found the card in the drawer.';

/** The five statuses the ledger's CHECK allows a suspended application to come back to. */
const RESTORE_TARGETS = [
  'approved',
  'for_printing',
  'rfid_assigned',
  'ready_for_release',
  'released',
] as const satisfies readonly ApplicationStatus[];

type Row = Record<string, unknown>;

async function applicationRow(id: string): Promise<Row> {
  const row = await testKnex('id_applications').where({ id }).first();
  if (!row) throw new Error(`No application ${id}.`);
  return row as Row;
}

async function ledgerRow(requestId: string): Promise<Row> {
  const row = await testKnex('replacement_requests').where({ id: requestId }).first();
  if (!row) throw new Error(`No replacement request ${requestId}.`);
  return row as Row;
}

/** Oldest first, which is the order `appendStatusHistory` guarantees by spacing a millisecond. */
async function historyOf(applicationId: string): Promise<Row[]> {
  return (await testKnex('application_status_history')
    .where({ application_id: applicationId })
    .orderBy('occurred_at', 'asc')) as Row[];
}

function transitions(rows: readonly Row[]): string[] {
  return rows.map((row) => `${String(row.from_status)} -> ${String(row.to_status)}`);
}

/**
 * The history a real review leaves on an application that ends up approved.
 *
 * The queue moves an application through `under_review` on the way to `approved`, so an approval
 * is two rows and not one. Spelled out here rather than assumed, because every restoration case
 * below asserts the whole timeline.
 */
const APPROVAL_TIMELINE = [
  'draft -> submitted',
  'submitted -> under_review',
  'under_review -> approved',
] as const;

/**
 * The three more the office itself writes before a replacement can be asked for.
 *
 * A card is cut, declared ready and handed over, and each of those requests records its own step on
 * the application behind it. They are spelled out here because every case below asserts a whole
 * timeline, and because the fixture reaches `released` through those routes rather than by naming
 * the status in SQL - which is what this group changed about this file.
 */
const RELEASE_TIMELINE = [
  'approved -> for_printing',
  'for_printing -> ready_for_release',
  'ready_for_release -> released',
] as const;

/** The life of an original whose card has reached the student. */
const CARD_LIFECYCLE = [...APPROVAL_TIMELINE, ...RELEASE_TIMELINE] as const;

/** An open request on a student whose original has been handed its card - what Stage A is handed. */
async function opened(): Promise<EligibleReplacementFixture> {
  const fixture = await createEligibleReplacementFixture(app);
  if (fixture.response.status !== 200) {
    throw new Error(`Stage A did not open: ${JSON.stringify(fixture.response)}`);
  }
  return fixture;
}

/**
 * An open request whose original stood at `target` when Stage A read it.
 *
 * The status is the one supplied fact and it is supplied to the application, never to the ledger:
 * `previous_application_status` is written by Stage A reading that row, which is what makes the
 * restoration below a test of the ledger rather than of this file's SQL.
 */
async function openedWithOldAt(target: ApplicationStatus): Promise<EligibleReplacementFixture> {
  const base = await createEligibleReplacementFixture(app, { viaStageA: false });
  await setStatusDirectly(base.oldApplicationId, target);

  const response = await openReplacementRequest(app, base.student.token, {
    idRecordId: base.recordId,
    reasonType: 'lost',
  });
  if (response.status !== 200) {
    throw new Error(`Stage A refused a "${target}" original: ${JSON.stringify(response)}`);
  }

  const [row] = await testKnex('replacement_requests')
    .where({ id_record_id: base.recordId })
    .select('id', 'resulting_application_id');

  return {
    ...base,
    requestId: String(row?.id ?? ''),
    newApplicationId: String(row?.resulting_application_id ?? ''),
    response,
  };
}

function succeeded(response: ResolutionResponse): void {
  if (response.status !== 200) {
    throw new Error(`Expected 200, got ${response.status}: ${JSON.stringify(response.body)}`);
  }
}

/** Posts with no `Authorization` header at all, which the fixture helpers cannot express. */
async function anonymous(path: string): Promise<number> {
  const response = await request(app).post(path).send();
  return response.status;
}

describe('the student withdrawing', () => {
  it('ends the replacement, resolves the ledger and restores the original - in one commit', async () => {
    const fixture = await opened();

    const response = await withdrawReplacementRequest(
      app,
      fixture.student.token,
      fixture.requestId,
    );
    succeeded(response);

    // The three objects the service says it changed are the three rows the database holds.
    expect(response.body.request?.status).toBe('withdrawn');
    expect(response.body.application?.status).toBe('cancelled');
    expect(response.body.restoredApplication?.status).toBe('released');

    const ledger = await ledgerRow(fixture.requestId);
    expect(ledger).toMatchObject({
      status: 'withdrawn',
      reviewed_by: fixture.student.userId,
      reviewed_by_role: 'student',
      // A withdrawal explains itself by happening. The note belongs to a judgement, and this is
      // not one.
      review_notes: null,
    });
    expect(ledger.reviewed_at).toBeInstanceOf(Date);

    const newApplication = await applicationRow(fixture.newApplicationId);
    expect(newApplication).toMatchObject({ status: 'cancelled', type: 'replacement' });
    expect(newApplication.submitted_at).toBeNull();

    const oldApplication = await applicationRow(fixture.oldApplicationId);
    expect(oldApplication).toMatchObject({ status: 'released' });
    expect(oldApplication.submitted_at).not.toBeNull();

    // Two rows, the decision first and the restoration second, each naming the student and the role
    // the ledger's CHECK allows. Above them the suspension Stage A recorded still stands: nothing
    // about ending a request rewrites what happened before it.
    const newHistory = await historyOf(fixture.newApplicationId);
    expect(transitions(newHistory)).toEqual(['draft -> cancelled']);
    expect(newHistory[0]).toMatchObject({
      changed_by: fixture.student.userId,
      changed_by_role: 'student',
      reason: null,
    });

    const oldHistory = await historyOf(fixture.oldApplicationId);
    expect(transitions(oldHistory)).toEqual([
      ...CARD_LIFECYCLE,
      'released -> replacement_requested',
      'replacement_requested -> released',
    ]);
    expect(oldHistory.at(-1)).toMatchObject({
      changed_by: fixture.student.userId,
      changed_by_role: 'student',
      reason: null,
    });
  });

  it('withdraws a replacement the student had already submitted, keeping its timestamp', async () => {
    // `submitted -> cancelled` was always legal. It is here because the widening had to leave it
    // legal: an application that really was submitted keeps its stamp rather than losing it to the
    // clause that lets a never-submitted one exist without one.
    const fixture = await opened();
    await submitApplication(app, fixture.student.token, fixture.newApplicationId);

    succeeded(await withdrawReplacementRequest(app, fixture.student.token, fixture.requestId));

    const newApplication = await applicationRow(fixture.newApplicationId);
    expect(newApplication).toMatchObject({ status: 'cancelled' });
    expect(newApplication.submitted_at).not.toBeNull();
    expect(await ledgerRow(fixture.requestId)).toMatchObject({ status: 'withdrawn' });
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual([
      'draft -> submitted',
      'submitted -> cancelled',
    ]);
  });
});

describe('the administrator rejecting', () => {
  it('refuses the request and records the judgement on the ledger and on the application', async () => {
    const fixture = await opened();

    const response = await rejectReplacementRequest(
      app,
      fixture.admin.token,
      fixture.requestId,
      REJECTION_REASON,
    );
    succeeded(response);

    expect(response.body.request?.status).toBe('rejected');
    expect(response.body.application?.status).toBe('rejected');
    expect(response.body.restoredApplication?.status).toBe('released');

    expect(await ledgerRow(fixture.requestId)).toMatchObject({
      status: 'rejected',
      reviewed_by: fixture.admin.id,
      reviewed_by_role: 'admin',
      review_notes: REJECTION_REASON,
    });

    // A refusal is a decision about the application as well as about the request, so `A_new`
    // carries the reviewer and the reason exactly as a Phase 3 rejection does.
    const newApplication = await applicationRow(fixture.newApplicationId);
    expect(newApplication).toMatchObject({
      status: 'rejected',
      reviewed_by: fixture.admin.id,
      decision_reason: REJECTION_REASON,
    });
    // The case `20261108000002_never_submitted_statuses.ts` was written for, and the proof that
    // nothing was invented to reach it: the office decided before the student re-submitted, and the
    // row is legal with `submitted_at` still NULL.
    expect(newApplication.submitted_at).toBeNull();

    const newHistory = await historyOf(fixture.newApplicationId);
    expect(transitions(newHistory)).toEqual(['draft -> rejected']);
    expect(newHistory[0]).toMatchObject({
      changed_by: fixture.admin.id,
      changed_by_role: 'admin',
      reason: REJECTION_REASON,
    });

    // The restoration is not a negative verdict, so the history CHECK that demands an explanation
    // for one does not ask for it here - and `A_old` never learns why the replacement died.
    const oldHistory = await historyOf(fixture.oldApplicationId);
    expect(String(oldHistory.at(-1)?.to_status)).toBe('released');
    expect(oldHistory.at(-1)).toMatchObject({ changed_by_role: 'admin', reason: null });
  });

  it('refuses a replacement the student had submitted, from the status the queue left it in', async () => {
    const fixture = await opened();
    await submitApplication(app, fixture.student.token, fixture.newApplicationId);

    succeeded(
      await rejectReplacementRequest(
        app,
        fixture.admin.token,
        fixture.requestId,
        'Still incorrect.',
      ),
    );

    const newApplication = await applicationRow(fixture.newApplicationId);
    expect(newApplication).toMatchObject({
      status: 'rejected',
      decision_reason: 'Still incorrect.',
    });
    expect(newApplication.submitted_at).not.toBeNull();
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual([
      'draft -> submitted',
      'submitted -> rejected',
    ]);
  });

  it('writes nothing when the replacement has already been approved', async () => {
    // An application the office has said yes to is not one the same office can then refuse from
    // this screen: the shared graph has no `approved -> rejected` edge, and the refusal is what
    // proves the guard is the graph rather than a copy of a list. Both the submit and the approval
    // are the real routes.
    const fixture = await opened();
    await submitApplication(app, fixture.student.token, fixture.newApplicationId);
    const decided = await request(app)
      .post(`${API}/applications/${fixture.newApplicationId}/decision`)
      .set('Authorization', `Bearer ${fixture.admin.token}`)
      .send({ decision: 'approve' });
    if (decided.status !== 200) {
      throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
    }

    const response = await rejectReplacementRequest(
      app,
      fixture.admin.token,
      fixture.requestId,
      REJECTION_REASON,
    );

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('REPLACEMENT_NOT_RESOLVABLE');
    expect(await ledgerRow(fixture.requestId)).toMatchObject({
      status: 'open',
      reviewed_by: null,
      reviewed_at: null,
    });
    expect(await applicationRow(fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
    // The review that made `A_new` approvable is the only history it has; no refusal row followed.
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual([...APPROVAL_TIMELINE]);
  });
});

describe('restoring the original exactly', () => {
  it('knows the five targets the ledger is willing to name', () => {
    // The CHECK list and the graph are two files that have to agree; this is the assertion that
    // makes them disagree loudly if either one is widened alone.
    expect([...RESTORE_TARGETS]).toEqual(
      APPLICATION_STATUS_TRANSITIONS.replacement_requested.filter(
        (status) => status !== 'replaced' && status !== 'rejected',
      ),
    );
  });

  for (const target of RESTORE_TARGETS) {
    for (const decision of ['withdraw', 'reject'] as const) {
      it(`brings a "${target}" original back as "${target}", on a ${decision}`, async () => {
        const fixture = await openedWithOldAt(target);
        expect(await ledgerRow(fixture.requestId)).toMatchObject({
          previous_application_status: target,
        });

        const response =
          decision === 'withdraw'
            ? await withdrawReplacementRequest(app, fixture.student.token, fixture.requestId)
            : await rejectReplacementRequest(
                app,
                fixture.admin.token,
                fixture.requestId,
                REJECTION_REASON,
              );
        succeeded(response);

        const restored = await applicationRow(fixture.oldApplicationId);
        expect(restored).toMatchObject({ status: target });
        // Exact means the restoration is a status and nothing else. The snapshot the card was
        // printed from, and the submission time behind it, are the ones the student filed.
        expect(restored.submitted_at).not.toBeNull();
        expect(response.body.restoredApplication?.status).toBe(target);

        expect(transitions(await historyOf(fixture.oldApplicationId))).toEqual([
          ...CARD_LIFECYCLE,
          // Stage A writes the suspension from the row it holds, so the `from_status` here is
          // `target` and not `released` - the honest trace of a state the routes did not put the
          // application in. What is asserted is that the ledger and the application agree about it.
          `${target} -> replacement_requested`,
          `replacement_requested -> ${target}`,
        ]);
      });
    }
  }
});

describe('who may resolve a request', () => {
  it('refuses an administrator who tries to withdraw, and a student who tries to reject', async () => {
    const fixture = await opened();

    const asAdmin = await withdrawReplacementRequest(app, fixture.admin.token, fixture.requestId);
    const asStudent = await rejectReplacementRequest(
      app,
      fixture.student.token,
      fixture.requestId,
      REJECTION_REASON,
    );

    expect(asAdmin.status).toBe(403);
    expect(asStudent.status).toBe(403);

    // Neither verb got as far as a decision, so the ledger still reads open with no reviewer - the
    // state the resolution CHECK forbids a closed row from holding.
    expect(await ledgerRow(fixture.requestId)).toMatchObject({
      status: 'open',
      reviewed_by: null,
      reviewed_by_role: null,
      reviewed_at: null,
    });
    expect(await applicationRow(fixture.newApplicationId)).toMatchObject({ status: 'draft' });
    expect(await applicationRow(fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
  });

  it('refuses a student who reached for another student’s request', async () => {
    const fixture = await opened();
    const intruder = await registerStudent(app);

    const response = await withdrawReplacementRequest(app, intruder.token, fixture.requestId);

    expect(response.status).toBe(403);
    expect(response.body.error?.message).toContain('belongs to another student');
    expect(await ledgerRow(fixture.requestId)).toMatchObject({ status: 'open' });
    expect(await applicationRow(fixture.newApplicationId)).toMatchObject({ status: 'draft' });
  });

  it('refuses an anonymous caller on both routes', async () => {
    const fixture = await opened();

    expect(await anonymous(`${API}/replacement-requests/${fixture.requestId}/withdraw`)).toBe(401);
    expect(await anonymous(`${API}/replacement-requests/${fixture.requestId}/reject`)).toBe(401);

    expect(await ledgerRow(fixture.requestId)).toMatchObject({ status: 'open' });
  });

  it('answers 404 for a request that is not there and 422 for an id that cannot be one', async () => {
    const fixture = await opened();

    const absent = await withdrawReplacementRequest(
      app,
      fixture.student.token,
      '00000000-0000-4000-8000-000000000000',
    );
    expect(absent.status).toBe(404);

    const malformed = await withdrawReplacementRequest(app, fixture.student.token, 'not-a-uuid');
    expect(malformed.status).toBe(422);

    const noReason = await request(app)
      .post(`${API}/replacement-requests/${fixture.requestId}/reject`)
      .set('Authorization', `Bearer ${fixture.admin.token}`)
      .send({});
    expect(noReason.status).toBe(422);

    expect(await ledgerRow(fixture.requestId)).toMatchObject({ status: 'open' });
  });
});

describe('asking twice', () => {
  it('answers a repeated withdrawal with the request that exists, and restores once', async () => {
    const fixture = await opened();

    const first = await withdrawReplacementRequest(app, fixture.student.token, fixture.requestId);
    const second = await withdrawReplacementRequest(app, fixture.student.token, fixture.requestId);

    succeeded(first);
    succeeded(second);

    expect(await ledgerRow(fixture.requestId)).toMatchObject({ status: 'withdrawn' });
    expect(second.body.request?.reviewedAt).toStrictEqual(first.body.request?.reviewedAt);

    // The second call committed nothing, so the ledger still holds one cancellation and one
    // restoration - not two of each, which is what an unguarded writer would leave behind.
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual(['draft -> cancelled']);
    expect(
      (await historyOf(fixture.oldApplicationId)).filter(
        (row) => row.from_status === 'replacement_requested',
      ),
    ).toHaveLength(1);
    expect(await applicationRow(fixture.newApplicationId)).toMatchObject({ status: 'cancelled' });
  });

  it('refuses to resolve the other way, and keeps the first answer', async () => {
    const fixture = await opened();

    succeeded(await withdrawReplacementRequest(app, fixture.student.token, fixture.requestId));
    const reversal = await rejectReplacementRequest(
      app,
      fixture.admin.token,
      fixture.requestId,
      'On reflection, no.',
    );

    expect(reversal.status).toBe(409);
    expect(reversal.body.error?.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(await ledgerRow(fixture.requestId)).toMatchObject({
      status: 'withdrawn',
      reviewed_by_role: 'student',
      review_notes: null,
    });
    // The refusal that arrived late wrote its reason nowhere - not on the ledger, and not on the
    // application it was trying to end.
    expect(await applicationRow(fixture.newApplicationId)).toMatchObject({
      status: 'cancelled',
      decision_reason: null,
    });
  });

  it('refuses both verbs on a request an issuing job already resolved', async () => {
    const fixture = await opened();

    // `issued` is the ledger's fourth outcome and no route writes it yet, so the status is supplied
    // rather than earned - which is why the claim below is about the refusal, not about how a card
    // gets issued. `reviewed_by_role = system` is what the reviewer CHECK allows a machine, and
    // `reviewed_by` stays NULL because a job has no user row.
    const updated = await testKnex('replacement_requests')
      .update({
        status: 'issued',
        reviewed_by_role: 'system',
        reviewed_at: testKnex.raw('now()'),
      })
      .where({ id: fixture.requestId });
    expect(updated).toBe(1);

    const withdrawal = await withdrawReplacementRequest(
      app,
      fixture.student.token,
      fixture.requestId,
    );
    const refusal = await rejectReplacementRequest(
      app,
      fixture.admin.token,
      fixture.requestId,
      REJECTION_REASON,
    );

    expect(withdrawal.status).toBe(409);
    expect(refusal.status).toBe(409);
    expect(withdrawal.body.error?.code).toBe('REPLACEMENT_ALREADY_RESOLVED');
    expect(await applicationRow(fixture.newApplicationId)).toMatchObject({ status: 'draft' });
    expect(await applicationRow(fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
  });
});

describe('the transaction refuses what the pre-read allowed', () => {
  it('answers not_owner from behind the lock, and writes nothing', async () => {
    // Not reachable through HTTP: the service's unlocked ownership check answers 403 with the same
    // words first. The guard exists for a pre-read that named the wrong student, and the only way
    // to exercise it is to call the repository the way the service does, with the wrong id.
    const fixture = await opened();
    const intruder = await registerStudent(app);
    const repository = createReplacementsRepository(testKnex);

    const outcome = await repository.decideReplacement({
      requestId: fixture.requestId,
      studentId: fixture.studentId,
      actorStudentId: intruder.studentId,
      idRecordId: fixture.recordId,
      oldApplicationId: fixture.oldApplicationId,
      newApplicationId: fixture.newApplicationId,
      actorUserId: intruder.userId,
      actorRole: 'student',
      decision: 'withdrawn',
      reason: null,
    });

    expect(outcome).toEqual({ kind: 'not_owner' });
    expect(await ledgerRow(fixture.requestId)).toMatchObject({ status: 'open' });
    expect(await applicationRow(fixture.newApplicationId)).toMatchObject({ status: 'draft' });
    expect(await applicationRow(fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
  });
});

describe('a failure inside the transaction', () => {
  /**
   * Take an application's current photograph away.
   *
   * `student_documents_supersession_coherent` says `is_current` and `replaced_at` are one fact
   * stated once, so retiring the row means setting both halves - the same pair of columns a
   * re-upload writes. What is left is a document lineage with nothing current, which no route can
   * produce and which the trigger under the resolution refuses to accept.
   */
  async function withdrawThePhoto(applicationId: string): Promise<void> {
    const superseded = await testKnex('student_documents')
      .update({ is_current: false, replaced_at: testKnex.raw('now()') })
      .where({ application_id: applicationId, document_type: 'photo', is_current: true });
    expect(superseded).toBe(1);
  }

  it('rolls the whole resolution back when the restore is refused', async () => {
    // The lever is a database rule rather than a test seam: `id_applications_require_documents`
    // fires on `UPDATE … OF status`, so an original whose photo is no longer current cannot be put
    // back. The order of the writes means `A_new` has already been cancelled when the second
    // statement fails, so this is the partial-restoration case the transaction exists to forbid.
    const fixture = await opened();
    await withdrawThePhoto(fixture.oldApplicationId);

    const response = await rejectReplacementRequest(
      app,
      fixture.admin.token,
      fixture.requestId,
      REJECTION_REASON,
    );

    expect(response.status).toBe(500);
    expect(response.body.error?.code).toBe('INTERNAL_ERROR');

    // Nothing survived: the replacement is still the draft Stage A made, the ledger is still open,
    // the original is still suspended, and no history row was appended to either.
    const newApplication = await applicationRow(fixture.newApplicationId);
    expect(newApplication).toMatchObject({
      status: 'draft',
      reviewed_by: null,
      decision_reason: null,
    });
    expect(transitions(await historyOf(fixture.newApplicationId))).toEqual([]);
    expect(await ledgerRow(fixture.requestId)).toMatchObject({
      status: 'open',
      reviewed_by: null,
      reviewed_at: null,
      review_notes: null,
    });
    expect(await applicationRow(fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
    // Stage A's suspension row is still the last thing that ever happened to it.
    expect(await historyOf(fixture.oldApplicationId)).toHaveLength(CARD_LIFECYCLE.length + 1);
  });

  it('rolls back the same way when the first write is the one refused', async () => {
    // The mirror case: the replacement application itself has no current photograph, so the very
    // first UPDATE aborts. Nothing later in the sequence ran, and the assertion that matters is the
    // one both cases share - the ledger still says `open`, because a half-resolved request is the
    // state a student would have to be told about.
    const fixture = await opened();
    await withdrawThePhoto(fixture.newApplicationId);

    const response = await withdrawReplacementRequest(
      app,
      fixture.student.token,
      fixture.requestId,
    );

    expect(response.status).toBe(500);
    expect(await applicationRow(fixture.newApplicationId)).toMatchObject({ status: 'draft' });
    expect(await applicationRow(fixture.oldApplicationId)).toMatchObject({
      status: 'replacement_requested',
    });
    expect(await ledgerRow(fixture.requestId)).toMatchObject({ status: 'open' });
    expect(await historyOf(fixture.oldApplicationId)).toHaveLength(CARD_LIFECYCLE.length + 1);
  });
});
