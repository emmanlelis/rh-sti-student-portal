import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword } from '../src/modules/auth/password.js';
import {
  API,
  COMPLETE_INFORMATION,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  studentIdOf,
  verifyAccount,
  type TestApp,
} from './support/make-test-app.js';
import { jpegBuffer, pngBuffer } from './support/image-fixtures.js';
import { approvedCardOf, openReplacement, uploadBoth } from './support/replacement-fixtures.js';

/**
 * Group 4's card surface: creating a first-issue card, the office's list of the cards that exist,
 * and the student's own account of which card is theirs.
 *
 * The application states are earned the way the workflow earns them - draft, two real uploads,
 * submit, and a real administrator's decision through the real route - and so is the verified
 * account the issuance gate reads, through the account route. Since Phase 5C so is `for_printing`,
 * which the creation under test writes itself. The facts still supplied by hand are a card row
 * placed by `fixture.idRecords.addCard`, a roster row withdrawn by `fixture.auth.deleteStudent`
 * (no implemented route writes `students.deleted_at`), and an application moved by `setStatus` to a
 * status no implemented route writes. Each of those is named where it happens.
 *
 * What is under test here is who may ask, what each refusal costs, and what a response is allowed to
 * contain. The row-level guarantees - the constraints, the locks, the all-or-nothing commit - belong
 * to the integration suite, because a fake process cannot interleave two transactions.
 * {@link FakeIdRecordsRepository.interfereWithCreate} stands in for the second writer only where a
 * guard exists because the service's unlocked pre-read can be stale.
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

/** The roster number of one of the two fixture students, by the email they log in with. */
function numberFor(email: string): string {
  const person = [juan, maria].find((row) => row.email === email);
  if (!person) throw new Error(`No fixture student answers to ${email}.`);
  return person.number;
}

/**
 * The student's own submit.
 *
 * The verification comes first because the rule under it makes it necessary: an account an
 * administrator has not verified is refused the submit itself, so no earned application row exists
 * behind an unverified account. Readiness gates what is submitted; the account gates whether the
 * student gets to submit at all.
 */
async function submitApplication(email: string, applicationId: string): Promise<void> {
  await verifyAccount(app, studentIdOf(email));
  expect(
    (
      await request(app)
        .post(`${API}/applications/${applicationId}/submit`)
        .set('Authorization', `Bearer ${await tokenFor(email)}`)
        .send()
    ).status,
  ).toBe(200);
}

/** Draft, upload, submit - the state an administrator has not judged yet. */
async function submittedApplication(email = juan.email): Promise<string> {
  const draft = await openDraft(app, email, COMPLETE_INFORMATION);
  await uploadBoth(app, email, draft.id);
  await submitApplication(email, draft.id);
  return draft.id;
}

/** The decision route, returned with its status so the caller can assert the judgement landed. */
async function decide(
  applicationId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const response = await request(app)
    .post(`${API}/applications/${applicationId}/decision`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send(body);
  return { status: response.status, body: response.body };
}

/**
 * Draft, upload, verify, submit, approve - the four route calls a first-issue card is cut from.
 *
 * Since the account rule, the verification is not a fifth fact that may or may not be present
 * behind an approved application: it is the precondition of the submit that made the application
 * approvable. A card needs both the approval and the verdict on the student, and here the second
 * arrives first. {@link approvedButUnverified} is what the routes can no longer produce.
 */
async function approvedApplication(email = juan.email): Promise<string> {
  const applicationId = await submittedApplication(email);
  expect((await decide(applicationId, { decision: 'approve' })).status).toBe(200);
  return applicationId;
}

function createRecord(token: string, body: Record<string, unknown>) {
  return request(app).post(`${API}/id-records`).set('Authorization', `Bearer ${token}`).send(body);
}

/** Take a card that exists through the printer - the only writer of `printed`. */
function printRecord(token: string, recordId: string) {
  return request(app)
    .post(`${API}/id-records/${recordId}/print`)
    .set('Authorization', `Bearer ${token}`)
    .send({ result: 'printed_ok' });
}

function listRecords(token: string, query = '') {
  return request(app).get(`${API}/id-records${query}`).set('Authorization', `Bearer ${token}`);
}

/** A distinct canonical UID per call, so no test's register collides with another's. */
let uidSeed = 0;

/**
 * Register plastic and put it on a verified holder, through the two routes that do it.
 *
 * The card queue's `rfidAssignmentId` is a read of the register, so the fixture that fills it is the
 * register's own write path - the student is verified by the approval above it, and nothing about the
 * credential is hand-placed.
 */
async function tagStudent(email: string): Promise<{ uid: string; assignmentId: string }> {
  uidSeed += 1;
  const uid = `04A8${uidSeed.toString(16).padStart(4, '0').toUpperCase()}`;
  expect(
    (
      await request(app)
        .post(`${API}/rfid-cards`)
        .set('Authorization', `Bearer ${await adminToken()}`)
        .send({ uid })
    ).status,
  ).toBe(201);

  const response = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send({ studentNumber: numberFor(email), uid });
  expect(response.status).toBe(201);

  return { uid, assignmentId: response.body.assignment.id as string };
}

async function postAsAdmin(path: string) {
  return request(app)
    .post(`${API}${path}`)
    .set('Authorization', `Bearer ${await adminToken()}`)
    .send();
} /** Rows are ordered by `created_at, id`, and two cards cut in the same millisecond tie-break on a
 * uuid; a test about content looks its row up by id rather than trusting slot zero. */
function rowById(body: unknown, id: string): Record<string, unknown> | undefined {
  return (body as { items: Record<string, unknown>[] }).items.find((row) => row.id === id);
}

function getWaiting(token: string, query = '') {
  return request(app)
    .get(`${API}/id-records/waiting-to-print${query}`)
    .set('Authorization', `Bearer ${token}`);
}

function readMe(token: string) {
  return request(app).get(`${API}/me`).set('Authorization', `Bearer ${token}`);
}

describe('cutting a first-issue card', () => {
  it('creates the one row, from the application and the roster rather than the request', async () => {
    const applicationId = await approvedApplication();

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(200);
    expect(response.body.record).toMatchObject({
      idNumber: juan.number,
      studentId: juan.studentId,
      applicationId,
      issueType: 'new',
      replacedFromRecordId: null,
      status: 'pending_print',
    });
    expect(fixture.idRecords.cards).toHaveLength(1);

    // The number is read from the student row, so a card cannot be cut carrying a number the roster
    // never issued to that student.
    expect(fixture.idRecords.cards[0]?.idNumber).toBe(juan.number);
  });

  it('writes nothing else: no print batch, no release, no RFID', async () => {
    const applicationId = await approvedApplication();

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(200);
    expect(response.body.record.status).toBe('pending_print');
    expect(response.body.replacementRequest).toBeUndefined();
    expect(response.body.document).toBeUndefined();
    expect(response.body.application).toBeUndefined();
  });

  it('moves the application it cut the card from, and records who did it', async () => {
    // The card and the application describe one piece of work: a row in `pending_print` next to an
    // application still reading `approved` is a card the printing desk cannot find on a list. The
    // status alone is not the whole guarantee, so the transition is read from the record rather than
    // inferred from the column - it is the record a student's timeline is built from, and it has to
    // name the administrator who stood at the desk.
    const applicationId = await approvedApplication();
    const before = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);
    expect(before.body.application.status).toBe('approved');

    const response = await createRecord(await adminToken(), { applicationId });
    expect(response.status).toBe(200);

    const after = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);
    expect(after.body.application.status).toBe('for_printing');

    const transitions = fixture.applications.history.forApplication(applicationId);
    expect(transitions.at(-1)).toMatchObject({
      fromStatus: 'approved',
      toStatus: 'for_printing',
      changedBy: admin.id,
      changedByRole: 'admin',
      reason: null,
    });
    expect(transitions.filter((entry) => entry.toStatus === 'for_printing')).toHaveLength(1);
  });

  it('refuses a student, an anonymous caller, and a body that is not an application id', async () => {
    const applicationId = await approvedApplication();
    const student = await tokenFor(juan.email);

    expect((await createRecord(student, { applicationId })).status).toBe(403);
    expect((await createRecord('not-a-token', { applicationId })).status).toBe(401);

    const malformed = await createRecord(await adminToken(), { applicationId: 'not-a-uuid' });
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0]).toMatchObject({ path: 'applicationId' });

    expect((await createRecord(await adminToken(), {})).status).toBe(422);
  });

  it('answers a fabricated application id with 404, not with a card', async () => {
    const response = await createRecord(await adminToken(), {
      applicationId: '0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b',
    });

    expect(response.status).toBe(404);
    expect(fixture.idRecords.cards).toHaveLength(0);
  });
});

describe('what refuses to have a card cut from it', () => {
  it('refuses every status short of approved, naming the one it found', async () => {
    const draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);

    const notYetSubmitted = await createRecord(await adminToken(), { applicationId: draft.id });
    expect(notYetSubmitted.status).toBe(409);
    expect(notYetSubmitted.body.error.code).toBe('ID_RECORD_NOT_ELIGIBLE');
    expect(notYetSubmitted.body.error.message).toContain('draft');

    // `submitted` is the only one of these statuses a student reaches without an administrator, and
    // readiness is what gates it - so the uploads come first, through the real document route.
    await uploadBoth(app, juan.email, draft.id);
    await submitApplication(juan.email, draft.id);

    const submitted = await createRecord(await adminToken(), { applicationId: draft.id });
    expect(submitted.status).toBe(409);
    expect(submitted.body.error.code).toBe('ID_RECORD_NOT_ELIGIBLE');
    expect(submitted.body.error.message).toContain('submitted');

    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('refuses an application sent back for corrections, which is not an approval', async () => {
    const applicationId = await submittedApplication();
    expect(
      (
        await decide(applicationId, {
          decision: 'request_correction',
          reason: 'The photograph is blurred.',
          items: { photo: 'rejected' },
        })
      ).status,
    ).toBe(200);

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('needs_correction');
  });

  it('refuses a rejected application', async () => {
    const applicationId = await submittedApplication();
    expect(
      (await decide(applicationId, { decision: 'reject', reason: 'Not enrolled this term.' }))
        .status,
    ).toBe(200);

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain('rejected');
  });

  it('refuses a replacement application: its card belongs to the request that produced it', async () => {
    // Stage A reads the card through the replacements fake, so the released card comes from
    // `approvedCardOf`: the original application is earned through the real routes and only the card
    // row, which no implemented phase writes, is supplied. The id-records fake stays empty on
    // purpose - the refusal is what is under test, not a second view of the same table.
    const card = await approvedCardOf(fixture, app, juan.email, juan.studentId);
    const opened = await openReplacement(app, await tokenFor(juan.email), card.idRecordId);

    await submitApplication(juan.email, opened.newApplicationId);
    expect((await decide(opened.newApplicationId, { decision: 'approve' })).status).toBe(200);

    const response = await createRecord(await adminToken(), {
      applicationId: opened.newApplicationId,
    });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('replacement request');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('asks the same question twice and gets the same words both times', async () => {
    // The unlocked pre-read and the locked read are two different code paths answering one question,
    // and an answer that depends on which one got there first is not an answer.
    const applicationId = await approvedApplication();

    fixture.idRecords.interfereWithCreate = () => {
      fixture.applications.setStatus(applicationId, 'submitted');
    };
    const raced = await createRecord(await adminToken(), { applicationId });

    const moved = await approvedApplication(maria.email);
    fixture.applications.setStatus(moved, 'submitted');
    const plain = await createRecord(await adminToken(), { applicationId: moved });

    expect(raced.status).toBe(plain.status);
    expect(raced.body.error.code).toBe(plain.body.error.code);
    expect(raced.body.error.message).toBe(plain.body.error.message);
  });
});

describe('the student the card is cut for', () => {
  /**
   * An application the review queue has approved for a student whose account the office has not
   * verified.
   *
   * Since the account rule, no sequence of route calls reaches this state: the submit that makes an
   * application approvable is itself refused until the account is verified, and nothing moves a
   * verified account back to pending. What is left is the row an office inherits - paperwork from
   * before the rule, or a record written outside these routes - so the application is supplied here
   * instead of walked to, and the account is left exactly as a fresh registration leaves it.
   */
  async function approvedButUnverified(email = juan.email): Promise<string> {
    return fixture.applications.add({
      studentId: studentIdOf(email),
      status: 'approved',
      type: 'new',
    }).id;
  }

  /** The account decision, through the route that writes it, so the who-and-when comes with it. */
  async function accountStatus(email: string, status: string): Promise<void> {
    expect(
      (
        await request(app)
          .patch(`${API}/students/${studentIdOf(email)}/account`)
          .set('Authorization', `Bearer ${await adminToken()}`)
          .send({ status })
      ).status,
    ).toBe(200);
  }

  it('refuses a student whose account nobody has verified yet', async () => {
    const applicationId = await approvedButUnverified();

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('pending');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('cuts the card as soon as the account is verified, and refuses it again when it is withdrawn', async () => {
    // The gate is a read of the current row, not a verdict remembered: nothing about the first
    // refusal makes the second request fail, and nothing about the second refusal survives the
    // verification that undid it.
    const applicationId = await approvedButUnverified();
    expect((await createRecord(await adminToken(), { applicationId })).status).toBe(409);

    await verifyAccount(app, juan.studentId);
    const issued = await createRecord(await adminToken(), { applicationId });
    expect(issued.status).toBe(200);
    expect(issued.body.record.status).toBe('pending_print');

    await accountStatus(juan.email, 'disabled');
    // A second approved application for the same student, written by hand because the routes keep
    // one editable draft per student.
    const second = fixture.applications.add({
      studentId: juan.studentId,
      status: 'approved',
      type: 'new',
    });
    const refused = await createRecord(await adminToken(), { applicationId: second.id });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain('disabled');
    expect(fixture.idRecords.cards).toHaveLength(1);
  });

  it('refuses a rejected account and a disabled one by the same code, in words that name which', async () => {
    const rejected = await approvedButUnverified();
    await accountStatus(juan.email, 'rejected');

    const first = await createRecord(await adminToken(), { applicationId: rejected });
    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(first.body.error.message).toContain('rejected');

    // Re-verifying, then withdrawing: the second refusal is the same code about a different status,
    // and the sentence is what tells the office which desk to go back to.
    await verifyAccount(app, juan.studentId);
    await accountStatus(juan.email, 'disabled');
    const second = await createRecord(await adminToken(), { applicationId: rejected });

    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe(first.body.error.code);
    expect(second.body.error.message).toContain('disabled');
    expect(second.body.error.message).not.toBe(first.body.error.message);
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('refuses a student who has no account at all, in words that are not a null', async () => {
    // The application's foreign key is on `students`, not on `student_accounts`, so a roster row that
    // has never been claimed is a state the schema admits - which is why the issuance query left
    // joins the account rather than inner-joining it. The row is removed by hand because no route
    // deletes an account; the application was earned first, because writing it needs the login.
    const applicationId = await approvedApplication();
    const index = fixture.auth.accounts.findIndex(
      (account) => account.studentId === juan.studentId,
    );
    expect(index).not.toBe(-1);
    fixture.auth.accounts.splice(index, 1);

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('no account');
    expect(response.body.error.message).not.toContain('null');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('refuses a student whose roster row has been withdrawn', async () => {
    // Since 2026-11-30 the office's Delete on Account Management writes this stamp, and that route is
    // what the account-deletion integration suite drives against PostgreSQL. It is supplied here through
    // the fake's named hook because the hook sets the same `withdrawnStudents` entry `deleteAccount`
    // reaches for, and the question this test asks is not how the row came to be hidden but whether
    // issuance notices it: the query joins `students` without filtering `deleted_at`, so the gate has to
    // read the stamp to refuse on it rather than report a missing student.
    const applicationId = await approvedApplication();
    fixture.auth.deleteStudent(juan.studentId);

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('withdrawn');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('refuses the student before it reports the card the student already holds', async () => {
    // Both refusals are true of this request, and the office can only act on one of them at a time:
    // the live card is closed by replacement or withdrawal, the account by the student record. The
    // transaction asks about the student first, so the pre-read has to as well - see the guard's
    // comment in the repository.
    const first = await approvedApplication();
    expect((await createRecord(await adminToken(), { applicationId: first })).status).toBe(200);

    await accountStatus(juan.email, 'disabled');
    // The second approved application is written by hand: the routes keep one editable draft per
    // student, so this row is the office filing a new one on the student's behalf.
    const second = fixture.applications.add({
      studentId: juan.studentId,
      status: 'approved',
      type: 'new',
    });

    const response = await createRecord(await adminToken(), { applicationId: second.id });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(fixture.idRecords.cards).toHaveLength(1);
  });

  it('restates a card that exists to a caller whose student has since lost the verification', async () => {
    // The idempotent question is answered before either eligibility guard, inside the transaction as
    // well as in front of it. The second writer below commits the card and withdraws the account in
    // one window: re-arguing the verification there would tell the office that a card is both issued
    // and not issued, depending on which request they send.
    const applicationId = await approvedApplication();

    fixture.idRecords.interfereWithCreate = (write) => {
      fixture.idRecords.addCard({
        applicationId: write.applicationId,
        applicationStudentId: write.studentId,
        idNumber: juan.number,
      });
      return accountStatus(juan.email, 'disabled');
    };

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(200);
    expect(response.body.record.applicationId).toBe(applicationId);
    expect(fixture.idRecords.cards).toHaveLength(1);
  });

  it('says the same thing about the student from the pre-read and from the locked read', async () => {
    // Two paths, one question. The first caller's pre-read sees a verified account and the
    // transaction, which has the row locked, sees the withdrawal that landed in between; the second
    // never looked verified at all. They must refuse with the same code and the same sentence.
    const raced = await approvedApplication();
    fixture.idRecords.interfereWithCreate = () => accountStatus(juan.email, 'disabled');
    const racedResponse = await createRecord(await adminToken(), { applicationId: raced });

    const plain = await approvedButUnverified(maria.email);
    await accountStatus(maria.email, 'disabled');
    const plainResponse = await createRecord(await adminToken(), { applicationId: plain });

    expect(racedResponse.status).toBe(plainResponse.status);
    expect(racedResponse.body.error.code).toBe(plainResponse.body.error.code);
    expect(racedResponse.body.error.message).toBe(plainResponse.body.error.message);
    expect(fixture.idRecords.cards).toHaveLength(0);
  });
});

describe('the walk-in the office filed', () => {
  /**
   * A request the counter typed end to end, for a student number the school never registered.
   *
   * Every step is the real route - file, information, both pictures, submit - because the state being
   * tested is the one the office door actually produces: an approved first-issue application whose
   * student has a roster row and no login, no account and nothing to verify. The submit is the
   * approval here, per the ruling of 2026-11-26, so no decision is pressed on the review screen.
   */
  async function approvedWalkIn(
    studentNumber = '2026-00009',
  ): Promise<{ applicationId: string; studentId: string }> {
    const token = await adminToken();

    const filed = await request(app)
      .post(`${API}/applications/office`)
      .set('Authorization', `Bearer ${token}`)
      .send({ studentNumber, firstName: 'Pedro', lastName: 'Bautista' });
    expect(filed.status).toBe(200);
    const applicationId = filed.body.application.id as string;
    const studentId = filed.body.application.studentId as string;

    expect(
      (
        await request(app)
          .patch(`${API}/applications/${applicationId}`)
          .set('Authorization', `Bearer ${token}`)
          .send(COMPLETE_INFORMATION)
      ).status,
    ).toBe(200);

    for (const [type, bytes] of [
      ['photo', jpegBuffer(220, 280)],
      ['signature', pngBuffer(260, 90)],
    ] as const) {
      expect(
        (
          await request(app)
            .post(`${API}/students/${studentId}/documents`)
            .set('Authorization', `Bearer ${token}`)
            .field('applicationId', applicationId)
            .field('type', type)
            .attach('file', bytes, { filename: `${type}.png`, contentType: 'image/png' })
        ).status,
      ).toBe(201);
    }

    const submitted = await request(app)
      .post(`${API}/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);

    // The advisor's ruling of 2026-11-26: the desk's own submission carries the verdict with it, so
    // the request reaches the card desk with no decision pressed on the review screen.
    expect(submitted.status).toBe(200);
    expect(submitted.body.application).toMatchObject({ status: 'approved', source: 'office' });

    return { applicationId, studentId };
  }

  it('cuts the card for a student who has no account to verify', async () => {
    const { applicationId, studentId } = await approvedWalkIn();

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(200);
    expect(response.body.record.status).toBe('pending_print');
    expect(response.body.record.idNumber).toBe('2026-00009');
    // The exemption is not an account the office granted: there is no row to grant anything on.
    expect(fixture.auth.accounts.filter((account) => account.studentId === studentId)).toHaveLength(
      0,
    );
    expect(fixture.idRecords.cards).toHaveLength(1);
  });

  it('exempts the stamp, not the student', async () => {
    // Same roster row, same absent account, one column different. The portal door cannot produce this
    // pair - a student with no login cannot file, let alone submit - so the row is the orphan the
    // office inherits, written by hand with the source the migration defaults it to.
    const { studentId } = await approvedWalkIn();
    const portal = fixture.applications.add({
      studentId,
      status: 'approved',
      type: 'new',
    });

    const response = await createRecord(await adminToken(), { applicationId: portal.id });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('no account');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('takes the stamp from the locked row, not from the pre-read', async () => {
    // The second reader has the last word, in both directions. The card here would be cut on the
    // strength of a column the pre-read saw and the transaction no longer does, which is the drift
    // the two readings exist to catch: an un-stamped request needs an account, whatever it said a
    // moment ago.
    const { applicationId } = await approvedWalkIn();
    fixture.idRecords.interfereWithCreate = () => {
      fixture.applications.edit(applicationId, { source: 'student' });
    };

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain('no account');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('refuses the withdrawn roster row even under the office stamp', async () => {
    // The stamp stands in for the verdict on the account, which is the only thing it can stand in
    // for: an administrator who filed the form has seen the student, but a row the registry has since
    // withdrawn is a fact about the school's record that post-dates the counter.
    const { applicationId, studentId } = await approvedWalkIn();
    fixture.auth.deleteStudent(studentId);

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_NOT_ELIGIBLE');
    expect(response.body.error.message).toContain('withdrawn');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });
});

describe('asking twice, and asking for a student who already has a card', () => {
  it('returns the card that exists on a second POST, and creates nothing', async () => {
    const applicationId = await approvedApplication();
    const token = await adminToken();

    const first = await createRecord(token, { applicationId });
    const second = await createRecord(token, { applicationId });

    expect(second.status).toBe(200);
    expect(second.body.record).toEqual(first.body.record);
    expect(fixture.idRecords.cards).toHaveLength(1);
    expect(fixture.idRecords.writes).toHaveLength(1);
  });

  it('still returns the card after the application has moved on past approved', async () => {
    const applicationId = await approvedApplication();
    const token = await adminToken();

    await createRecord(token, { applicationId });
    // The move is the one the creation itself made: the application no longer reads `approved`, so
    // the eligibility guard in front of the insert would refuse a second card cut from it. What is
    // under test is that an existing card is reported instead of that precondition being
    // re-argued - and that reporting it writes neither a second row nor a second transition.
    expect(fixture.applications.rows.find((row) => row.id === applicationId)?.status).toBe(
      'for_printing',
    );

    const response = await createRecord(token, { applicationId });

    expect(response.status).toBe(200);
    expect(response.body.record.applicationId).toBe(applicationId);
    expect(fixture.idRecords.cards).toHaveLength(1);
    expect(
      fixture.applications.history
        .forApplication(applicationId)
        .filter((entry) => entry.toStatus === 'for_printing'),
    ).toHaveLength(1);
  });

  it('refuses a second card for a student who holds a live one', async () => {
    const first = await approvedApplication();
    const created = await createRecord(await adminToken(), { applicationId: first });
    expect(created.status).toBe(200);

    // A second approved application for the same student. The routes keep one editable draft per
    // student, so the row that makes this reachable is written by hand and named here.
    const second = fixture.applications.add({
      studentId: juan.studentId,
      status: 'approved',
      type: 'new',
    });

    const response = await createRecord(await adminToken(), { applicationId: second.id });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
    expect(response.body.error.message).toContain(juan.number);
    expect(fixture.idRecords.cards).toHaveLength(1);
  });

  it('lets a student whose only card is closed have a new one', async () => {
    const applicationId = await approvedApplication();
    const card = fixture.idRecords.addCard({
      applicationId,
      applicationStudentId: juan.studentId,
    });
    fixture.idRecords.editCard(card.idRecordId, { cardStatus: 'replaced' });

    const next = fixture.applications.add({
      studentId: juan.studentId,
      status: 'approved',
      type: 'new',
    });

    const response = await createRecord(await adminToken(), { applicationId: next.id });

    expect(response.status).toBe(200);
    expect(response.body.record.applicationId).toBe(next.id);
    expect(fixture.idRecords.cards).toHaveLength(2);
  });

  it('counts the card the student holds even when its own row names them', async () => {
    // A row whose `student_id` copy is the caller's while its application belongs to somebody else:
    // exactly the corrupt card the live index blocks on, because the index reads the copy.
    const applicationId = await approvedApplication();
    const otherApplication = await approvedApplication(maria.email);
    const card = fixture.idRecords.addCard({
      applicationId: otherApplication,
      applicationStudentId: maria.studentId,
    });
    fixture.idRecords.editCard(card.idRecordId, { cardStudentId: juan.studentId });

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ID_RECORD_STUDENT_HAS_LIVE_CARD');
  });
});

describe('the constraint the database raised, named', () => {
  it('answers the application unique index with the card that won', async () => {
    const applicationId = await approvedApplication();
    const token = await adminToken();

    // Not the first card deleted and hoped for: a colleague's transaction commits in the window
    // between this one's last read and its insert, the index refuses the insert, and the caller is
    // given the card that is actually on the table.
    let winnerId = '';
    fixture.idRecords.atInsert = (write) => {
      winnerId = fixture.idRecords.addCard({
        applicationId: write.applicationId,
        applicationStudentId: write.studentId,
        idNumber: juan.number,
      }).idRecordId;
      fixture.idRecords.loseUniqueRace = 'id_records_application_unique';
    };

    const response = await createRecord(token, { applicationId });

    expect(response.status).toBe(200);
    expect(response.body.record.id).toBe(winnerId);
    expect(fixture.idRecords.cards).toHaveLength(1);
  });

  it('answers the live-card index as a lost race, with the generic code', async () => {
    const applicationId = await approvedApplication();

    fixture.idRecords.loseUniqueRace = 'id_records_one_live_per_student';
    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
  });

  it('does not reinterpret a constraint it was not told about', async () => {
    const applicationId = await approvedApplication();

    fixture.idRecords.loseUniqueRace = 'some_later_phase_unique_index';
    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('alarms when the locked application names a different student than the pre-read', async () => {
    const applicationId = await approvedApplication();

    // `id_applications.student_id` is never rewritten by any route, so the only way this row can
    // disagree with the read that named it is a writer outside the API.
    fixture.idRecords.interfereWithCreate = () => {
      fixture.applications.edit(applicationId, { studentId: maria.studentId });
    };

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(fixture.idRecords.cards).toHaveLength(0);
  });

  it('alarms when the roster row the application points at is gone', async () => {
    const applicationId = await approvedApplication();

    // The foreign key says this cannot happen; the guard is what the repository does anyway, and the
    // fake reaches it by deleting the row between the two reads.
    fixture.idRecords.interfereWithCreate = () => {
      const index = fixture.auth.students.findIndex((student) => student.id === juan.studentId);
      if (index !== -1) fixture.auth.students.splice(index, 1);
    };

    const response = await createRecord(await adminToken(), { applicationId });

    expect(response.status).toBe(500);
    expect(fixture.idRecords.cards).toHaveLength(0);
  });
});

describe('the office’s list of cards', () => {
  it('is closed to a student and open to the office', async () => {
    expect((await listRecords(await tokenFor(juan.email))).status).toBe(403);
    expect((await listRecords('not-a-token')).status).toBe(401);
    expect((await listRecords(await adminToken())).status).toBe(200);
  });

  it('shows one row per card, with the owner and the application beside it', async () => {
    const juanApplication = await approvedApplication();
    const mariaApplication = await approvedApplication(maria.email);
    const created = await createRecord(await adminToken(), { applicationId: juanApplication });
    const other = await createRecord(await adminToken(), { applicationId: mariaApplication });

    const response = await listRecords(await adminToken());

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      items: expect.any(Array),
      page: 1,
      perPage: 20,
      total: 2,
    });
    expect(response.body.totalPages).toBe(1);

    // The query orders by `created_at, id`, and two cards cut in the same millisecond are then
    // ordered by uuid - deterministic for PostgreSQL, meaningless to a caller. So the unit assertion
    // is on the set of rows and on each row's contents, never on which of two identical timestamps
    // came first; the ordering itself is the integration suite's.
    const rows = response.body.items as Record<string, unknown>[];
    expect(rows.map((row) => row.id).sort()).toEqual(
      [created.body.record.id as string, other.body.record.id as string].sort(),
    );

    const juanRow = rows.find((row) => row.id === (created.body.record.id as string));
    expect(juanRow).toMatchObject({
      studentId: juan.studentId,
      applicationId: juanApplication,
      studentNumber: juan.number,
      fullName: 'Juan Dela Cruz',
      applicationNumber: expect.any(String),
      // The creation that made this queue row moved the application with it, so the office's list
      // shows a card and the status of the paperwork beside it as they now stand, not as they were
      // when the verdict was given.
      applicationStatus: 'for_printing',
      status: 'pending_print',
      // The owner's account travels with the row so that the desk can put a mark beside the name
      // without asking a second question per row.
      accountStatus: 'verified',
    });
  });

  it('carries the account as it reads today, not as it read when the card was cut', async () => {
    const applicationId = await approvedApplication();
    await createRecord(await adminToken(), { applicationId });

    // A verdict is not frozen into the card. `unverifyAccount` is the one test hook that makes the
    // account disagree with the paperwork beneath it - no route moves a verified account back to
    // `pending` - which is exactly the state this assertion is about.
    fixture.auth.unverifyAccount(juan.studentId);

    const response = await listRecords(await adminToken());

    expect(response.status).toBe(200);
    expect(response.body.items[0]).toMatchObject({ accountStatus: 'pending' });
  });

  it('filters by status and by student, and the two together', async () => {
    const applicationId = await approvedApplication();
    const card = (await createRecord(await adminToken(), { applicationId })).body.record as {
      id: string;
    };
    const mariaApplication = await approvedApplication(maria.email);
    await createRecord(await adminToken(), { applicationId: mariaApplication });

    const released = fixture.idRecords.addCard({
      applicationId: mariaApplication,
      applicationStudentId: maria.studentId,
      cardStatus: 'released',
    });
    fixture.idRecords.removeCard(card.id);
    fixture.idRecords.addCard({
      applicationId: applicationId,
      applicationStudentId: juan.studentId,
      cardStatus: 'pending_print',
    });

    const byStatus = await listRecords(
      await adminToken(),
      '?status=released&studentId=' + maria.studentId,
    );
    expect(byStatus.status).toBe(200);
    expect(byStatus.body.total).toBe(1);
    expect(byStatus.body.items[0]).toMatchObject({ id: released.idRecordId, status: 'released' });

    const otherStudent = await listRecords(await adminToken(), `?studentId=${juan.studentId}`);
    expect(otherStudent.body.total).toBe(1);
    expect(otherStudent.body.items[0]?.id).not.toBe(released.idRecordId);

    const nobody = await listRecords(
      await adminToken(),
      '?studentId=0e3a5b4c-1f2d-4c3b-9a8b-7c6d5e4f3a2b',
    );
    expect(nobody.status).toBe(200);
    expect(nobody.body).toMatchObject({ items: [], total: 0, totalPages: 1 });
  });

  it('answers handed_over with the three statuses a hand-over leaves, and searches the row', async () => {
    const applicationId = await approvedApplication();

    // Placed rather than walked: the six states are the whole vocabulary, and the question here is
    // which three of them one word asks. `idNumber` is typed differently from the roster's number on
    // purpose, so the card-number column of the search has a case that separates it from the student
    // number - which no route can produce, since the printed number is a copy.
    for (const cardStatus of [
      'pending_print',
      'printed',
      'ready_for_release',
      'released',
      'replaced',
      'deactivated',
    ] as const) {
      fixture.idRecords.addCard({
        applicationId,
        applicationStudentId: juan.studentId,
        cardStatus,
        idNumber: `card-${cardStatus}`,
      });
    }

    const register = await listRecords(await adminToken(), '?status=handed_over');
    expect(register.status).toBe(200);
    expect(register.body.total).toBe(3);
    expect((register.body.items as { status: string }[]).map((row) => row.status).sort()).toEqual([
      'deactivated',
      'released',
      'replaced',
    ]);

    // Six rows exist, so three is the filter's answer and not an empty page's.
    expect((await listRecords(await adminToken())).body.total).toBe(6);

    const ids = async (query: string) => listRecords(await adminToken(), query);
    expect(await ids('?search=card-released')).toMatchObject({
      body: { total: 1, items: [{ status: 'released' }] },
    });
    expect((await ids(`?search=${juan.number}`)).body.total).toBe(6);
    expect((await ids('?search=Juan%20Dela')).body.total).toBe(6);
    // Read from a row rather than named here, because the request number is generated by the fake.
    const firstRow = (await ids('')).body.items[0] as { applicationNumber: string };
    expect((await ids(`?search=${firstRow.applicationNumber}`)).body.total).toBe(6);
    expect((await ids('?search=nobody-on-the-roster')).body.total).toBe(0);

    // The search narrows the register instead of replacing it: one of the three is still findable,
    // and a card the office never gave up is not findable at all.
    expect((await ids('?status=handed_over&search=card-pending_print')).body.total).toBe(0);
    expect((await ids('?status=handed_over&search=card-replaced')).body.total).toBe(1);
  });

  it('answers an unknown status and an out-of-range page size with 422', async () => {
    expect((await listRecords(await adminToken(), '?status=printed_out')).status).toBe(422);
    expect((await listRecords(await adminToken(), '?perPage=101')).status).toBe(422);
    expect((await listRecords(await adminToken(), '?page=0')).status).toBe(422);
    expect((await listRecords(await adminToken(), '?studentId=not-a-uuid')).status).toBe(422);
  });

  it('paginates without losing or repeating a card', async () => {
    const applications = [await approvedApplication(), await approvedApplication(maria.email)];
    for (const applicationId of applications) {
      await createRecord(await adminToken(), { applicationId });
    }
    // The rest of the inventory has to come from somewhere, and a hand-placed row is the honest way
    // to fill a page: the closed statuses have no writer in any implemented phase.
    for (let index = 0; index < 3; index += 1) {
      fixture.idRecords.addCard({
        applicationId: applications[0]!,
        applicationStudentId: index % 2 === 0 ? juan.studentId : maria.studentId,
        cardStatus: 'deactivated',
      });
    }

    const pageOne = await listRecords(await adminToken(), '?perPage=2&page=1');
    const pageTwo = await listRecords(await adminToken(), '?perPage=2&page=2');
    const beyond = await listRecords(await adminToken(), '?perPage=2&page=4');

    expect(pageOne.body).toMatchObject({ total: 5, totalPages: 3, perPage: 2, page: 1 });
    expect(pageOne.body.items).toHaveLength(2);
    expect(pageTwo.body.items).toHaveLength(2);
    expect(beyond.body).toMatchObject({ items: [], page: 4 });

    const seen = [...pageOne.body.items, ...pageTwo.body.items, ...beyond.body.items] as {
      id: string;
    }[];
    expect(new Set(seen.map((row) => row.id)).size).toBe(4);
  });

  it('names the credential a holder is wearing, and nothing more of it', async () => {
    const applicationId = await approvedApplication();
    const card = (await createRecord(await adminToken(), { applicationId })).body.record as {
      id: string;
    };
    const tagged = await tagStudent(juan.email);

    const response = await listRecords(await adminToken());

    expect(response.status).toBe(200);
    expect(rowById(response.body, card.id)).toMatchObject({
      studentId: juan.studentId,
      rfidAssignmentId: tagged.assignmentId,
    });
    // The join carries the assignment's id and no part of the UID: a card surface that showed the
    // number - whole, as the register has shown it since 2026-11-24, or masked before then - would be
    // publishing the register's own display rule from a screen that was never given the column.
    expect(JSON.stringify(response.body)).not.toContain(tagged.uid);
    expect(JSON.stringify(response.body)).not.toContain(
      (tagged.uid.match(/.{2}/gu) ?? []).join('-'),
    );
    expect(JSON.stringify(response.body)).not.toContain('uidDisplay');
  });

  it('answers the question the register asks about the holder, and follows the ledger', async () => {
    const juanCard = (
      await createRecord(await adminToken(), { applicationId: await approvedApplication() })
    ).body.record as { id: string };
    const mariaCard = (
      await createRecord(await adminToken(), {
        applicationId: await approvedApplication(maria.email),
      })
    ).body.record as { id: string };
    const tagged = await tagStudent(juan.email);

    // Absent means not asked, which is what the release shelf and the ID Requests desk want: a tagged
    // card is still their work, and only its label changes.
    const both = await listRecords(await adminToken());
    expect(both.body).toMatchObject({ total: 2 });

    const untagged = await listRecords(await adminToken(), '?rfid=untagged');
    expect(untagged.body).toMatchObject({ total: 1 });
    expect(rowById(untagged.body, mariaCard.id)).toMatchObject({ rfidAssignmentId: null });
    expect(rowById(untagged.body, juanCard.id)).toBeUndefined();

    const taggedOnly = await listRecords(await adminToken(), '?rfid=tagged');
    expect(taggedOnly.body).toMatchObject({ total: 1 });
    expect(rowById(taggedOnly.body, juanCard.id)).toMatchObject({
      rfidAssignmentId: tagged.assignmentId,
    });

    // The answer is about the person, not the plastic: a retired credential leaves the holder wearing
    // nothing, and the rows the register hid come back to it. Both cards reappear because Maria's
    // holder never had one and Juan's now has none either.
    expect((await postAsAdmin(`/rfid-assignments/${tagged.assignmentId}/retire`)).status).toBe(200);

    const afterRetire = await listRecords(await adminToken(), '?rfid=untagged');
    expect(afterRetire.body).toMatchObject({ total: 2 });
    expect((await listRecords(await adminToken(), '?rfid=tagged')).body).toMatchObject({
      total: 0,
      items: [],
    });
  });

  it('refuses a credential filter that is neither of the two words it knows', async () => {
    expect((await listRecords(await adminToken(), '?rfid=yes')).status).toBe(422);
    expect((await listRecords(await adminToken(), '?rfid=')).status).toBe(422);
  });
});

describe('the requests waiting to be printed', () => {
  it('is closed to a student and open to the office', async () => {
    expect((await getWaiting(await tokenFor(juan.email))).status).toBe(403);
    expect((await getWaiting('not-a-token')).status).toBe(401);
    expect((await getWaiting(await adminToken())).status).toBe(200);
  });

  it('lists an approved request, keeps it while its card waits for the printer, and drops it once printed', async () => {
    const applicationId = await approvedApplication();

    const before = await getWaiting(await adminToken());
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ total: 1, totalPages: 1, page: 1, perPage: 20 });

    const row = before.body.items[0] as Record<string, unknown>;
    expect(row).toMatchObject({
      applicationId,
      applicationNumber: expect.any(String),
      source: 'student',
      submittedAt: expect.any(String),
      student: {
        id: juan.studentId,
        studentNumber: juan.number,
        firstName: 'Juan',
        lastName: 'Dela Cruz',
        accountStatus: 'verified',
      },
    });

    // Cutting the card moves the application out of `approved` but leaves the desk owing paper: the
    // request stays listed, because a re-pressed Prepare is answered by `already_created` and returns
    // this very card. Ruled on 2026-11-23 over the earlier hand-off reading - a desk whose printer
    // jammed had cut a card it could no longer find.
    const created = await createRecord(await adminToken(), { applicationId });
    expect(created.status).toBe(200);

    const between = await getWaiting(await adminToken());
    expect(between.body).toMatchObject({ total: 1 });
    expect(between.body.items[0]).toMatchObject({ applicationId });

    // Printing is what ends the request's business here. The card's next step - ready, release -
    // belongs to the screens that own a card, and the desk has no button for it.
    const printed = await printRecord(await adminToken(), created.body.record.id as string);
    expect(printed.status).toBe(200);

    const after = await getWaiting(await adminToken());
    expect(after.body).toMatchObject({ total: 0, items: [] });
  });

  it('keeps a submitted-but-not-judged request off the list until the verdict arrives', async () => {
    await submittedApplication();

    expect((await getWaiting(await adminToken())).body).toMatchObject({ total: 0, items: [] });
  });

  it('hides a request the office put in Recently Deleted', async () => {
    const applicationId = await approvedApplication();
    expect(
      (
        await request(app)
          .delete(`${API}/applications/${applicationId}`)
          .set('Authorization', `Bearer ${await adminToken()}`)
      ).status,
    ).toBe(200);

    expect((await getWaiting(await adminToken())).body).toMatchObject({ total: 0, items: [] });
  });

  it('keeps a request whose student already holds a live card off the list', async () => {
    const first = await approvedApplication();
    const created = await createRecord(await adminToken(), { applicationId: first });
    expect(created.status).toBe(200);

    // A second approved request for the same student, written by hand because the routes keep one
    // editable draft per student. It carries a real `submittedAt` the way a submitted request does -
    // the read skips a row with none, since an unsubmitted application is not a thing to print.
    fixture.applications.add({
      studentId: juan.studentId,
      status: 'approved',
      type: 'new',
      submittedAt: new Date(),
    });

    const response = await getWaiting(await adminToken());

    // The request that owns the card is listed; the other is gone rather than flagged.
    // `POST /id-records` answers it with `student_has_live_card`, so the desk would be shown a row
    // whose button the server refuses. The card's own request survives that clause - a live card may
    // not hide the paperwork that produced it, which is the row the desk still has to print.
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ total: 1 });
    expect(response.body.items[0]).toMatchObject({ applicationId: first });

    // And once that card is printed, neither row is on the desk: the first has no paper left to cut,
    // and the second still cannot have one cut.
    expect((await printRecord(await adminToken(), created.body.record.id as string)).status).toBe(
      200,
    );

    expect((await getWaiting(await adminToken())).body).toMatchObject({ total: 0, items: [] });
  });

  it('narrows the page to the number, the name or the request typed into the desk', async () => {
    const juanApplication = await approvedApplication();
    const mariaApplication = await approvedApplication(maria.email);
    const token = await adminToken();

    // Both students are waiting, and one box finds one of them. This is the desk's only way onto a
    // request, so the search has to reach what the row prints - not one column the office cannot read.
    expect((await getWaiting(token)).body).toMatchObject({ total: 2 });

    const byNumber = await getWaiting(token, `?search=${juan.number}`);
    expect(byNumber.status).toBe(200);
    expect(byNumber.body).toMatchObject({ total: 1 });
    expect(byNumber.body.items[0]).toMatchObject({
      applicationId: juanApplication,
      student: { studentNumber: juan.number },
    });

    const byName = await getWaiting(token, '?search=maria');
    expect(byName.body).toMatchObject({ total: 1 });
    expect(byName.body.items[0]).toMatchObject({ applicationId: mariaApplication });

    // Nobody, rather than everybody: a search that matches nothing has to say so, or the desk reads
    // its own filter as an empty work list and moves on.
    expect((await getWaiting(token, '?search=2099-00001')).body).toMatchObject({
      total: 0,
      items: [],
    });

    // An empty box is no query at all, which the frontend keeps true by not sending one.
    expect((await getWaiting(token, '?search=')).status).toBe(422);
  });

  it('answers an out-of-range page and page size with 422', async () => {
    expect((await getWaiting(await adminToken(), '?page=0')).status).toBe(422);
    expect((await getWaiting(await adminToken(), '?perPage=101')).status).toBe(422);
  });
});

describe('the student’s own account of their identity', () => {
  it('is the signed-in student’s, and nobody else’s', async () => {
    const juanApplication = await approvedApplication();
    const mariaApplication = await approvedApplication(maria.email);
    const juanCard = (await createRecord(await adminToken(), { applicationId: juanApplication }))
      .body.record as { id: string };
    const mariaCard = await createRecord(await adminToken(), { applicationId: mariaApplication });

    const response = await readMe(await tokenFor(juan.email));

    expect(response.status).toBe(200);
    expect(response.body.student).toMatchObject({
      id: juan.studentId,
      studentNumber: juan.number,
      fullName: 'Juan Dela Cruz',
    });
    expect(response.body.applications).toHaveLength(1);
    expect(response.body.applications[0]).toMatchObject({
      id: juanApplication,
      // Not `approved`: the card cut from it moved the application to the printing desk, and `/me`
      // reports the row as it now reads rather than the verdict the student last saw.
      status: 'for_printing',
      type: 'new',
    });
    expect(response.body.idRecords).toHaveLength(1);
    expect(response.body.liveIdRecord).toMatchObject({ id: juanCard.id, status: 'pending_print' });

    // Neither the other student's card nor their roster row appears anywhere in the answer.
    const wire = JSON.stringify(response.body);
    expect(wire).not.toContain(mariaCard.body.record.id as string);
    expect(wire).not.toContain(maria.studentId);
    expect(wire).not.toContain(maria.number);
  });

  it('carries no administrative-only field', async () => {
    const applicationId = await approvedApplication();
    await createRecord(await adminToken(), { applicationId });

    const wire = JSON.stringify((await readMe(await tokenFor(juan.email))).body);

    // The reviewer's user id, the per-item verdicts and the storage keys are all deliberately absent
    // from this surface; `GET /applications/:id` is where a student reads the remark they were sent
    // back for, and that answer is already scoped by ownership.
    for (const field of [
      'reviewedBy',
      'decisionReason',
      'photoReviewStatus',
      'signatureReviewStatus',
      'infoReviewStatus',
      'storageKey',
      'sha256',
      'readiness',
      'missingItems',
    ]) {
      expect(wire, field).not.toContain(field);
    }
  });

  it('answers a student with nothing yet with empty lists rather than a 404', async () => {
    const response = await readMe(await tokenFor(maria.email));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      student: { id: maria.studentId, studentNumber: maria.number },
      applications: [],
      idRecords: [],
      liveIdRecord: null,
    });
  });

  it('refuses an administrator and an anonymous caller', async () => {
    expect((await readMe(await adminToken())).status).toBe(403);
    expect((await readMe('not-a-token')).status).toBe(401);
  });

  it('shows the card history, and the live one separately', async () => {
    const applicationId = await approvedApplication();
    const created = await createRecord(await adminToken(), { applicationId });
    const issuedId = created.body.record.id as string;

    // `released` and `replaced` have no writer in any implemented phase, so the statuses are
    // supplied here while the ordering and the empty live slot are what the surface has to get right.
    fixture.idRecords.editCard(issuedId, { cardStatus: 'released' });
    const nextApplication = fixture.applications.add({
      studentId: juan.studentId,
      status: 'approved',
      type: 'new',
    });
    fixture.idRecords.addCard({
      applicationId: nextApplication.id,
      applicationStudentId: juan.studentId,
      cardStatus: 'pending_print',
      createdAt: new Date(Date.now() + 1_000),
    });

    const response = await readMe(await tokenFor(juan.email));

    expect(response.body.idRecords).toHaveLength(2);
    expect(response.body.idRecords.map((row: { id: string }) => row.id)).toEqual([
      expect.any(String),
      issuedId,
    ]);
    expect(response.body.liveIdRecord).not.toMatchObject({ id: issuedId });
    expect(response.body.applications).toHaveLength(2);
  });

  it('does not show a card that only claims the student while its application is somebody else’s', async () => {
    const juanApplication = await approvedApplication();
    const mariaApplication = await approvedApplication(maria.email);
    const card = fixture.idRecords.addCard({
      applicationId: mariaApplication,
      applicationStudentId: maria.studentId,
      cardStatus: 'released',
    });
    fixture.idRecords.editCard(card.idRecordId, { cardStudentId: juan.studentId });

    const juanMe = await readMe(await tokenFor(juan.email));
    const mariaMe = await readMe(await tokenFor(maria.email));

    expect(juanMe.body.idRecords).toHaveLength(0);
    expect(juanMe.body.liveIdRecord).toBeNull();
    // Juan is not a student with nothing to show, which is what would make the two lines above
    // trivially true: he owns an approved application, and the card naming him is still not his.
    expect(juanMe.body.applications.map((row: { id: string }) => row.id)).toEqual([
      juanApplication,
    ]);

    // Maria's answer names the application she owns; the card's own copy is not what decides.
    expect(mariaMe.body.idRecords).toHaveLength(1);
    expect(mariaMe.body.liveIdRecord).toMatchObject({ applicationId: mariaApplication });
  });

  it('names nobody but the caller: the token is the only scope the route reads', async () => {
    // `/me` has no id in its path and no query schema, so the only way another student could enter
    // this read is through a parameter the service happened to honour. Nothing does.
    const juanApplication = await approvedApplication();
    const juanCard = await createRecord(await adminToken(), { applicationId: juanApplication });
    expect(juanCard.status).toBe(200);

    const response = await request(app)
      .get(
        `${API}/me?studentId=${juan.studentId}&id=${juan.studentId}&idRecordId=${juanCard.body.record.id}`,
      )
      .set('Authorization', `Bearer ${await tokenFor(maria.email)}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      student: { id: maria.studentId, studentNumber: maria.number },
      applications: [],
      idRecords: [],
      liveIdRecord: null,
    });

    const wire = JSON.stringify(response.body);
    expect(wire).not.toContain(juanCard.body.record.id as string);
    expect(wire).not.toContain(juan.studentId);
    expect(wire).not.toContain(juan.number);
  });
});
