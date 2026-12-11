import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';
import { testKnex } from './support/db.js';
import {
  API,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  setEmergencyContact,
  upload,
  verifyStudentAccount,
} from './support/live-app.js';

/**
 * Correcting the emergency contact, against a real PostgreSQL.
 *
 * The route is new; the columns, the CHECK and the record read are not, and this file is not about
 * them - `emergency-contact-integration.test.ts` already proves the constraint. What is proved here
 * is the four things the new write path decides:
 *
 * - a student writes their own row and nobody else's, because the guard is the one the read uses and
 *   a write that outlives its read-only twin is how an account ends up describing somebody else;
 * - the request is a replacement: three parts or a refusal, and the refusal leaves the old contact
 *   exactly where it was, since `students_emergency_contact_coherent` makes a half-written update
 *   impossible rather than merely impolite;
 * - the value reaches the application view as the account's live value, which is the whole trade this
 *   design accepted, so the test that matters most is the one showing the application's own snapshot
 *   did not move;
 * - a `PATCH` of the contact is not a `PATCH` of the request: no status, no history row, no
 *   `updated_at` on the application.
 *
 * Sign-up stopped asking whom to call, so this route is the only writer the app has - which means a
 * fixture that wants `BEFORE` on file has to put it there through `setEmergencyContact` rather than
 * inherit it from an account. `resetTestData` truncates before every test, so each one registers
 * whom it asserts about.
 */

const BEFORE = {
  name: 'Ana Dela Cruz',
  relation: 'Mother',
  number: '+63 917 555 0180',
};

const AFTER = {
  name: 'Rosa Mendoza',
  relation: 'Aunt',
  number: '+63 928 445 0117',
};

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

async function contactColumnsOf(studentId: string): Promise<Record<string, unknown>> {
  const row = await testKnex('students')
    .where({ id: studentId })
    .select('emergency_contact_name', 'emergency_contact_relation', 'emergency_contact_number')
    .first();
  return { ...(row ?? {}) };
}

function patchBody(contact: { name: string; relation: string; number: string }) {
  return {
    emergencyContactName: contact.name,
    emergencyContactRelation: contact.relation,
    emergencyContactNumber: contact.number,
  };
}

function patch(app_: Express, token: string, studentId: string, body: Record<string, unknown>) {
  return request(app_)
    .patch(`${API}/students/${studentId}/emergency-contact`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

describe('the student corrects their own contact', () => {
  it('writes all three columns and answers with the record that now holds them', async () => {
    const student = await registerStudent(app, { seed: 11 });

    const response = await patch(app, student.token, student.studentId, patchBody(AFTER));

    expect(response.status).toBe(200);
    expect(response.body.emergencyContact).toEqual(AFTER);
    expect(response.body.id).toBe(student.studentId);

    expect(await contactColumnsOf(student.studentId)).toEqual({
      emergency_contact_name: AFTER.name,
      emergency_contact_relation: AFTER.relation,
      emergency_contact_number: AFTER.number,
    });
  });

  it('replaces the whole contact, so the part left out of the request is the part that goes', async () => {
    // The shape the office worried about: a form that sends a name and a relation but not a number
    // would otherwise keep a number that no longer answers. It cannot send that shape - the schema
    // requires three - which is what makes the following the only replacement there is.
    const student = await registerStudent(app, { seed: 12 });
    await setEmergencyContact(app, student, BEFORE);

    const response = await patch(app, student.token, student.studentId, {
      ...patchBody(AFTER),
      emergencyContactRelation: '   ',
    });

    expect(response.status).toBe(422);
    expect(response.body.error.details.map((issue: { path: string }) => issue.path)).toContain(
      'emergencyContactRelation',
    );
    expect(await contactColumnsOf(student.studentId)).toEqual({
      emergency_contact_name: BEFORE.name,
      emergency_contact_relation: BEFORE.relation,
      emergency_contact_number: BEFORE.number,
    });
  });

  it('fills in a contact an account does not have yet', async () => {
    // The shape every fresh sign-up is in now that the boxes left it: all three columns NULL, which
    // the CHECK accepts. A refusal to write a half contact and an acceptance of no contact at all are
    // the same rule seen from either side.
    const student = await registerStudent(app, { seed: 13 });
    expect(await contactColumnsOf(student.studentId)).toEqual({
      emergency_contact_name: null,
      emergency_contact_relation: null,
      emergency_contact_number: null,
    });

    const response = await patch(app, student.token, student.studentId, patchBody(AFTER));

    expect(response.status).toBe(200);
    expect(response.body.emergencyContact).toEqual(AFTER);
  });

  it('refuses a number that is not a number, and a name longer than the card has room for', async () => {
    const student = await registerStudent(app, { seed: 14 });
    await setEmergencyContact(app, student, BEFORE);

    const tooLoose = await patch(app, student.token, student.studentId, {
      ...patchBody(AFTER),
      emergencyContactNumber: 'call me after five',
    });
    expect(tooLoose.status).toBe(422);
    expect(tooLoose.body.error.details.map((issue: { path: string }) => issue.path)).toContain(
      'emergencyContactNumber',
    );

    const tooLong = await patch(app, student.token, student.studentId, {
      ...patchBody(AFTER),
      emergencyContactName: 'N'.repeat(81),
    });
    expect(tooLong.status).toBe(422);

    expect(await contactColumnsOf(student.studentId)).toMatchObject({
      emergency_contact_name: BEFORE.name,
      emergency_contact_number: BEFORE.number,
    });
  });
});

describe('who else may write it', () => {
  it('is not another student, and not nobody', async () => {
    const owner = await registerStudent(app, { seed: 15 });
    const other = await registerStudent(app, { seed: 16 });
    await setEmergencyContact(app, owner, BEFORE);

    const wrongOwner = await patch(app, other.token, owner.studentId, patchBody(AFTER));
    expect(wrongOwner.status).toBe(403);

    const anonymous = await request(app)
      .patch(`${API}/students/${owner.studentId}/emergency-contact`)
      .send(patchBody(AFTER));
    expect(anonymous.status).toBe(401);

    // Both refusals happened before anything was written, which is the only reason the row is worth
    // reading here rather than the status code alone.
    expect(await contactColumnsOf(owner.studentId)).toMatchObject({
      emergency_contact_name: BEFORE.name,
    });
  });

  it('is the office, because the guard that lets an administrator read the record lets them correct it', async () => {
    // Not a new rule: the write reuses `requireStudentRecordAccess`, so the print desk that fixes a
    // transposed digit on the way to the printer has the same reach it has always had on the read.
    const student = await registerStudent(app, { seed: 17 });
    const office = await seedAdmin(app);

    const response = await patch(app, office.token, student.studentId, patchBody(AFTER));

    expect(response.status).toBe(200);
    expect(response.body.emergencyContact).toEqual(AFTER);
  });

  it('is not a name that is not a student at all', async () => {
    const office = await seedAdmin(app);

    const missing = await patch(
      app,
      office.token,
      '55555555-5555-4555-8555-555555555555',
      patchBody(AFTER),
    );
    expect(missing.status).toBe(404);
  });
});

describe('the application sees the account, not a copy of it', () => {
  it('shows the corrected contact on both reads and leaves the snapshot where it was', async () => {
    const student = await registerStudent(app, { seed: 18 });
    await setEmergencyContact(app, student, BEFORE);
    await verifyStudentAccount(app, student);
    const draft = await openDraft(app, student.token);

    const before = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`);
    expect(before.status).toBe(200);
    expect(before.body.application.emergencyContact).toEqual(BEFORE);
    // The snapshot the request froze, read from the table rather than from the view, because the
    // claim under test is that the view is live and the row is not.
    const snapshotBefore = await testKnex('id_applications')
      .where({ id: draft.id })
      .first<Record<string, unknown>>();

    const written = await patch(app, student.token, student.studentId, patchBody(AFTER));
    expect(written.status).toBe(200);

    const after = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${student.token}`);
    expect(after.body.application.emergencyContact).toEqual(AFTER);

    const snapshotAfter = await testKnex('id_applications')
      .where({ id: draft.id })
      .first<Record<string, unknown>>();
    expect(snapshotAfter).toEqual(snapshotBefore);
  });

  it('reaches the reviewer’s detail read, which is where the office judges the number', async () => {
    const student = await registerStudent(app, { seed: 19 });
    await setEmergencyContact(app, student, BEFORE);
    await verifyStudentAccount(app, student);
    const draft = await openDraft(app, student.token);

    await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
    await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
    const submitted = await request(app)
      .post(`${API}/applications/${draft.id}/submit`)
      .set('Authorization', `Bearer ${student.token}`)
      .send();
    expect(submitted.status).toBe(200);

    const office = await seedAdmin(app);
    const beforeDecision = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(beforeDecision.body.application.emergencyContact).toEqual(BEFORE);

    // Corrected while the request is already in the queue - the case the frozen snapshot would have
    // hidden from the person whose job is to ring somebody.
    await patch(app, student.token, student.studentId, patchBody(AFTER));

    const afterCorrection = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(afterCorrection.body.application.emergencyContact).toEqual(AFTER);

    // The submission itself is untouched: same status, and no second history row.
    expect(afterCorrection.body.application.status).toBe('submitted');
    expect(afterCorrection.body.application.history).toHaveLength(1);
  });

  it('is carried on the list rows a queue is built from, so a screen never has to ask twice', async () => {
    const student = await registerStudent(app, { seed: 20 });
    await verifyStudentAccount(app, student);
    await openDraft(app, student.token);
    const office = await seedAdmin(app);

    const queue = await request(app)
      .get(`${API}/applications`)
      .set('Authorization', `Bearer ${office.token}`);
    expect(queue.status).toBe(200);

    // Every row of the shape the detail has, because both are built by the same projection. The list
    // does not have to carry the contact for anybody; it simply cannot not carry it, and this test is
    // the note that says so.
    for (const item of queue.body.items as Array<Record<string, unknown>>) {
      expect(item).toHaveProperty('emergencyContact');
    }
  });
});
