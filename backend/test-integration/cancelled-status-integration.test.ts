import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { sqlErrorCode, testKnex } from './support/db.js';
import {
  API,
  makeLiveApp,
  openDraft,
  registerStudent,
  upload,
  verifyStudentAccount,
} from './support/live-app.js';

/**
 * The live half of the `cancelled` contract.
 *
 * `backend/test/cancelled-status-schema-contract.test.ts` reads the widening migration as text.
 * This file asks PostgreSQL, on `rh_sti_id_test`, three things the text cannot answer: that the
 * widened vocabulary CHECK really accepts the new value, that a never-submitted application can
 * now be ended without a fabricated timestamp, and that the ledger's restore CHECK still refuses
 * to promise a restoration to `cancelled`.
 *
 * The middle block is Group 2's edit. Group 1 wrote it as a *finding* - `transitions.ts` said a
 * student may walk away from a draft while `id_applications_submitted_needs_timestamp` said an
 * application cannot hold any status but `draft` without a `submitted_at` - and the withdrawal
 * group was handed a measured collision instead of a guess. It chose to widen the CHECK rather
 * than invent a submission time, so those two cases now assert the other direction, and the two
 * cases that keep the widening honest (an empty draft, and a status that must have been submitted
 * to be reached) are what stop the change from reading as a relaxation.
 */

let app: ReturnType<typeof makeLiveApp>;

beforeAll(() => {
  app = makeLiveApp();
});

/** Both files, so the documents trigger is not what answers. */
async function uploadBoth(app: ReturnType<typeof makeLiveApp>, token: string, id: string) {
  await upload(app, token, id, 'photo', jpegBuffer(220, 280));
  await upload(app, token, id, 'signature', pngBuffer(260, 90));
}

/** Registers, drafts and submits through the real routes, so `submitted_at` is the API's. */
async function submittedApplication(): Promise<string> {
  const student = await registerStudent(app);
  const draft = await openDraft(app, student.token);
  await uploadBoth(app, student.token, draft.id);
  // The office has to judge the account first: an unverified student is refused the submit, and a
  // fixture that skipped that step would be proving this file's third case with the wrong refusal.
  await verifyStudentAccount(app, student);

  const response = await request(app)
    .post(`${API}/applications/${draft.id}/submit`)
    .set('Authorization', `Bearer ${student.token}`)
    .send();

  if (response.status !== 200) {
    throw new Error(`Submit failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return draft.id;
}

async function statusOf(id: string): Promise<{ status: string; submittedAt: unknown }> {
  const row = await testKnex('id_applications').where({ id }).first();
  return { status: String(row?.status), submittedAt: row?.submitted_at };
}

async function expectMessageContaining(
  constraint: string,
  action: () => Promise<unknown>,
): Promise<string> {
  try {
    await action();
  } catch (error) {
    expect(sqlErrorCode(error), 'expected a CHECK violation').toBe('23514');
    const message = String((error as Error).message);
    expect(message, message).toContain(constraint);
    return message;
  }
  throw new Error(`Expected PostgreSQL to refuse with 23514 naming ${constraint}; it succeeded.`);
}

describe('the widened vocabulary is live', () => {
  it('holds cancelled on an application that really was submitted', async () => {
    const id = await submittedApplication();

    await testKnex('id_applications').update({ status: 'cancelled' }).where({ id });

    expect(await statusOf(id)).toMatchObject({ status: 'cancelled' });
  });

  it('records cancelled on both sides of a history row', async () => {
    const id = await submittedApplication();

    for (const [from, to] of [
      ['submitted', 'cancelled'],
      ['cancelled', 'submitted'],
    ] as const) {
      // Only the first pair is a legal workflow move; this table checks the vocabulary, and
      // `status_changes` still requires the two to differ. The row is deleted by the next
      // test's truncate, not by anything here.
      await testKnex('application_status_history').insert({
        application_id: id,
        from_status: from,
        to_status: to,
        changed_by_role: 'student',
      });
    }

    const rows = await testKnex('application_status_history')
      .where({ application_id: id })
      .select('from_status', 'to_status');

    // `submittedApplication()` writes the draft -> submitted row through the real submit
    // service, so the table holds three rows at this point: that one and the two vocabulary
    // probes above. The only honest assertion is about membership.
    expect(rows.map((row) => row.to_status)).toContain('submitted');
    expect(rows.map((row) => row.to_status)).toContain('cancelled');
    expect(rows.map((row) => row.from_status)).toContain('cancelled');
  });
});

describe('an application that was never submitted may be ended', () => {
  // Group 1 measured this as a collision: the CHECK refused `draft -> cancelled`, and the
  // withdrawal group was told to expect it. `20261108000002_never_submitted_statuses.ts` is that
  // group's answer, so this block now proves the opposite of what it proved when it was written -
  // and keeps the two half-cases that distinguish the fix from a relaxation.
  it('accepts draft -> cancelled with no submitted_at', async () => {
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);
    await uploadBoth(app, student.token, draft.id);

    await testKnex('id_applications').update({ status: 'cancelled' }).where({ id: draft.id });

    // Both documents are present, so the documents trigger passes and the only rule left to
    // refuse the write was the timestamp CHECK. It no longer does, and nothing was invented:
    expect(await statusOf(draft.id)).toMatchObject({ status: 'cancelled', submittedAt: null });
  });

  it('accepts draft -> rejected with no submitted_at', async () => {
    // The other half of the widening, and the one no student can produce: refusing a replacement
    // request ends its draft application, and the office decides before the student re-submits.
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);
    await uploadBoth(app, student.token, draft.id);

    await testKnex('id_applications')
      .update({ status: 'rejected', submitted_at: null })
      .where({ id: draft.id });

    expect(await statusOf(draft.id)).toMatchObject({ status: 'rejected', submittedAt: null });
  });

  it('keeps requiring a submission time of every other status', async () => {
    // The widening added a clause; it did not remove the rule. A status that can only be earned
    // through `submitted` still cannot exist without the stamp, which is requirement 5's point.
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);
    await uploadBoth(app, student.token, draft.id);

    for (const status of ['approved', 'released'] as const) {
      await expectMessageContaining('id_applications_submitted_needs_timestamp', () =>
        testKnex('id_applications').update({ status }).where({ id: draft.id }),
      );
    }

    expect(await statusOf(draft.id)).toMatchObject({ status: 'draft', submittedAt: null });
  });

  it('still refuses a draft that carries a submission time', async () => {
    // The other direction of the same half of the original rule, unloosened: `submitted_at` means
    // the student submitted, so a draft cannot hold one either.
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);

    await expectMessageContaining('id_applications_submitted_needs_timestamp', () =>
      testKnex('id_applications')
        .update({ submitted_at: testKnex.raw('now()') })
        .where({ id: draft.id }),
    );
  });

  it('lets the documents trigger answer first for an empty draft', async () => {
    // Not a second verdict on `draft -> cancelled`: this case exists to fix the ordering, because
    // a group that assumes the CHECK is what stopped its write would read the wrong message.
    // Documents are what the trigger looks for, so it speaks before the timestamp CHECK is ever
    // evaluated - and it still does now that the CHECK accepts the move.
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);

    const message = await expectMessageContaining('cannot leave draft without', () =>
      testKnex('id_applications').update({ status: 'cancelled' }).where({ id: draft.id }),
    );
    expect(message).not.toContain('id_applications_submitted_needs_timestamp');
  });
});

describe('the ledger still refuses to restore into cancelled', () => {
  it('rejects cancelled as previous_application_status', async () => {
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));

    // A card exists so the ledger row has something to point at, and nothing more: the CHECK under
    // test reads its own column, not the card. `pending_print` is the status a row can honestly hold
    // with no requests behind it - `released` would need the hand-over 6B-A refuses to let SQL invent.
    const [record] = await testKnex('id_records')
      .insert({
        id_number: student.studentNumber,
        student_id: student.studentId,
        application_id: draft.id,
        issue_type: 'new',
        status: 'pending_print',
      })
      .returning('id');

    await expectMessageContaining('replacement_requests_previous_status_valid', () =>
      testKnex('replacement_requests').insert({
        student_id: student.studentId,
        id_record_id: String(record?.id),
        resulting_application_id: draft.id,
        requested_by_role: 'student',
        reason_type: 'lost',
        previous_application_status: 'cancelled',
      }),
    );
  });
});
