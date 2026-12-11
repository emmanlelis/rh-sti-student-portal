import type { Express } from 'express';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { storageRoot } from '../src/config/env.js';
import { jpegBuffer } from '../test/support/image-fixtures.js';
import { testKnex } from './support/db.js';
import {
  API,
  fetchBytes,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  verifyStudent,
} from './support/live-app.js';
import {
  createReleasedCardFixture,
  openReplacementRequest,
  setStatusDirectly,
  type CardStage,
  type ReplacementResponse,
} from './support/replacement-fixture.js';

/**
 * Stage A against the real schema.
 *
 * The unit suite proves the service asks for the right writes. This proves the database accepted
 * them, which is where the questions that matter live: whether the ledger row can exist without
 * its application, whether the copied documents collide with the originals' partial unique index,
 * whether the suspension and the history row arrive together, and whether the bytes behind a new
 * storage key are the same bytes an administrator approved.
 *
 * The fixture earns every state it starts from, including the card: the application is approved,
 * the card is cut, printed, declared ready and handed over by the four routes, so the hand-over the
 * eligibility rule depends on is a fact `id_records` holds with a time and a capacity behind it -
 * see `support/replacement-fixture.ts`.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

function replacementDocuments(applicationId: string) {
  return testKnex('student_documents')
    .where({ application_id: applicationId, is_current: true })
    .orderBy('document_type', 'asc')
    .select(
      'id',
      'document_type',
      'storage_key',
      'mime_type',
      'sha256',
      'size_bytes',
      'version',
      'review_status',
      'created_by',
    );
}

function rows(table: string, where: Record<string, unknown> = {}) {
  return testKnex(table).where(where);
}

async function statusOf(applicationId: string): Promise<string> {
  const row = await testKnex('id_applications')
    .where({ id: applicationId })
    .select('status')
    .first();
  return String(row?.status);
}

/**
 * The two ids a creation answered with.
 *
 * A test that got anything else has failed, and the message says what arrived rather than
 * leaving the assertion to trip over an absent body.
 */
function createdIds(opened: ReplacementResponse): {
  requestId: string;
  newApplicationId: string;
} {
  const view = opened.body.request;
  if (opened.status !== 200 || !view) {
    throw new Error(`Stage A did not create: ${opened.status} ${JSON.stringify(opened.body)}`);
  }
  return { requestId: view.id, newApplicationId: view.resultingApplicationId };
}

describe('what Stage A commits', () => {
  it('writes the ledger row, the suspension, the draft and the copies in one transaction', async () => {
    const fixture = await createReleasedCardFixture(app);

    const opened = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'damaged',
      reasonDetail: 'The laminate split along the edge.',
    });

    expect(opened.status).toBe(200);
    const { requestId, newApplicationId } = createdIds(opened);

    const [oldRow, newRow] = await Promise.all([
      testKnex('id_applications').where({ id: fixture.oldApplicationId }).first(),
      testKnex('id_applications').where({ id: newApplicationId }).first(),
    ]);

    expect(oldRow?.status).toBe('replacement_requested');
    expect(newRow).toMatchObject({
      student_id: fixture.studentId,
      type: 'replacement',
      status: 'draft',
      submitted_at: null,
      full_name: oldRow?.full_name,
      grade: oldRow?.grade,
      section: oldRow?.section,
      track: oldRow?.track,
      cluster: oldRow?.cluster,
      address: oldRow?.address,
      contact_number: oldRow?.contact_number,
      school_email: oldRow?.school_email,
    });
    // A separate application, with a number of its own: the paperwork shows one number per
    // request, and the old card keeps pointing at the old one.
    expect(newRow?.application_number).not.toBe(oldRow?.application_number);
    expect(newRow?.application_number).toMatch(/^APP-\d{4}-\d{6}$/);

    const ledger = await testKnex('replacement_requests').where({ id: requestId }).first();
    expect(ledger).toMatchObject({
      student_id: fixture.studentId,
      id_record_id: fixture.recordId,
      resulting_application_id: newApplicationId,
      requested_by: fixture.userId,
      requested_by_role: 'student',
      status: 'open',
      reason_type: 'damaged',
      reason_detail: 'The laminate split along the edge.',
      // Captured before the suspension, which is the only value restoration can use. `released`
      // rather than the status the fixture used to hand-write beside it, because the card reached the
      // student through the route that moves the application with it.
      previous_application_status: 'released',
      reviewed_at: null,
      reviewed_by: null,
    });

    const history = await testKnex('application_status_history')
      .where({ application_id: fixture.oldApplicationId })
      .orderBy('occurred_at', 'asc')
      .select('from_status', 'to_status', 'changed_by', 'changed_by_role', 'reason');

    expect(history.at(-1)).toMatchObject({
      from_status: 'released',
      to_status: 'replacement_requested',
      changed_by: fixture.userId,
      changed_by_role: 'student',
      reason: null,
    });
    // The suspension is the seventh transition of a life that really ran, and Stage A wrote only the
    // last of them: submit records two, the approval a third, the office cutting the card a fourth,
    // readiness a fifth, the hand-over a sixth, and nothing before Stage A mentions replacement.
    expect(history.map((row) => row.to_status)).toEqual([
      'submitted',
      'under_review',
      'approved',
      'for_printing',
      'ready_for_release',
      'released',
      'replacement_requested',
    ]);
  });

  it('copies the approved files to new keys, pending and at version one', async () => {
    const fixture = await createReleasedCardFixture(app);
    const opened = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });
    const { newApplicationId } = createdIds(opened);

    const copies = await replacementDocuments(newApplicationId);
    const originals = await replacementDocuments(fixture.oldApplicationId);

    expect(copies.map((row) => row.document_type)).toEqual(['photo', 'signature']);
    for (const copy of copies) {
      const original = originals.find((row) => row.document_type === copy.document_type);
      expect(original).toBeDefined();
      expect(copy.storage_key).not.toBe(original?.storage_key);
      expect(copy.sha256).toBe(original?.sha256);
      expect(copy.size_bytes).toBe(original?.size_bytes);
      expect(copy.version).toBe(1);
      // Requirement: a replacement is judged again. The copy carries no verdict.
      expect(copy.review_status).toBe('pending');
      expect(copy.created_by).toBe(fixture.userId);

      // The same bytes on disk, not merely the same recorded hash.
      const copied = await readFile(join(storageRoot, String(copy.storage_key)));
      const source = await readFile(join(storageRoot, String(original?.storage_key)));
      expect(copied.equals(source)).toBe(true);
    }

    // The originals are untouched: two applications, four current rows, one per
    // (application, type), which is exactly what the partial unique index allows.
    expect(originals.every((row) => row.version === 1)).toBe(true);
    expect(await rows('student_documents', { is_current: true })).toHaveLength(4);
  });

  it('serves the copied photograph through the student’s own document route', async () => {
    const fixture = await createReleasedCardFixture(app);
    const opened = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });
    const { newApplicationId } = createdIds(opened);
    const [photo] = await replacementDocuments(newApplicationId);

    const bytes = await fetchBytes(
      app,
      `${API}/documents/${photo!.id}/content`,
      fixture.student.token,
    );

    expect(bytes.status).toBe(200);
    expect(bytes.body.equals(jpegBuffer(220, 280))).toBe(true);
  });

  it('shows the student a replacement draft that is ready to submit', async () => {
    const fixture = await createReleasedCardFixture(app);
    const opened = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'incorrect_info',
      reasonDetail: 'The year level on the card is wrong.',
    });
    const { newApplicationId } = createdIds(opened);

    const view = await request(app)
      .get(`${API}/applications/${newApplicationId}`)
      .set('Authorization', `Bearer ${fixture.student.token}`);

    expect(view.status).toBe(200);
    expect(view.body.application).toMatchObject({
      type: 'replacement',
      status: 'draft',
      isEditable: true,
    });
    expect(view.body.application.readiness.canSubmit).toBe(true);

    // And the old one is no longer the student’s editable application: a suspended
    // application cannot be patched or submitted until the request is decided.
    expect(view.body.application.id).toBe(newApplicationId);
    expect(await statusOf(fixture.oldApplicationId)).toBe('replacement_requested');
  });
});

describe('eligibility, against the constraints', () => {
  /**
   * The five ways a card is not in the student's hands.
   *
   * Four of them are stages the fixture walks the routes to: `pending_print` is where
   * `POST /id-records` leaves a card, `printed` where a successful pass at the machine leaves it,
   * `ready_for_release` where the office's own declaration leaves it, and `deactivated` where the
   * withdrawal route leaves a card it had handed over. Only `replaced` is patched on afterwards,
   * because reaching it needs a second application, a review and an issuance - the whole of Phase 5B
   * - to ask about a card Stage A is going to refuse anyway.
   */
  const NOT_IN_HANDS: readonly {
    readonly stage: CardStage;
    readonly supplied?: string;
    readonly application: string;
  }[] = [
    { stage: 'pending_print', application: 'for_printing' },
    { stage: 'printed', application: 'for_printing' },
    { stage: 'ready_for_release', application: 'ready_for_release' },
    { stage: 'released', supplied: 'replaced', application: 'released' },
    { stage: 'deactivated', application: 'released' },
  ];

  for (const { stage, supplied, application } of NOT_IN_HANDS) {
    it(`refuses a card that is "${supplied ?? stage}" and writes nothing`, async () => {
      const fixture = await createReleasedCardFixture(app, {
        cardStage: stage,
        ...(supplied ? { cardOverrides: { status: supplied } } : {}),
      });
      const cardStatus = supplied ?? stage;
      expect(fixture.cardStatus).toBe(cardStatus);

      const refused = await openReplacementRequest(app, fixture.student.token, {
        idRecordId: fixture.recordId,
        reasonType: 'lost',
      });

      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
      expect(refused.body.error?.message).toContain(cardStatus);

      expect(await rows('replacement_requests')).toHaveLength(0);
      expect(await rows('id_applications', { type: 'replacement' })).toHaveLength(0);
      // The application is exactly where the routes left it - printing never moves it, readiness and
      // the hand-over both do, and closing a card afterwards belongs to the application not at all.
      expect(await statusOf(fixture.oldApplicationId)).toBe(application);
      // Only the two uploads: the guard runs before a single byte is copied.
      expect(await rows('student_documents')).toHaveLength(2);
    });
  }

  it('refuses a released card whose application has not been approved', async () => {
    // The card says the office handed it over; the application says it is still in review. Since
    // Phase 6B the release route writes the two together, so this pair exists only because SQL moved
    // the application's half back afterwards - the admission `setStatusDirectly` states - and the
    // schema still permits it. `previous_application_status` has no value that describes a
    // restoration of a submitted original, so Stage A refuses rather than guessing.
    const fixture = await createReleasedCardFixture(app);
    await setStatusDirectly(fixture.oldApplicationId, 'submitted');

    const refused = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
    expect(refused.body.error?.message).toContain('submitted');
    expect(await rows('replacement_requests')).toHaveLength(0);
  });

  it('refuses a deactivated card even though such a card was once released', async () => {
    // Eligibility is the card's status and nothing else. This card really was handed over and then
    // really was withdrawn: the fixture asked the release route and then the withdrawal route, so
    // `released_at`, `released_by` and `released_by_role` are the hand-over's own, and the
    // `deactivated_*` beside them are the withdrawal's. The 6B-A and 6C constraints vouch for both
    // claims. Inferring a live card from that evidence would be the rule the 5A decision declined to
    // invent, so the refusal is the point.
    const fixture = await createReleasedCardFixture(app, { cardStage: 'deactivated' });

    const refused = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('REPLACEMENT_NOT_ELIGIBLE');
  });
});

describe('whose card it is', () => {
  it('refuses another student, whoever the card claims', async () => {
    const fixture = await createReleasedCardFixture(app);
    const intruder = await registerStudent(app);

    const refused = await openReplacementRequest(app, intruder.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(403);
    expect(await rows('replacement_requests')).toHaveLength(0);
  });

  it('reads ownership through the application, not through id_records.student_id', async () => {
    // The column has no foreign key, so a hand-written row can name a student who does not own
    // the application. Believing it would be a way in; the answer is 403, and the row is left
    // exactly as corrupt as it was.
    const fixture = await createReleasedCardFixture(app);
    const attacker = await registerStudent(app);

    await testKnex('id_records')
      .update({ student_id: attacker.studentId })
      .where({ id: fixture.recordId });

    const refused = await openReplacementRequest(app, attacker.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe('FORBIDDEN');
    expect(await rows('replacement_requests')).toHaveLength(0);
    expect(await statusOf(fixture.oldApplicationId)).toBe('released');
  });

  it('reports an integrity failure to the owner instead of suspending the wrong application', async () => {
    const fixture = await createReleasedCardFixture(app);
    const other = await registerStudent(app);

    await testKnex('id_records')
      .update({ student_id: other.studentId })
      .where({ id: fixture.recordId });

    const response = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(response.status).toBe(500);
    expect(response.body.error?.code).toBe('INTERNAL_ERROR');
    expect(await rows('replacement_requests')).toHaveLength(0);
    expect(await statusOf(fixture.oldApplicationId)).toBe('released');
  });
});

describe('asking twice', () => {
  it('returns the request that exists, although its own draft occupies the editable slot', async () => {
    const first = await createEligibleCall();
    const second = await openReplacementRequest(app, first.token, {
      idRecordId: first.recordId,
      reasonType: 'lost',
    });

    expect(second.status).toBe(200);
    expect(second.body.request?.id).toBe(first.requestId);

    expect(await rows('replacement_requests')).toHaveLength(1);
    expect(await rows('id_applications', { type: 'replacement' })).toHaveLength(1);
    // The second call copied nothing: two applications, four current files, no orphans beyond
    // the pair the fixture itself uploaded.
    expect(await rows('student_documents')).toHaveLength(4);
  });

  it('is a 409 the first time when the student has an unrelated draft open', async () => {
    const fixture = await createReleasedCardFixture(app);

    // Earned, not inserted: the draft route opens a second draft once the first is approved.
    const unrelated = await openDraft(app, fixture.student.token);

    const refused = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('EDITABLE_APPLICATION_EXISTS');
    expect(await statusOf(unrelated.id)).toBe('draft');
    expect(await rows('replacement_requests')).toHaveLength(0);
    expect(await rows('id_applications', { type: 'replacement' })).toHaveLength(0);
  });
});

describe('the body, against the table', () => {
  it('asks for an explanation when the reason is "other"', async () => {
    const fixture = await createReleasedCardFixture(app);

    const refused = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'other',
    });

    expect(refused.status).toBe(422);
    expect(refused.body.error?.details).toEqual([
      { path: 'reasonDetail', message: 'Describe the reason so the office can act on it.' },
    ]);
    expect(await rows('replacement_requests')).toHaveLength(0);
  });

  it('rejects a card that does not exist', async () => {
    const student = await registerStudent(app);
    const refused = await openReplacementRequest(app, student.token, {
      idRecordId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      reasonType: 'lost',
    });

    expect(refused.status).toBe(404);
    expect(refused.body.error?.code).toBe('NOT_FOUND');
  });

  it('refuses an administrator and an anonymous caller', async () => {
    const fixture = await createReleasedCardFixture(app);
    const admin = await seedAdmin(app);

    expect(
      (
        await openReplacementRequest(app, admin.token, {
          idRecordId: fixture.recordId,
          reasonType: 'lost',
        })
      ).status,
    ).toBe(403);

    const anonymous = await request(app)
      .post(`${API}/replacement-requests`)
      .send({ idRecordId: fixture.recordId, reasonType: 'lost' });
    expect(anonymous.status).toBe(401);
  });
});

/** The one call the "asking twice" cases both start from. */
async function createEligibleCall(): Promise<{
  token: string;
  recordId: string;
  requestId: string;
  newApplicationId: string;
}> {
  const fixture = await createReleasedCardFixture(app);
  const opened = await openReplacementRequest(app, fixture.student.token, {
    idRecordId: fixture.recordId,
    reasonType: 'lost',
  });

  return {
    token: fixture.student.token,
    recordId: fixture.recordId,
    ...createdIds(opened),
  };
}

/**
 * The student's own half of eligibility, against the two columns it reads.
 *
 * The block above asks about the card; this one asks about the person holding it, and the questions
 * are the ones only PostgreSQL answers:
 *
 * - whether `student_accounts.status` is the authority the gate reads it as. `pending` is what a
 *   self-registration leaves, `rejected` and `disabled` are the two verdicts the office's route can
 *   write beside `verified`, and the row a refusal reads is the row `student_accounts_verification_-
 *   coherent` vouches for - which is why every verified state here arrives by PATCH and not by UPDATE.
 * - whether `students.deleted_at` is the withdrawal it reads as. No route in this build writes that
 *   column, so the UPDATE below supplies it, and the gate is deliberately the reader that has to see
 *   it: the candidate read joins `students` without filtering, because a stamp it filtered out would
 *   be a stamp it could not refuse on.
 * - whether a refusal leaves the world alone. Every case counts the ledger, the replacement
 *   applications, the copies and the suspension history, because the four are one transaction and a
 *   guard that sits in front of the copies is the claim being tested.
 *
 * The fixture earns the rest: registration, the two uploads, the submit, the approval, the card and
 * its walk into the student's hands, so the student arrives here verified - a submit needs that
 * verdict - and each case moves exactly one column away from the state that opened a request.
 */
describe('the student the request is opened for', () => {
  async function accountStatusOf(studentId: string): Promise<string | null> {
    const row = await testKnex('student_accounts')
      .where({ student_id: studentId })
      .select('status')
      .first<{ status: string } | undefined>();
    return row?.status ?? null;
  }

  /** The office's judgement, by the route that is allowed to make it. */
  async function decideAccount(
    adminToken: string,
    studentId: string,
    status: string,
  ): Promise<number> {
    const response = await request(app)
      .patch(`${API}/students/${studentId}/account`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status });
    return response.status;
  }

  /**
   * Take the verification back, which no route can do.
   *
   * `accountStatusUpdateSchema` offers three statuses and `pending` is not one of them - a decided
   * account does not go back and erase its own verdict - while the CHECK still permits the row,
   * because it constrains only `verified`. So the three columns move together and the read-back
   * refuses to run a case against a row the UPDATE did not produce. This is the shape of a migrated
   * row whose paperwork was approved while the student had never been judged.
   */
  async function unverify(studentId: string): Promise<void> {
    await testKnex('student_accounts')
      .where({ student_id: studentId })
      .update({ status: 'pending', verified_by: null, verified_at: null });

    if ((await accountStatusOf(studentId)) !== 'pending') {
      throw new Error(`Refusing to test a pending account that is not pending for ${studentId}.`);
    }
  }

  /**
   * Withdraw the roster row.
   *
   * A soft delete is a column, not a status: the login, the account and every row of paperwork stay
   * exactly as they were, which is precisely the state the refusal claims to have found.
   */
  async function withdrawFromTheRoster(studentId: string): Promise<void> {
    await testKnex('students').where({ id: studentId }).update({ deleted_at: new Date() });
  }

  /** What a refusal costs: nothing. */
  async function expectNothingOpened(oldApplicationId: string): Promise<void> {
    expect(await rows('replacement_requests')).toHaveLength(0);
    expect(await rows('id_applications', { type: 'replacement' })).toHaveLength(0);
    expect(
      await rows('application_status_history', { to_status: 'replacement_requested' }),
    ).toEqual([]);
    // Only the two uploads the fixture made. The copies are staged before the repository is called,
    // so a guard in the pre-read is a guard in front of the bytes as well as the rows.
    expect(await rows('student_documents')).toHaveLength(2);
    expect(await statusOf(oldApplicationId)).toBe('released');
  }

  it('refuses a pending account, names it, and writes nothing', async () => {
    const fixture = await createReleasedCardFixture(app);
    await unverify(fixture.studentId);

    const refused = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(refused.body.error?.message).toContain('"pending"');
    expect(refused.body.error?.message).toContain('Verify the student record');
    await expectNothingOpened(fixture.oldApplicationId);
  });

  it('refuses a rejected account and a disabled one with the same code and different words', async () => {
    const fixture = await createReleasedCardFixture(app);

    for (const status of ['rejected', 'disabled'] as const) {
      expect(await decideAccount(fixture.admin.token, fixture.studentId, status)).toBe(200);
      expect(await accountStatusOf(fixture.studentId)).toBe(status);

      const refused = await openReplacementRequest(app, fixture.student.token, {
        idRecordId: fixture.recordId,
        reasonType: 'lost',
      });

      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
      expect(refused.body.error?.message).toContain(`"${status}"`);
      await expectNothingOpened(fixture.oldApplicationId);
    }

    // `disabled` is also the login lock, and the refusals above are not that lock speaking: the
    // student's request was answered on the account row, with the words that name the row, because
    // the access-token middleware verifies the signature and `resolveStudentScope` reads the account
    // link - neither consults `users.is_active`, which only the next login and the next refresh do.
    const login = await testKnex('users')
      .where({ id: fixture.userId })
      .select('is_active')
      .first<{ is_active: boolean | null }>();
    expect(login.is_active).toBe(false);
  });

  it('refuses a student whose account row is gone, at the layer that reads it first', async () => {
    const fixture = await createReleasedCardFixture(app);

    // Not a state the office can arrive at by a decision - rejecting and disabling both keep the row -
    // and the schema permits it: `id_applications.student_id` points at the roster, not at the login.
    // On *this* route the request never reaches the eligibility sentence, because `resolveStudentScope`
    // turns a token into a student row through that very account. Issuance is where the missing row
    // answers `ID_RECORD_STUDENT_NOT_ELIGIBLE`, and there the caller is an administrator - both halves
    // are pinned in `replacement-issuance-integration.test.ts`.
    await testKnex('student_accounts').where({ student_id: fixture.studentId }).del();
    expect(await accountStatusOf(fixture.studentId)).toBeNull();

    const refused = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(403);
    expect(await rows('replacement_requests')).toHaveLength(0);
    expect(await rows('id_applications', { type: 'replacement' })).toHaveLength(0);
  });

  it('refuses a withdrawn student whose card, application and account are all in order', async () => {
    const fixture = await createReleasedCardFixture(app);
    await withdrawFromTheRoster(fixture.studentId);

    const refused = await openReplacementRequest(app, fixture.student.token, {
      idRecordId: fixture.recordId,
      reasonType: 'lost',
    });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(refused.body.error?.message).toContain('withdrawn');
    await expectNothingOpened(fixture.oldApplicationId);

    // The withdrawal is of the person, not of their paperwork: the verdict and the verification both
    // survive, and the card is still the student's. Only the next request is refused.
    expect(await accountStatusOf(fixture.studentId)).toBe('verified');
    expect(
      await testKnex('id_records')
        .where({ id: fixture.recordId })
        .select('status')
        .first<{ status: string }>(),
    ).toMatchObject({ status: 'released' });
  });

  it('opens as soon as the verification arrives, after being refused without it', async () => {
    const fixture = await createReleasedCardFixture(app);
    await unverify(fixture.studentId);

    const asked = { idRecordId: fixture.recordId, reasonType: 'lost' };
    expect((await openReplacementRequest(app, fixture.student.token, asked)).status).toBe(409);

    // The same token, the same card, the same body - and the only difference is the judgement the
    // office has now made of the student, written by the route that ties it to a who and a when.
    // Nothing about the first refusal poisoned anything the second call reads.
    await verifyStudent(app, fixture.admin.token, fixture.studentId);
    const opened = await openReplacementRequest(app, fixture.student.token, asked);

    expect(opened.status).toBe(200);
    const { requestId, newApplicationId } = createdIds(opened);
    expect(await rows('replacement_requests', { id: requestId })).toMatchObject([
      { status: 'open' },
    ]);
    expect(await statusOf(newApplicationId)).toBe('draft');
    expect(await statusOf(fixture.oldApplicationId)).toBe('replacement_requested');
    // The two originals plus the two copies Stage A made for the new application.
    expect(await rows('student_documents')).toHaveLength(4);
  });
});
