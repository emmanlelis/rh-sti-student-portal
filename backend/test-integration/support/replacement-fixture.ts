import type { Express } from 'express';
import request from 'supertest';

import type { ApplicationStatus } from '@rh-sti/shared';

import type { ReplacementRequestView } from '../../src/modules/replacements/service.js';
import { jpegBuffer, pngBuffer } from '../../test/support/image-fixtures.js';
import { testKnex } from './db.js';
import {
  API,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from './live-app.js';

/**
 * The two states a replacement test starts from.
 *
 * Everything reachable through an existing endpoint is reached through that endpoint, because a
 * hand-written `status='approved'` proves nothing about the schema's willingness to hold the
 * state a real workflow produces. So `A_old` is registered, drafted, given two real uploaded
 * images, submitted and approved by an administrator, and its status history is whatever the
 * review service actually wrote - three rows, not three rows this file invents. The student is
 * then verified by that same administrator, because a card is cut from the two judgements and not
 * one.
 *
 * `createReleasedCardFixture` goes on to the card. It is cut by `POST /id-records`, printed by
 * `POST /id-records/:recordId/print`, declared ready, and handed over - so `A_old` ends where the
 * release route leaves an application, and the hand-over's time and capacity are the release
 * transaction's own writes. That is the state Stage A is *handed*, and the Stage A tests drive from
 * it.
 *
 * `createEligibleReplacementFixture` goes on to the state Stage A *produces*, and reaches it by
 * calling the Stage A route rather than by writing the rows: `A_new`, the ledger row, the
 * suspension and the copied documents are the service's work. A fixture that authored those in
 * SQL would be asserting against a state the workflow cannot produce, which is the opposite of
 * the point.
 *
 * One write is still SQL, and it is SQL for a reason that has since narrowed: `insertIdRecord`
 * supplies a card row for the statuses no route writes, and nothing else. `released` is not one of
 * them - Phase 6B gave it a writer, and `id_records_release_metadata_coherent` refuses the row a
 * hand-written `status='released'` would have been - so a card that has reached the student is
 * earned here by {@link advanceCard}, one request per step, and the same goes for every status
 * before it. Since Phase 6C the same is true of `deactivated`: the hand-over route feeds the
 * withdrawal route, so a card that the office stopped walks through {@link advanceCard} too. What
 * stays supplied, and is named at each call site, is `replaced`, which has a writer - Phase 5B's
 * issuance - but only one that also cuts a second card and a second application, so a test that
 * wants a closed card and nothing else cannot reach it without growing the scenario; and the
 * application statuses in {@link setStatusDirectly} that a card's own history has no route to reach.
 */

export type AdminAccount = { id: string; email: string; token: string };

/** The body of a Stage A answer: the created view, or the error, depending on the status. */
export type ReplacementResponseBody = {
  readonly request?: ReplacementRequestView;
  readonly error?: { code?: string; message?: string; details?: unknown };
};

/** What a student's `POST /replacement-requests` came back with. */
export type ReplacementResponse = { status: number; body: ReplacementResponseBody };

export type OriginalDocument = {
  readonly documentType: string;
  readonly documentId: string;
  readonly storageKey: string;
};

export type ReleasedCardFixture = {
  readonly student: RegisteredStudent;
  readonly admin: AdminAccount;
  readonly studentId: string;
  readonly userId: string;
  readonly oldApplicationId: string;
  readonly oldApplicationNumber: string;
  readonly recordId: string;
  readonly cardStatus: string;
  /** The two files an administrator approved, which the copies have to match byte for byte. */
  readonly originals: readonly OriginalDocument[];
};

export type EligibleReplacementFixture = ReleasedCardFixture & {
  readonly newApplicationId: string;
  readonly requestId: string;
  /** What Stage A actually answered, so a test starts from the response rather than the rows. */
  readonly response: ReplacementResponse;
};

async function studentNumberOf(studentId: string): Promise<string> {
  const row = await testKnex('students')
    .where({ id: studentId })
    .select('student_number')
    .first<{ student_number: string }>();
  return row.student_number;
}

/**
 * The card a route did not cut.
 *
 * `overrides.status` is how a test asks about a card in a state no implemented route leaves *that*
 * card in - `replaced`, and a `deactivated` card the office never handed over first, which 6C's
 * route cannot produce because withdrawal starts from `released`. The default is `pending_print`,
 * the status `POST /id-records` itself chooses, because that is the only pre-hand-over status a row
 * can honestly hold without a request behind it.
 *
 * `released` is refused here on purpose. It has a writer since Phase 6B, and
 * `id_records_release_metadata_coherent` rejects an INSERT that claims a hand-over with no time and
 * no capacity, so the row PostgreSQL would refuse is the row this helper would have invented. Use
 * {@link advanceCard} instead: it asks the routes to put the card where the test wants it.
 *
 * `deactivated` is refused on the same reasoning but only when the caller leaves the withdrawal
 * record out, because `id_records_deactivation_metadata_coherent` rejects the status without it. A
 * decoy that carries the moment and the capacity is still insertable - some of those rows describe a
 * card no sequence of requests can produce, and the tests that need them say so at the call site.
 */
export async function insertIdRecord(
  studentId: string,
  applicationId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  if (overrides.status === 'released') {
    throw new Error(
      '`released` is earned, not inserted: call advanceCard(app, adminToken, recordId, "released").',
    );
  }
  if (
    overrides.status === 'deactivated' &&
    (overrides.deactivated_at === undefined || overrides.deactivated_by_role === undefined)
  ) {
    throw new Error(
      'A `deactivated` row needs the withdrawal record the CHECK demands, or it is earned from `released` ' +
        'with advanceCard(app, adminToken, recordId, "deactivated").',
    );
  }

  const [row] = await testKnex('id_records')
    .insert({
      // The number printed on the card is the student's own, and it repeats across history -
      // the column has no uniqueness rule, by decision.
      id_number: await studentNumberOf(studentId),
      student_id: studentId,
      application_id: applicationId,
      issue_type: 'new',
      status: 'pending_print',
      ...overrides,
    })
    .returning('id');

  return String(row?.id);
}

/**
 * How far the office has taken a card, in the order its four write routes take it.
 *
 * `pending_print` is where `POST /id-records` leaves it, `printed` is one successful pass at the
 * machine, `ready_for_release` is the office's word that the card can be handed over, `released`
 * is the hand-over itself, and `deactivated` is the withdrawal of a card already handed over.
 */
export const CARD_STAGES = [
  'pending_print',
  'printed',
  'ready_for_release',
  'released',
  'deactivated',
] as const;

export type CardStage = (typeof CARD_STAGES)[number];

/** The request each step is made with, and the body the route expects with it. */
const STAGE_STEP: Readonly<
  Record<
    Exclude<CardStage, 'pending_print'>,
    { readonly path: string; readonly body: Record<string, unknown> }
  >
> = {
  printed: { path: 'print', body: { result: 'printed_ok' } },
  ready_for_release: { path: 'ready-for-release', body: {} },
  released: { path: 'release', body: {} },
  deactivated: { path: 'deactivate', body: {} },
};

/** The steps, in the order the workflow makes them - everything after the status a card is born with. */
const CARD_STEPS: readonly Exclude<CardStage, 'pending_print'>[] = [
  'printed',
  'ready_for_release',
  'released',
  'deactivated',
];

/**
 * Walk a card from the shelf the office left it on to the stage the test starts from, one real
 * request per step.
 *
 * Every step is the route, so the print attempt readiness goes looking for, the ledger line the
 * hand-over records, and the `released_at`/`released_by`/`released_by_role` the 6B-A constraint
 * demands are all written by the transactions that own them - and a walk as far as `deactivated`
 * carries those three untouched, because the withdrawal transaction deliberately does not name them.
 * A fixture that stopped at an earlier stage gets that stage genuinely rather than by naming it in
 * SQL, which is what makes `refuses a card that is "printed"` a statement about a card that really
 * was printed.
 */
export async function advanceCard(
  app: Express,
  adminToken: string,
  recordId: string,
  stage: CardStage,
): Promise<void> {
  const target = stage === 'pending_print' ? -1 : CARD_STEPS.indexOf(stage);
  for (const step of CARD_STEPS.slice(0, target + 1)) {
    const { path, body } = STAGE_STEP[step];
    const response = await request(app)
      .post(`${API}/id-records/${recordId}/${path}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send(body);

    if (response.status !== 200) {
      throw new Error(
        `Advancing card ${recordId} to "${step}" failed: ${response.status} ${JSON.stringify(response.body)}`,
      );
    }
  }
}

/**
 * A ledger row that Stage A did not open - one already resolved, or one carrying a status the
 * workflow would never choose. The Stage A tests do not need it; withdrawal, issuance and
 * restoration do.
 *
 * Insertion order is the D-12 rule by construction: the resulting application exists before this
 * statement runs, and its id is supplied here rather than written by a second UPDATE that could
 * leave a NULL behind if it never arrived.
 */
export async function insertReplacementRequest(values: {
  studentId: string;
  idRecordId: string;
  resultingApplicationId: string;
  requestedBy?: string | null;
  requestedByRole?: string;
  previousApplicationStatus?: string;
  reasonType?: string;
  overrides?: Record<string, unknown>;
}): Promise<string> {
  const [row] = await testKnex('replacement_requests')
    .insert({
      student_id: values.studentId,
      id_record_id: values.idRecordId,
      resulting_application_id: values.resultingApplicationId,
      requested_by: values.requestedBy ?? null,
      requested_by_role: values.requestedByRole ?? 'student',
      reason_type: values.reasonType ?? 'lost',
      previous_application_status: values.previousApplicationStatus ?? 'approved',
      ...values.overrides,
    })
    .returning('id');

  return String(row?.id);
}

/**
 * Verifies, submits, then has a real administrator record the approval.
 *
 * The verification is first because the submit now requires it: an account the office has not
 * judged is refused the submission, so a fixture that wants an approved application has to bring
 * the student to the office before it can bring the application there. Passing an already verified
 * student costs one idempotent PATCH.
 */
async function approve(
  app: Express,
  student: RegisteredStudent,
  adminToken: string,
  applicationId: string,
): Promise<void> {
  await verifyStudent(app, adminToken, student.studentId);

  const submitted = await request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${student.token}`)
    .send();

  if (submitted.status !== 200) {
    throw new Error(`Submit failed: ${submitted.status} ${JSON.stringify(submitted.body)}`);
  }

  const decided = await request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'approve' });

  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }
}

/** The student's own call to Stage A, so a test that repeats it sends it the same way. */
export async function openReplacementRequest(
  app: Express,
  token: string,
  body: Record<string, unknown>,
): Promise<ReplacementResponse> {
  const response = await request(app)
    .post(`${API}/replacement-requests`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

  return { status: response.status, body: response.body as ReplacementResponseBody };
}

/** The body of a resolution's answer: three objects, or the error. */
export type ResolutionResponse = {
  readonly status: number;
  readonly body: {
    readonly request?: ReplacementRequestView;
    readonly application?: { id?: string; status?: string };
    readonly restoredApplication?: { id?: string; status?: string };
    readonly error?: { code?: string; message?: string; details?: unknown };
  };
};

async function postResolution(
  app: Express,
  path: string,
  token: string,
  body: Record<string, unknown> = {},
): Promise<ResolutionResponse> {
  const response = await request(app).post(path).set('Authorization', `Bearer ${token}`).send(body);

  return { status: response.status, body: response.body as ResolutionResponse['body'] };
}

/** An administrator's refusal. The reason is required by the route, so it is required here too. */
export function rejectReplacementRequest(
  app: Express,
  adminToken: string,
  requestId: string,
  reason: string,
): Promise<ResolutionResponse> {
  return postResolution(app, `${API}/replacement-requests/${requestId}/reject`, adminToken, {
    reason,
  });
}

/** The student's own ending of the request. There is no body to send: a withdrawal explains nothing. */
export function withdrawReplacementRequest(
  app: Express,
  studentToken: string,
  requestId: string,
): Promise<ResolutionResponse> {
  return postResolution(app, `${API}/replacement-requests/${requestId}/withdraw`, studentToken);
}

/**
 * The body of an issuance's answer: the ledger, the card it created, the application it closed.
 *
 * `record` is typed loosely rather than as `ReplacementCardView` because the timestamps in a JSON
 * body are strings, and the tests that need the real `created_at`/`updated_at` read them from the
 * row - that is what the trigger is, a row-level fact.
 */
export type IssuanceResponse = {
  readonly status: number;
  readonly body: {
    readonly request?: ReplacementRequestView;
    readonly record?: {
      readonly id?: string;
      readonly idNumber?: string;
      readonly studentId?: string;
      readonly applicationId?: string;
      readonly issueType?: string;
      readonly replacedFromRecordId?: string | null;
      readonly status?: string;
    };
    readonly replacedApplication?: { id?: string; status?: string };
    readonly error?: { code?: string; message?: string; details?: unknown };
  };
};

/**
 * An administrator's issuance.
 *
 * There is no body to send: the ledger already names the student, the card and both applications,
 * and an issuance explains nothing beyond the card it produced.
 */
export async function issueReplacementRequest(
  app: Express,
  adminToken: string,
  requestId: string,
): Promise<IssuanceResponse> {
  const response = await request(app)
    .post(`${API}/replacement-requests/${requestId}/issue`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send();

  return { status: response.status, body: response.body as IssuanceResponse['body'] };
}

/** Submits through the student route, so a replacement that has been queued has the API's timestamp. */
export async function submitApplication(
  app: Express,
  token: string,
  applicationId: string,
): Promise<void> {
  const response = await request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${token}`)
    .send();

  if (response.status !== 200) {
    throw new Error(`Submit failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
}

/**
 * Put an application into a status no route can reach from where it stands.
 *
 * Phase 5C gave `for_printing` a writer - the office cutting a card moves its application - and
 * Phase 5D gave `ready_for_release` one, so a test that needs either should earn it through
 * `POST /id-records` and `POST /id-records/:recordId/ready-for-release`. Phase 6B gave `released`
 * its writer, and the card and the application move together, so the hand-over is earned the same
 * way - {@link advanceCard}. Note what those routes cannot do: each moves the pair, so a test that
 * wants an application at one status beside a card at another has to supply one half, and the half
 * it supplies is the application's. `rfid_assigned` stays here for the same reason: the status is
 * persisted by rows written before the step was dropped, and this build implements no RFID route
 * that could produce one. Every test that depends on a supplied status names it.
 *
 * It is a plain UPDATE and nothing else. The timestamp CHECK and the documents trigger still run,
 * which is the point - a state this helper cannot reach is a state the schema refuses to hold, and
 * the test would then be describing a database that cannot exist.
 */
export async function setStatusDirectly(
  applicationId: string,
  status: ApplicationStatus,
): Promise<void> {
  await testKnex('id_applications').update({ status }).where({ id: applicationId });

  const row = await testKnex('id_applications')
    .where({ id: applicationId })
    .select('status')
    .first<{ status: string }>();
  if (row?.status !== status) {
    throw new Error(
      `Refusing to test a restoration to "${status}": the row reads "${String(row?.status)}".`,
    );
  }
}

/**
 * A student with an approved application and the card that office has since worked on.
 *
 * The card is cut, printed, declared ready and - by default - handed over through the four routes,
 * so `A_old` finishes at the status the last of them writes and the hand-over's metadata is the
 * release transaction's. Nothing has been suspended, no ledger row exists, and the editable slot is
 * free: this is as close to "the moment before the student asks" as a fixture can describe.
 *
 * `cardStage` stops the walk short of the hand-over or takes it one step further to the withdrawal,
 * which is what the eligibility and printing refusals ask for. `cardOverrides` is the one patch
 * still applied by SQL, and it is applied *after* the walk, so a card closed out of a released one
 * keeps the time and the capacity of the hand-over that made it eligible - the history a `replaced`
 * row is supposed to have, and the only way to put a `deactivated` row on the shelf rather than in
 * the student's hands, which no sequence of routes does.
 */
export async function createReleasedCardFixture(
  app: Express,
  options: {
    seed?: number;
    cardStage?: CardStage;
    cardOverrides?: Record<string, unknown>;
    /**
     * Only a suite that never deletes needs these. `rh_sti_id_rfid_test` keeps every row it is
     * given, so its fixtures draw an identity the database has not seen rather than the
     * per-process counter that is enough where `resetTestData` runs before each test.
     */
    email?: string;
    studentNumber?: string;
    /** The same reason as `email`, for the administrator the fixture seeds alongside the student. */
    adminEmail?: string;
  } = {},
): Promise<ReleasedCardFixture> {
  const student = await registerStudent(app, {
    ...(options.seed === undefined ? {} : { seed: options.seed }),
    ...(options.email === undefined ? {} : { email: options.email }),
    ...(options.studentNumber === undefined ? {} : { studentNumber: options.studentNumber }),
  });
  const admin = await seedAdmin(app, options.adminEmail);

  // A_old: real bytes on disk, real history rows, real approval.
  const oldDraft = await openDraft(app, student.token);
  await upload(app, student.token, oldDraft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, oldDraft.id, 'signature', pngBuffer(260, 90));
  await approve(app, student, admin.token, oldDraft.id);

  const oldRow = await testKnex('id_applications').where({ id: oldDraft.id }).first();
  if (oldRow?.status !== 'approved') {
    throw new Error(
      `A_old reached ${String(oldRow?.status)}, not approved - the fixture would be describing a state the workflow cannot hand to Stage A.`,
    );
  }

  // The office has already judged the student, inside the approval above: a submit needs that
  // verdict, so a fixture that reached an approved application reached a verified account with it.

  // The card is the office's row, so the office's route writes it.
  const created = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ applicationId: oldDraft.id });

  if (created.status !== 200) {
    throw new Error(`Card creation failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const recordId = String(created.body.record.id);

  await advanceCard(app, admin.token, recordId, options.cardStage ?? 'released');

  if (options.cardOverrides) {
    await testKnex('id_records').where({ id: recordId }).update(options.cardOverrides);
  }

  // Read back rather than assumed, because the eligibility tests override it and then assert on
  // the message that names it.
  const cardRow = await testKnex('id_records').where({ id: recordId }).select('status').first();

  const documents = await testKnex('student_documents')
    .where({ application_id: oldDraft.id, is_current: true })
    .orderBy('document_type', 'asc')
    .select<{ document_type: string; id: string; storage_key: string }[]>(
      'document_type',
      'id',
      'storage_key',
    );

  return {
    student,
    admin,
    studentId: student.studentId,
    userId: student.userId,
    oldApplicationId: oldDraft.id,
    oldApplicationNumber: oldDraft.applicationNumber,
    recordId,
    cardStatus: String(cardRow?.status),
    originals: documents.map((row) => ({
      documentType: row.document_type,
      documentId: row.id,
      storageKey: row.storage_key,
    })),
  };
}

/**
 * The state Stage A produces, reached by asking Stage A to produce it.
 *
 * `options.viaStageA: false` stops before the call, which is what an idempotency test needs: a
 * fixture that opened the request itself could not then ask what a second request does.
 */
export async function createEligibleReplacementFixture(
  app: Express,
  options: {
    seed?: number;
    cardStage?: CardStage;
    cardOverrides?: Record<string, unknown>;
    reasonType?: string;
    reasonDetail?: string;
    viaStageA?: boolean;
  } = {},
): Promise<EligibleReplacementFixture> {
  const base = await createReleasedCardFixture(app, options);
  const viaStageA = options.viaStageA ?? true;

  const response = viaStageA
    ? await openReplacementRequest(app, base.student.token, {
        idRecordId: base.recordId,
        reasonType: options.reasonType ?? 'lost',
        ...(options.reasonDetail === undefined ? {} : { reasonDetail: options.reasonDetail }),
      })
    : undefined;

  const ledgerRow = viaStageA
    ? await testKnex('replacement_requests').where({ id_record_id: base.recordId }).first()
    : undefined;

  return {
    ...base,
    requestId: String(ledgerRow?.id ?? ''),
    newApplicationId: String(ledgerRow?.resulting_application_id ?? ''),
    response: { status: response?.status ?? 0, body: response?.body ?? {} },
  };
}
