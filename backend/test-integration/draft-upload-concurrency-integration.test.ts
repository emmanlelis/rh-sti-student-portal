import type { Express } from 'express';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { storageRoot } from '../src/config/env.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { testKnex } from './support/db.js';
import {
  assertTestDatabaseForLocks,
  blockedBehind,
  gateRows,
  race,
  waitForBlockedBackends,
  type Gate,
} from './support/lock-gate.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeLiveApp,
  openDraft,
  registerStudent,
  upload,
  verifyStudentAccount,
  type RegisteredStudent,
} from './support/live-app.js';

/**
 * The two bug fixes of this task, run against real PostgreSQL row locks.
 *
 * Both defects were decisions made on an unlocked read. A draft creation asked whether the student
 * already had an editable application and then wrote, with nothing between the two; an upload asked
 * whether the application was still editable and then wrote, with the file already on disk. In
 * order, every answer is correct, which is exactly why the ordered suites in `applications-
 * integration.test.ts` and `documents-integration.test.ts` never saw them: by the time the second
 * request runs, the first has committed. Here the gate is a real `FOR UPDATE` on the very row the
 * service locks first, held until the application backends are provably queued behind it and
 * released before their responses are awaited, so a wait that never happens fails the test instead
 * of sleeping past it.
 *
 * The gate writes nothing and rolls back, so the settled state is produced entirely by the
 * requests under test - including the pair that is supposed to prove the opposite, that two
 * different students never wait for each other.
 */

let app: Express;

beforeAll(async () => {
  await assertTestDatabaseForLocks();
  app = makeLiveApp();
});

/** The first lock a draft creation, an upload and Stage A all take: the student's roster row. */
const STUDENT_WAIT = '%students%for update%';
/** The second one: the application row itself, which is also the only lock a submit takes. */
const APPLICATION_WAIT = '%id_applications%for update%';

/**
 * These two are `async` for one reason: supertest only dispatches a request when its thenable is
 * touched, so a request handed back as a plain `Test` and parked in a variable has not been sent
 * yet. `upload()` in `support/live-app.ts` is async for the same reason - every test here needs a
 * request that is provably in flight before the harness looks for it in `pg_stat_activity`.
 */
async function postDraft(token: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`${API}/applications`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

async function submit(token: string, applicationId: string) {
  return request(app)
    .post(`${API}/applications/${applicationId}/submit`)
    .set('Authorization', `Bearer ${token}`)
    .send();
}

async function countRows(table: string, where: Record<string, unknown> = {}): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

/** Every file the local-disk provider wrote, because an orphan shows up as a number. */
async function countStoredFiles(): Promise<number> {
  const base = join(storageRoot, 'documents');
  const shards = await readdir(base, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    shards.filter((entry) => entry.isDirectory()).map((entry) => readdir(join(base, entry.name))),
  );
  return nested.reduce((total, names) => total + names.length, 0);
}

async function statusOf(applicationId: string): Promise<string> {
  const row = await testKnex('id_applications')
    .where({ id: applicationId })
    .select('status')
    .first<{ status: string }>();
  return String(row?.status);
}

/** A draft the routes can submit: information through the form, both files through the upload. */
async function submittableDraft(
  student: RegisteredStudent,
): Promise<{ id: string; files: number }> {
  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  // And the one thing the student cannot do for themselves: the office has to have judged the
  // account, or every submit raced against these drafts would answer 403 instead of moving.
  await verifyStudentAccount(app, student);
  return { id: draft.id, files: await countStoredFiles() };
}

/**
 * Whether this transaction can take `FOR UPDATE` on the application row *right now*.
 *
 * The question is the ordering proof: a writer parked on the student row has not asked for the
 * application yet, so an unrelated transaction can take that lock. A writer that locked the
 * application first would be holding it - or queueing for it - and this would time out instead.
 * `lock_timeout` is set on the harness's own connection only, and well below the application's 30s
 * statement timeout, so a wrong order reads as `false` in two seconds rather than as a wall of
 * cancelled requests.
 */
async function applicationLockIsFree(applicationId: string): Promise<boolean> {
  const trx = await testKnex.transaction();
  try {
    await trx.raw("SET LOCAL lock_timeout = '2s'");
    await trx('id_applications').where({ id: applicationId }).forUpdate().select('id');
    return true;
  } catch {
    return false;
  } finally {
    await trx.rollback();
  }
}

describe('two tabs that open the same form at the same moment', () => {
  it('leaves one editable application and hands its id to both', async () => {
    const student = await registerStudent(app);

    const responses = await race(
      await gateRows('students', [student.studentId]),
      [() => postDraft(student.token), () => postDraft(student.token, COMPLETE_INFORMATION)],
      STUDENT_WAIT,
    );

    // Both 200, and both name the same application: the loser waits on the student row the winner
    // holds, re-reads the editable guard behind that lock, and continues the draft that committed.
    // Before the fix this pair put two rows in the table - there is no student-keyed unique index
    // to refuse the second one, so nothing was going to say no.
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const ids = responses.map((response) => String(response.body.application.id));
    expect(new Set(ids).size).toBe(1);
    expect(responses[1]?.body.application.information.track).toBe(COMPLETE_INFORMATION.track);

    expect(await countRows('id_applications')).toBe(1);
    expect(await countRows('id_applications', { status: 'draft' })).toBe(1);
    expect(await countRows('id_applications', { student_id: student.studentId })).toBe(1);
  });

  it('leaves one editable application when nothing gates the pair', async () => {
    const student = await registerStudent(app);

    const responses = await Promise.all([
      postDraft(student.token),
      postDraft(student.token, COMPLETE_INFORMATION),
    ]);

    // Ungated, the pair can interleave anywhere, so only the settled state is claimed - and the
    // claim is the whole point of the fix.
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(new Set(responses.map((r) => String(r.body.application.id))).size).toBe(1);
    expect(await countRows('id_applications', { status: 'draft' })).toBe(1);
  });
});

describe('two different students', () => {
  it('answers one while the other is still parked on its own row', async () => {
    const anna = await registerStudent(app);
    const ben = await registerStudent(app);

    const gate = await gateRows('students', [anna.studentId]);
    const inflightAnna = postDraft(anna.token);
    const inflightBen = postDraft(ben.token);

    try {
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      // The guard is per student, not per table: Ben is answered while Anna is provably still
      // waiting. A lock on the whole `students` range - or a mutex around draft creation - would
      // make this await hang until the gate released.
      expect((await inflightBen).status).toBe(200);
      expect(await blockedBehind(gate.pid, STUDENT_WAIT)).toHaveLength(1);
    } finally {
      await gate.release();
    }

    const [annaAnswer, benAnswer] = await Promise.all([inflightAnna, inflightBen]);
    expect(annaAnswer.status).toBe(200);

    // Each student owns exactly one draft of their own.
    expect(String(annaAnswer.body.application.id)).not.toBe(String(benAnswer.body.application.id));
    expect(await countRows('id_applications')).toBe(2);
    expect(await countRows('id_applications', { student_id: anna.studentId })).toBe(1);
    expect(await countRows('id_applications', { student_id: ben.studentId })).toBe(1);
  });

  it('parks each on their own row, and gives each their own draft', async () => {
    const anna = await registerStudent(app);
    const ben = await registerStudent(app);

    const responses = await race(
      await gateRows('students', [anna.studentId, ben.studentId]),
      [() => postDraft(anna.token), () => postDraft(ben.token)],
      STUDENT_WAIT,
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(new Set(responses.map((r) => String(r.body.application.id))).size).toBe(2);
    expect(await countRows('id_applications', { student_id: anna.studentId })).toBe(1);
    expect(await countRows('id_applications', { student_id: ben.studentId })).toBe(1);
  });
});

describe('a draft that races a submission', () => {
  it('decides after the submission settled, and leaves the submitted row alone', async () => {
    const student = await registerStudent(app);
    const draft = await submittableDraft(student);

    const gate = await gateRows('students', [student.studentId]);
    const inflightDraft = postDraft(student.token, COMPLETE_INFORMATION);

    try {
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      // Submitting locks the application row and nothing else, so it does not queue behind a draft
      // creation that is parked on the student - the same fact that makes the pair deadlock-free.
      expect((await submit(student.token, draft.id)).status).toBe(200);
      expect(await statusOf(draft.id)).toBe('submitted');
    } finally {
      await gate.release();
    }

    const draftAnswer = await inflightDraft;

    // The parked request re-read the guard after the lock, so it saw a student with no editable
    // application and did what the same request would do in order: start a fresh draft. It did not
    // write information into the row that had just been submitted.
    expect(draftAnswer.status).toBe(200);
    expect(String(draftAnswer.body.application.id)).not.toBe(draft.id);
    expect(draftAnswer.body.application.status).toBe('draft');
    expect(await statusOf(draft.id)).toBe('submitted');
    expect(await countRows('id_applications')).toBe(2);
  });
});

describe('an upload that races a submission', () => {
  it('refuses inside the transaction and deletes the file it already wrote', async () => {
    const student = await registerStudent(app);
    const draft = await submittableDraft(student);
    const filesBefore = draft.files;

    const gate = await gateRows('students', [student.studentId]);
    const inflightUpload = upload(app, student.token, draft.id, 'photo', jpegBuffer(300, 360));

    try {
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      // File first, row second: by the time the upload is parked, its bytes are already on the
      // volume. That is what the compensating delete has to clean up.
      expect(await countStoredFiles()).toBe(filesBefore + 1);

      expect((await submit(student.token, draft.id)).status).toBe(200);
    } finally {
      await gate.release();
    }

    const uploadAnswer = await inflightUpload;

    // The editability answer this request acted on is the one it read under the lock, after the
    // submit committed - not the unlocked pre-read that said "still a draft".
    expect(uploadAnswer.status).toBe(409);
    expect(uploadAnswer.body.error.code).toBe('CONFLICT');
    expect(uploadAnswer.body.error.message).toMatch(/no longer editable/u);

    expect(await countStoredFiles()).toBe(filesBefore);
    expect(await countRows('student_documents', { application_id: draft.id, version: 2 })).toBe(0);
    expect(
      await countRows('student_documents', { application_id: draft.id, is_current: true }),
    ).toBe(2);
    expect(await statusOf(draft.id)).toBe('submitted');
  });

  it('leaves one current photo and no orphan when two uploads of the same type race', async () => {
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);
    const filesBefore = await countStoredFiles();

    const responses = await race(
      await gateRows('students', [student.studentId]),
      [
        () => upload(app, student.token, draft.id, 'photo', jpegBuffer(100, 100)),
        () => upload(app, student.token, draft.id, 'photo', jpegBuffer(110, 110)),
      ],
      STUDENT_WAIT,
    );

    // Both requests are legal and both may succeed: the second queues behind the first, supersedes
    // its row and keeps the history file. Neither branch loses bytes or duplicates a current row.
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const versions = responses
      .map((response) => Number(response.body.document.version))
      .sort((a, b) => a - b);
    expect(versions).toEqual([1, 2]);

    const rows = await testKnex('student_documents')
      .where({ application_id: draft.id, document_type: 'photo' })
      .select('storage_key', 'is_current');
    expect(rows.filter((row) => row.is_current)).toHaveLength(1);
    // Two rows, two objects: the superseded file stays because the reviewer's history reads it.
    expect(rows).toHaveLength(2);
    expect(await countStoredFiles()).toBe(filesBefore + 2);
  });
});

describe('the order the upload takes its locks in', () => {
  it('waits on the student row before it ever asks for the application row', async () => {
    const student = await registerStudent(app);
    const draft = await submittableDraft(student);

    const gate: Gate = await gateRows('students', [student.studentId]);
    const inflightUpload = upload(app, student.token, draft.id, 'photo', jpegBuffer(140, 180));

    try {
      await waitForBlockedBackends(gate.pid, 1, STUDENT_WAIT);

      // Tier 1 is held up, tier 2 is untouched: an unrelated transaction takes the application
      // lock in two seconds rather than timing out. A writer that locked the application first -
      // the order that deadlocks against Stage A - would block here.
      expect(await applicationLockIsFree(draft.id)).toBe(true);
    } finally {
      await gate.release();
    }

    expect((await inflightUpload).status).toBe(201);
  });

  it('asks for the application row once the student row is free', async () => {
    const student = await registerStudent(app);
    const draft = await submittableDraft(student);

    // The other half: with the student row free and the application held, the upload reaches the
    // second tier and queues there, which is where a writer that never locked it would not appear.
    const gate = await gateRows('id_applications', [draft.id]);
    const inflightUpload = upload(app, student.token, draft.id, 'photo', jpegBuffer(150, 190));

    try {
      await waitForBlockedBackends(gate.pid, 1, APPLICATION_WAIT);
    } finally {
      await gate.release();
    }

    expect((await inflightUpload).status).toBe(201);
    // Photo version 2 and the signature: the row the gate was holding is the row it superseded.
    expect(
      await countRows('student_documents', { application_id: draft.id, is_current: true }),
    ).toBe(2);
    expect(await countRows('student_documents', { application_id: draft.id, version: 2 })).toBe(1);
  });
});

describe('a draft and an upload for one student', () => {
  it('queue on the same first lock and settle without a deadlock', async () => {
    const student = await registerStudent(app);
    const draft = await openDraft(app, student.token);

    const responses = await race(
      await gateRows('students', [student.studentId]),
      [
        () => postDraft(student.token, COMPLETE_INFORMATION),
        () => upload(app, student.token, draft.id, 'photo', jpegBuffer(160, 200)),
      ],
      STUDENT_WAIT,
    );

    // Two different writers, one shared first lock, so the pair can only ever run one at a time and
    // no cycle exists between them. A deadlock here would surface as 40P01 -> 503 DB_CONTENTION,
    // which is a third answer neither of these requests can legitimately give.
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
    expect(responses.some((response) => response.status === 503)).toBe(false);

    expect(String(responses[0]?.body.application.id)).toBe(draft.id);
    expect(await countRows('id_applications', { student_id: student.studentId })).toBe(1);
    expect(
      await countRows('student_documents', { application_id: draft.id, is_current: true }),
    ).toBe(1);
  });
});
