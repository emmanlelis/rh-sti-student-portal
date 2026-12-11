import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  API,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  testPasswordHash,
  type TestApp,
} from './support/make-test-app.js';

/**
 * The emergency contact corrected after sign-up, on the in-memory graph.
 *
 * What a fake can and cannot be held to, stated up front: the fake has no `CHECK`, so the coherence
 * of the three columns is proved against PostgreSQL in
 * `emergency-contact-update-integration.test.ts`. What this file owns is everything in front of the
 * database - who may name which row, what a body that is not a whole contact costs, and the claim
 * the whole design rests on, that an application reads the account rather than a copy of it.
 *
 * The last of those is the one worth a unit test: it is a property of the projection, not of
 * storage, and it is what the student was promised when the office chose to store one value instead
 * of a snapshot.
 */

const { juan, maria, admin } = people;

const CONTACT = {
  emergencyContactName: 'Rosa Dela Cruz',
  emergencyContactRelation: 'Mother',
  emergencyContactNumber: '+63 917 555 0180',
};

let fixture: TestApp;
let app: Express;
let hash: string;

beforeAll(async () => {
  hash = await testPasswordHash();
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(hash);
  app = fixture.app;
});

async function patchAs(email: string, studentId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/students/${studentId}/emergency-contact`)
    .set('Authorization', `Bearer ${await bearerToken(app, email)}`)
    .send(body);
}

/** The row the fake holds, read from the same array the routes write. */
function rowOf(studentId: string) {
  const student = fixture.auth.students.find((row) => row.id === studentId);
  if (!student) throw new Error(`The fixture has no student ${studentId}.`);
  return student;
}

describe('the student writing their own record', () => {
  it('takes all three parts and answers with the record that now holds them', async () => {
    const response = await patchAs(juan.email, juan.studentId, CONTACT);

    expect(response.status).toBe(200);
    expect(response.body.id).toBe(juan.studentId);
    expect(response.body.emergencyContact).toEqual({
      name: 'Rosa Dela Cruz',
      relation: 'Mother',
      number: '+63 917 555 0180',
    });
    expect(rowOf(juan.studentId).emergencyContact).toEqual({
      name: 'Rosa Dela Cruz',
      relation: 'Mother',
      number: '+63 917 555 0180',
    });
  });

  it('stores the trimmed value, so the counter and the column agree', async () => {
    const response = await patchAs(juan.email, juan.studentId, {
      emergencyContactName: '   Rosa Dela Cruz  ',
      emergencyContactRelation: ' Mother ',
      emergencyContactNumber: ' +63 917 555 0180 ',
    });

    expect(response.status).toBe(200);
    expect(response.body.emergencyContact).toEqual({
      name: 'Rosa Dela Cruz',
      relation: 'Mother',
      number: '+63 917 555 0180',
    });
  });

  it('replaces the contact it was given rather than adding a second one', async () => {
    await patchAs(juan.email, juan.studentId, CONTACT);

    const second = await patchAs(juan.email, juan.studentId, {
      emergencyContactName: 'Tasya Reyes',
      emergencyContactRelation: 'Sister',
      emergencyContactNumber: '+63 928 445 0117',
    });

    expect(second.body.emergencyContact).toEqual({
      name: 'Tasya Reyes',
      relation: 'Sister',
      number: '+63 928 445 0117',
    });
    expect(rowOf(juan.studentId).emergencyContact?.name).toBe('Tasya Reyes');
  });
});

describe('a body that is not a whole contact', () => {
  it('refuses one part missing, and names the part it misses', async () => {
    for (const omitted of [
      'emergencyContactName',
      'emergencyContactRelation',
      'emergencyContactNumber',
    ] as const) {
      const attempt = await patchAs(juan.email, juan.studentId, {
        ...CONTACT,
        [omitted]: undefined,
      });

      expect(attempt.status, omitted).toBe(422);
      expect(
        attempt.body.error.details.map((issue: { path: string }) => issue.path),
        omitted,
      ).toContain(omitted);
    }

    expect(rowOf(juan.studentId).emergencyContact).toBeNull();
  });

  it('refuses a blank that is only spaces, which is how an empty value becomes a recorded fact', async () => {
    const attempt = await patchAs(juan.email, juan.studentId, {
      ...CONTACT,
      emergencyContactRelation: '    ',
    });

    expect(attempt.status).toBe(422);
    expect(attempt.body.error.details[0].message).toBe('Relationship to you is required.');
  });

  it('holds the two text parts to the card’s ceilings and the number to the dialable shape', async () => {
    const tooLong = await patchAs(juan.email, juan.studentId, {
      ...CONTACT,
      emergencyContactName: 'N'.repeat(81),
    });
    expect(tooLong.status).toBe(422);
    expect(tooLong.body.error.details[0].message).toContain('80 characters');

    const tooLoose = await patchAs(juan.email, juan.studentId, {
      ...CONTACT,
      emergencyContactNumber: 'call me after five',
    });
    expect(tooLoose.status).toBe(422);

    expect(rowOf(juan.studentId).emergencyContact).toBeNull();
  });
});

describe('who else may write it', () => {
  it('refuses one student another student’s record, and refuses it before writing', async () => {
    const attempt = await patchAs(maria.email, juan.studentId, CONTACT);

    expect(attempt.status).toBe(403);
    expect(rowOf(juan.studentId).emergencyContact).toBeNull();
  });

  it('refuses a request with no session at all', async () => {
    const anonymous = await request(app)
      .patch(`${API}/students/${juan.studentId}/emergency-contact`)
      .send(CONTACT);

    expect(anonymous.status).toBe(401);
  });

  it('lets the office write it, because the guard that reads a record is the guard that writes one', async () => {
    const attempt = await patchAs(admin.email, juan.studentId, CONTACT);

    expect(attempt.status).toBe(200);
    expect(rowOf(juan.studentId).emergencyContact?.relation).toBe('Mother');
  });

  it('has no record to write for a name that is not a student', async () => {
    const attempt = await patchAs(admin.email, '00000000-0000-4000-8000-000000000000', CONTACT);

    expect(attempt.status).toBe(404);
  });
});

describe('the application, reading the account rather than a copy', () => {
  it('carries the corrected contact on the next read and does not touch the snapshot', async () => {
    const token = await bearerToken(app, juan.email);
    const draft = await openDraft(app, juan.email);

    const before = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(before.body.application.emergencyContact).toBeNull();

    await patchAs(juan.email, juan.studentId, CONTACT);

    const after = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(after.body.application.emergencyContact).toEqual({
      name: 'Rosa Dela Cruz',
      relation: 'Mother',
      number: '+63 917 555 0180',
    });

    // The five answers this request wrote down are the same five it wrote at draft time - which is
    // the half of the trade nobody should have to re-read the design note to notice.
    expect(after.body.application.information).toEqual(before.body.application.information);
  });

  it('is not on the roster list, where a work queue would leak a number nobody asked for', async () => {
    await patchAs(juan.email, juan.studentId, CONTACT);

    const list = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${await bearerToken(app, admin.email)}`);

    expect(list.status).toBe(200);
    for (const item of list.body.items as Array<Record<string, unknown>>) {
      expect(item).not.toHaveProperty('emergencyContact');
    }
  });
});
