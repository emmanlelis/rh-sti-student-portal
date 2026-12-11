import { stat } from 'node:fs/promises';

import type { Express } from 'express';
import type { Knex } from 'knex';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/http/errors.js';
import { sqlErrorCode, storagePathFor, testKnex } from './support/db.js';
import {
  API,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
} from './support/live-app.js';
import {
  createEligibleReplacementFixture,
  createReleasedCardFixture,
  issueReplacementRequest,
  submitApplication,
  withdrawReplacementRequest,
} from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * DEL - the office's delete button, the folder it goes to, and the purge behind it, against PostgreSQL.
 *
 * `backend/test/request-deletion-http.test.ts` runs the same routes on fakes whose deletion is a
 * `Map` entry and whose purge is a `splice`. Four things only exist here:
 *
 * - **the mark is on the row, and the lists are the real ones.** `deleted_at` is a column of
 *   `id_applications`, and the surfaces that hide it are separate queries with a `whereNull` in them.
 *   A fake can only show that the fake filtered; the queue, the dashboard tile, the student's own page
 *   and the folder are proved against the rows the operator sees.
 * - **the purge's door is the trigger's.** The history is deleted by an explicit statement under a
 *   `SET LOCAL` ticket. The refusal that rule exists to keep out - a bare `DELETE` on a decision
 *   somebody signed, and the same `DELETE` aimed at a request the ticket does not name - is a rule
 *   PostgreSQL enforces and no test double can.
 * - **the bytes go.** The photograph is a file whose path is a column, and the column is removed by a
 *   cascade this suite never writes by hand.
 * - **the refusals are the service's, not the driver's.** A request whose card was superseded, and one
 *   carrying an unresolved replacement, are refused by the reads the purge takes. A build that skipped
 *   those reads would be refused by `id_records` instead, with 23503 and no sentence. Both prove
 *   something; only the first is what the office is told - and only the second says whether the ticket
 *   was actually held.
 * - **the cascade is real.** A card, its print log, the filing that names it and the request that
 *   issued it are removed by ordered `DELETE` statements under two transaction-local tickets, and the
 *   bytes go after the commit. On a fake this is a `splice` and a `Map`.
 *
 * `resetTestData` truncates and empties the storage directory before every test, so each one seeds its
 * own student and its own administrator.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to purge requests against "${name}".`);
  }
});

type Admin = Awaited<ReturnType<typeof seedAdmin>>;

/** A verified student, an administrator, and the submitted request between them. */
async function submitted(): Promise<{
  student: Awaited<ReturnType<typeof registerStudent>>;
  admin: Admin;
  applicationId: string;
  applicationNumber: string;
}> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  await verifyStudent(app, admin.token, student.studentId);

  const draft = await openDraft(app, student.token);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90), {
    contentType: 'image/png',
  });
  await submitApplication(app, student.token, draft.id);

  return {
    student,
    admin,
    applicationId: draft.id,
    applicationNumber: draft.applicationNumber,
  };
}

function asAdmin(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

function remove(applicationId: string, token: string) {
  return request(app).delete(`${API}/applications/${applicationId}`).set(asAdmin(token));
}

function restore(applicationId: string, token: string) {
  return request(app).post(`${API}/applications/${applicationId}/restore`).set(asAdmin(token));
}

function purge(applicationId: string, token: string) {
  return request(app).delete(`${API}/applications/${applicationId}/purge`).set(asAdmin(token));
}

async function row(applicationId: string): Promise<Record<string, unknown> | undefined> {
  return testKnex('id_applications').where({ id: applicationId }).first();
}

async function countOf(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const [result] = await testKnex(table).where(where).count('id as count');
  return Number((result as { count: string | number }).count);
}

async function existsOnDisk(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Run statements on one connection, inside a transaction this harness always rolls back.
 *
 * The rollback is the point: the statements below include a `DELETE` on the history that is *expected
 * to succeed*, and a probe that leaves the row gone would take the next assertion's subject with it.
 * Each call gets its own transaction, because a refused statement aborts everything after it in the
 * same one - which is exactly what the two statements of the id-bound ticket test need kept apart.
 *
 * The return value is the refused statement's SQLSTATE, or `undefined` when PostgreSQL let it through.
 */
async function inTransaction(
  run: (trx: Knex.Transaction) => Promise<unknown>,
): Promise<string | undefined> {
  const trx = await testKnex.transaction();
  try {
    await run(trx);
    return undefined;
  } catch (error) {
    return sqlErrorCode(error);
  } finally {
    await trx.rollback();
  }
}

/** The purge ticket, held by the transaction the caller is already inside. */
function ticketFor(trx: Knex.Transaction, applicationId: string): Promise<unknown> {
  return trx.raw("select set_config('app.purge_of', ?, true)", [applicationId]);
}

function deleteHistory(trx: Knex.Transaction, applicationId: string): Promise<unknown> {
  return trx('application_status_history').where({ application_id: applicationId }).del();
}

describe('the mark, on the row', () => {
  it('takes the request out of every list and leaves the row where it is', async () => {
    const { admin, student, applicationId } = await submitted();

    expect((await remove(applicationId, admin.token)).status).toBe(200);

    const marked = await row(applicationId);
    expect(marked).toBeDefined();
    expect(marked?.deleted_at).toBeInstanceOf(Date);
    expect(String(marked?.deleted_by)).toBe(admin.id);

    const queue = await request(app).get(`${API}/review/queue`).set(asAdmin(admin.token));
    expect(queue.body.total).toBe(0);

    const mine = await request(app).get(`${API}/applications`).set(asAdmin(student.token));
    expect(mine.body.items).toHaveLength(0);

    const detail = await request(app)
      .get(`${API}/applications/${applicationId}`)
      .set(asAdmin(student.token));
    expect(detail.status).toBe(404);

    const statistics = await request(app)
      .get(`${API}/dashboard/statistics`)
      .set(asAdmin(admin.token));
    expect(statistics.body.applications.total).toBe(0);
  });

  it('lists the request in the folder, named and attributed', async () => {
    const { admin, student, applicationId, applicationNumber } = await submitted();
    await remove(applicationId, admin.token);

    const list = await request(app).get(`${API}/applications/deleted`).set(asAdmin(admin.token));

    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0]).toMatchObject({
      applicationId,
      applicationNumber,
      studentNumber: student.studentNumber,
      fullName: 'Juan Dela Cruz',
      status: 'submitted',
      deletedByFullName: 'R. Registrar',
      hasCard: false,
      hasSuccessor: false,
      hasOpenReplacement: false,
    });
    expect(Number.isNaN(Date.parse(String(list.body.items[0].deletedAt)))).toBe(false);
  });

  it('puts the request back and clears both marks', async () => {
    const { admin, applicationId } = await submitted();
    await remove(applicationId, admin.token);

    const response = await restore(applicationId, admin.token);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ applicationId, state: 'restored' });

    const cleared = await row(applicationId);
    expect(cleared?.deleted_at).toBeNull();
    // The restorer is not "who deleted it" - the attribution documented the mistake, and goes with it.
    expect(cleared?.deleted_by).toBeNull();

    const queue = await request(app).get(`${API}/review/queue`).set(asAdmin(admin.token));
    expect(queue.body.total).toBe(1);

    const list = await request(app).get(`${API}/applications/deleted`).set(asAdmin(admin.token));
    expect(list.body.total).toBe(0);
  });

  it('lets the student file a new request while the old one waits in the folder', async () => {
    const { admin, student, applicationId } = await submitted();
    await remove(applicationId, admin.token);

    const fresh = await request(app)
      .post(`${API}/applications`)
      .set(asAdmin(student.token))
      .send({});

    expect(fresh.status).toBe(200);
    expect(fresh.body.application.id).not.toBe(applicationId);
    expect(fresh.body.application.status).toBe('draft');
  });
});

describe('the purge', () => {
  it('removes the request, its decision, its document rows and its bytes', async () => {
    const { admin, applicationId } = await submitted();
    await remove(applicationId, admin.token);

    const documents = await testKnex('student_documents')
      .where({ application_id: applicationId })
      .select('id', 'document_type');
    const files = documents.map((document) =>
      storagePathFor(String(document.id), document.document_type === 'photo' ? 'jpg' : 'png'),
    );

    expect(await countOf('application_status_history', { application_id: applicationId })).toBe(1);
    expect(files).toHaveLength(2);
    for (const file of files) expect(await existsOnDisk(file)).toBe(true);

    const response = await purge(applicationId, admin.token);
    expect(response.status).toBe(200);
    expect(response.body.purged).toBe(true);

    expect(await row(applicationId)).toBeUndefined();
    expect(await countOf('application_status_history', { application_id: applicationId })).toBe(0);
    expect(await countOf('student_documents', { application_id: applicationId })).toBe(0);
    for (const file of files) expect(await existsOnDisk(file)).toBe(false);
  });

  it('refuses a request that was never deleted, and keeps the row', async () => {
    const { admin, applicationId } = await submitted();

    const response = await purge(applicationId, admin.token);

    expect(response.status).toBe(409);
    expect(response.body.error.message).toMatch(/Delete this request first/u);
    expect(await row(applicationId)).toBeDefined();
    expect(await countOf('application_status_history', { application_id: applicationId })).toBe(1);
    expect(await countOf('student_documents', { application_id: applicationId })).toBe(2);
  });

  it('takes the card issued from the request, its print log and the ledger with it', async () => {
    // The owner's ruling: "erase all traces" reaches the plastic, not only the paperwork. What this
    // suite proves that no fake can is that the card's own cascade holds - the print event goes under
    // the ticket, the card goes before the request that names it, and the row that referenced the
    // request goes with whichever of them it pointed at.
    const fixture = await createReleasedCardFixture(app);
    await remove(fixture.oldApplicationId, fixture.admin.token);

    const printed = await countOf('id_print_events', { id_record_id: fixture.recordId });
    expect(printed).toBeGreaterThan(0);

    const list = await request(app)
      .get(`${API}/applications/deleted`)
      .set(asAdmin(fixture.admin.token));
    expect(list.body.items[0]).toMatchObject({
      hasCard: true,
      hasSuccessor: false,
      hasOpenReplacement: false,
    });

    const response = await purge(fixture.oldApplicationId, fixture.admin.token);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ purged: true, cardErased: true });

    expect(await row(fixture.oldApplicationId)).toBeUndefined();
    expect(await countOf('id_records', { id: fixture.recordId })).toBe(0);
    expect(await countOf('id_print_events', { id_record_id: fixture.recordId })).toBe(0);
    expect(await countOf('replacement_requests', { id_record_id: fixture.recordId })).toBe(0);
  });

  it('refuses while a replacement is open on the request a card was cut from', async () => {
    // Stage A leaves the filing `open` and the card untouched. The purge would erase the ledger row
    // that rejection or withdrawal acts on, so the refusal comes first and the folder says why before
    // the click - the note is the same sentence the 409 carries.
    const fixture = await createEligibleReplacementFixture(app);
    await remove(fixture.oldApplicationId, fixture.admin.token);

    const list = await request(app)
      .get(`${API}/applications/deleted`)
      .set(asAdmin(fixture.admin.token));
    expect(list.body.items[0]).toMatchObject({
      hasCard: true,
      hasSuccessor: false,
      hasOpenReplacement: true,
    });

    const response = await purge(fixture.oldApplicationId, fixture.admin.token);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.requestHasOpenReplacement);
    expect(await row(fixture.oldApplicationId)).toBeDefined();
    expect(await countOf('id_records', { id: fixture.recordId })).toBe(1);
    expect(await countOf('replacement_requests', { id: fixture.requestId })).toBe(1);
  });

  it('refuses the application a still-open replacement created', async () => {
    // The other half of the same filing: `A_new` carries no card, so only the ledger names it, and
    // erasing it would leave the request it was filed for pointing at an application that is gone.
    const fixture = await createEligibleReplacementFixture(app);
    await remove(fixture.newApplicationId, fixture.admin.token);

    const list = await request(app)
      .get(`${API}/applications/deleted`)
      .set(asAdmin(fixture.admin.token));
    expect(list.body.items[0]).toMatchObject({ hasCard: false, hasOpenReplacement: true });

    const response = await purge(fixture.newApplicationId, fixture.admin.token);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ERROR_CODES.requestHasOpenReplacement);
    expect(await row(fixture.newApplicationId)).toBeDefined();
    expect(await countOf('replacement_requests', { id: fixture.requestId })).toBe(1);
  });

  it('purges a request whose replacement was withdrawn, with the closed filing', async () => {
    // The refusal is about the work, not the row: once the student ends the filing, the ledger records
    // a decision that has been made, and the erase takes that statement with the request it describes.
    const fixture = await createEligibleReplacementFixture(app);
    await withdrawReplacementRequest(app, fixture.student.token, fixture.requestId);
    await remove(fixture.oldApplicationId, fixture.admin.token);

    const response = await purge(fixture.oldApplicationId, fixture.admin.token);

    expect(response.status).toBe(200);
    expect(response.body.cardErased).toBe(true);
    expect(await countOf('replacement_requests', { id: fixture.requestId })).toBe(0);
    expect(await countOf('id_records', { id: fixture.recordId })).toBe(0);
    // The application Stage A created is a request of its own, and outlives the statement about it.
    expect(await row(fixture.newApplicationId)).toBeDefined();
  });

  it('refuses where the card was itself replaced, then yields once the newer request goes', async () => {
    // Issuance is the state the cascade cannot pass through: the successor is another request's
    // plastic, and `replaced_from_record_id ... ON DELETE RESTRICT` is the database saying so. The
    // second half of this test is the point of the first - the refusal names a move, and making it
    // (purge the newer request, which carries the successor card) frees the older one.
    const fixture = await createEligibleReplacementFixture(app);
    // Issuance is refused until the office has judged the request it is cutting a card for, so
    // `A_new` is walked to `approved` through the same two routes every other issuance suite uses.
    await submitApplication(app, fixture.student.token, fixture.newApplicationId);
    const decided = await request(app)
      .post(`${API}/applications/${fixture.newApplicationId}/decision`)
      .set(asAdmin(fixture.admin.token))
      .send({ decision: 'approve' });
    expect(decided.status).toBe(200);

    const issued = await issueReplacementRequest(app, fixture.admin.token, fixture.requestId);
    expect(issued.status).toBe(200);
    const newRecordId = String(issued.body.record?.id);

    await remove(fixture.oldApplicationId, fixture.admin.token);

    const list = await request(app)
      .get(`${API}/applications/deleted`)
      .set(asAdmin(fixture.admin.token));
    expect(list.body.items[0]).toMatchObject({ hasCard: true, hasSuccessor: true });

    const refused = await purge(fixture.oldApplicationId, fixture.admin.token);

    expect(refused.status).toBe(409);
    // The service's sentence, not the driver's 23503: the read runs before the DELETE that would fail.
    expect(refused.body.error.code).toBe(ERROR_CODES.requestHasSuccessor);
    expect(await row(fixture.oldApplicationId)).toBeDefined();
    expect(await countOf('id_records', { id: fixture.recordId })).toBe(1);

    // The successor card rides on the application Stage A created, so `A_new` is the request the
    // office is told to purge first - and doing that is what frees this one.
    await remove(fixture.newApplicationId, fixture.admin.token);
    expect((await purge(fixture.newApplicationId, fixture.admin.token)).status).toBe(200);

    const finallyGone = await purge(fixture.oldApplicationId, fixture.admin.token);

    expect(finallyGone.status).toBe(200);
    expect(finallyGone.body.cardErased).toBe(true);
    expect(await row(fixture.oldApplicationId)).toBeUndefined();
    expect(await countOf('id_records', { id: fixture.recordId })).toBe(0);
    expect(await countOf('id_records', { id: newRecordId })).toBe(0);
  });

  it('keeps the card printable after its paperwork is set aside', async () => {
    // The ruling behind the unfiltered card reads: a piece of plastic the office has already cut does
    // not become un-printed because somebody deleted the request that asked for it. `pending_print` is
    // the one stage a printer still takes - a `released` card is refused for its own reason.
    const fixture = await createReleasedCardFixture(app, { cardStage: 'pending_print' });
    await remove(fixture.oldApplicationId, fixture.admin.token);

    const cards = await request(app)
      .get(`${API}/id-records?studentId=${fixture.studentId}`)
      .set(asAdmin(fixture.admin.token));

    expect(cards.status).toBe(200);
    expect(JSON.stringify(cards.body)).toContain(fixture.recordId);

    const printed = await request(app)
      .post(`${API}/id-records/${fixture.recordId}/print`)
      .set(asAdmin(fixture.admin.token))
      .send({ result: 'printed_ok' });
    expect(printed.status).toBe(200);
  });
});

describe('the append-only rule, and the one door in it', () => {
  it('refuses a bare DELETE on a decision, and lets the purge make it', async () => {
    const { admin, applicationId } = await submitted();
    await remove(applicationId, admin.token);

    // 23514: the trigger raises `check_violation`, the code the guard has always used.
    expect(await inTransaction((trx) => deleteHistory(trx, applicationId))).toBe('23514');
    expect(await countOf('application_status_history', { application_id: applicationId })).toBe(1);

    expect(
      await inTransaction(async (trx) => {
        await ticketFor(trx, applicationId);
        await deleteHistory(trx, applicationId);
      }),
    ).toBeUndefined();
  });

  it('binds the ticket to one request, and refuses every other one', async () => {
    const first = await submitted();
    const second = await submitted();

    // The ticket for the second, spent on the first: a purge transaction that wandered into another
    // request's decisions would be destroying evidence it was never given leave to touch.
    expect(
      await inTransaction(async (trx) => {
        await ticketFor(trx, second.applicationId);
        await deleteHistory(trx, first.applicationId);
      }),
    ).toBe('23514');

    expect(
      await inTransaction(async (trx) => {
        await ticketFor(trx, second.applicationId);
        await deleteHistory(trx, second.applicationId);
      }),
    ).toBeUndefined();

    expect(await countOf('application_status_history')).toBe(2);
  });

  it('refuses an UPDATE even with a ticket in hand', async () => {
    const { applicationId } = await submitted();

    expect(
      await inTransaction(async (trx) => {
        await ticketFor(trx, applicationId);
        await trx('application_status_history')
          .where({ application_id: applicationId })
          .update({ reason: 'rewritten' });
      }),
    ).toBe('23514');
  });

  it('loses the ticket when the transaction does', async () => {
    const { applicationId } = await submitted();

    await inTransaction(async (trx) => {
      await ticketFor(trx, applicationId);
      const held = await trx.raw<{ rows: { ticket: string | null }[] }>(
        "SELECT current_setting('app.purge_of', true) AS ticket",
      );
      expect(String(held.rows[0]?.ticket)).toBe(applicationId);
    });

    // `is_local`, so the value died with the rollback. A ticket that outlived its transaction would sit
    // on a pooled connection and answer for whichever request drew that connection next.
    const after = await testKnex.raw<{ rows: { ticket: string | null }[] }>(
      "SELECT current_setting('app.purge_of', true) AS ticket",
    );
    expect(after.rows[0]?.ticket ?? '').toBe('');

    expect(await inTransaction((trx) => deleteHistory(trx, applicationId))).toBe('23514');
  });

  it('still lets a referential action through, as it always has', async () => {
    // `changed_by ... ON DELETE SET NULL`: deleting the administrator who approved the request
    // rewrites the decision row, and the exemption at `pg_trigger_depth() > 1` is what allows it.
    const { applicationId } = await submitted();
    const decider = await seedAdmin(app);

    const approved = await request(app)
      .post(`${API}/applications/${applicationId}/decision`)
      .set(asAdmin(decider.token))
      .send({ decision: 'approve' });
    expect(approved.status).toBe(200);

    const decision = await testKnex('application_status_history')
      .where({ application_id: applicationId, changed_by: decider.id })
      .select('id')
      .first<{ id: string }>();
    expect(decision, 'the approval left no history row for its administrator').toBeDefined();

    await testKnex('users').where({ id: decider.id }).del();

    const after = await testKnex('application_status_history')
      .where({ id: decision?.id ?? '' })
      .select('changed_by')
      .first<{ changed_by: string | null }>();
    expect(after?.changed_by).toBeNull();
  });
});

describe('the folder is the office’s, not the student’s', () => {
  it('answers 403 to a student and 401 to nobody', async () => {
    const { admin, student, applicationId } = await submitted();
    await remove(applicationId, admin.token);

    const surfaces = [
      { method: 'get' as const, path: '/applications/deleted' },
      { method: 'post' as const, path: `/applications/${applicationId}/restore` },
      { method: 'delete' as const, path: `/applications/${applicationId}` },
      { method: 'delete' as const, path: `/applications/${applicationId}/purge` },
    ];

    for (const surface of surfaces) {
      const call = request(app)[surface.method](`${API}${surface.path}`);
      expect((await call.set(asAdmin(student.token))).status).toBe(403);
      expect((await request(app)[surface.method](`${API}${surface.path}`)).status).toBe(401);
    }
  });

  it('leaves the row alone when the student aims at it', async () => {
    const { student, applicationId } = await submitted();

    expect((await remove(applicationId, student.token)).status).toBe(403);
    expect((await row(applicationId))?.deleted_at ?? null).toBeNull();
  });
});
