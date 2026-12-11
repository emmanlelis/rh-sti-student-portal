import { readFileSync } from 'node:fs';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MAX_DOCUMENT_BYTES } from '@rh-sti/shared';

import {
  API,
  COMPLETE_INFORMATION,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  testPasswordHash,
  type TestApp,
} from './support/make-test-app.js';
import { gifBuffer, jpegBuffer, pngBuffer } from './support/image-fixtures.js';

/**
 * The picture on the account, which is not the picture on the card.
 *
 * That sentence is the requirement this suite exists to keep. The avatar is a free choice the student
 * makes about their own profile; the card photograph is an application document a reviewer judged and
 * a printer reads. They share the byte inspector, the volume and nothing else, so the tests below check
 * both halves: that an avatar upload does what a student asks of it, and that it asks nothing of the
 * paperwork beside it.
 *
 * The bytes are streamed back through a path the record names, and that path is written down twice in
 * this repository - once by the service that returns it and once by the page that evicts its cached
 * picture after a write. `profile-photo.test.ts` is where the two copies meet, so one of them moving
 * is a failing test rather than a profile that shows yesterday&rsquo;s face for the rest of a session.
 */

const { juan, maria, admin } = people;

/** The address the record promises and the browser fetches, for whoever holds the row. */
function expectedContentPath(studentId: string): string {
  return `${API}/students/${studentId}/profile-photo/content`;
}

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

async function uploadAs(
  email: string,
  studentId: string,
  body: Buffer,
  filename = 'holiday-photo.jpg',
) {
  return request(app)
    .post(`${API}/students/${studentId}/profile-photo`)
    .set('Authorization', `Bearer ${await bearerToken(app, email)}`)
    .attach('file', body, filename);
}

function rowOf(studentId: string) {
  const student = fixture.auth.students.find((row) => row.id === studentId);
  if (!student) throw new Error(`The fixture has no student ${studentId}.`);
  return student;
}

describe('putting a picture on the account', () => {
  it('takes the bytes, keeps one object and answers with the record that points at it', async () => {
    const response = await uploadAs(juan.email, juan.studentId, jpegBuffer(300, 400));

    expect(response.status).toBe(200);
    expect(response.body.profilePhoto).toEqual({
      mimeType: 'image/jpeg',
      updatedAt: expect.any(String),
      contentPath: expectedContentPath(juan.studentId),
    });
    expect(rowOf(juan.studentId).profilePhoto?.mimeType).toBe('image/jpeg');
    expect(fixture.storage.keysWritten).toHaveLength(1);
  });

  it('names the picture by an API path, and never by where the volume keeps it', async () => {
    await uploadAs(juan.email, juan.studentId, pngBuffer(200, 260));

    const key = fixture.storage.keysWritten[0]!;
    expect(key.startsWith('profile-photos/')).toBe(true);

    const body = JSON.stringify(
      (await uploadAs(juan.email, juan.studentId, pngBuffer(200, 260))).body,
    );
    expect(body).not.toContain(key);
    expect(body).not.toContain('profile-photos');
  });

  it('agrees with the page about the address of the bytes', async () => {
    // Two files, one string. The profile evicts the cached picture after a write using the path it
    // builds itself, because a removal leaves no path in the answer to evict with - so the two copies
    // have to be the same or the eviction misses and the student keeps seeing what they replaced.
    const page = readFileSync(
      new URL('../../frontend/src/features/student-account/use-profile.ts', import.meta.url),
      'utf8',
    );

    expect(page).toContain('`/api/v1/students/${studentId}/profile-photo/content`');
    expect(
      (await uploadAs(juan.email, juan.studentId, jpegBuffer())).body.profilePhoto.contentPath,
    ).toBe(expectedContentPath(juan.studentId));
  });

  it('stores what the bytes are, not what the file is called', async () => {
    const response = await uploadAs(juan.email, juan.studentId, pngBuffer(120, 160), 'selfie.jpg');

    expect(response.status).toBe(200);
    expect(response.body.profilePhoto.mimeType).toBe('image/png');
    expect(fixture.storage.keysWritten[0]!.endsWith('.png')).toBe(true);
  });

  it('refuses bytes that are not a readable JPG or PNG, and keeps nothing', async () => {
    const response = await uploadAs(juan.email, juan.studentId, gifBuffer());

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('file');
    expect(response.body.error.details[0].message).toContain('GIF');
    expect(fixture.storage.keysWritten).toHaveLength(0);
    expect(rowOf(juan.studentId).profilePhoto).toBeNull();
  });

  it('refuses a picture over the ceiling before a byte of it is kept', async () => {
    const huge = Buffer.concat([jpegBuffer(), Buffer.alloc(MAX_DOCUMENT_BYTES, 0x20)]);
    const response = await uploadAs(juan.email, juan.studentId, huge);

    expect(response.status).toBe(413);
    expect(fixture.storage.keysWritten).toHaveLength(0);
  });

  it('refuses a request whose file part is missing', async () => {
    const response = await request(app)
      .post(`${API}/students/${juan.studentId}/profile-photo`)
      .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`)
      .field('note', 'my face');

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].message).toContain('Choose an image file');
  });
});

describe('replacing and removing it', () => {
  it('destroys the picture it displaced, after the row has moved to the new one', async () => {
    await uploadAs(juan.email, juan.studentId, jpegBuffer(100, 100));
    const first = fixture.storage.keysWritten[0]!;

    await uploadAs(juan.email, juan.studentId, pngBuffer(120, 150));
    const second = fixture.storage.keysWritten[1]!;

    expect(second).not.toBe(first);
    expect(fixture.storage.keysDeleted).toEqual([first]);
    expect(rowOf(juan.studentId).profilePhoto?.storageKey).toBe(second);
  });

  it('takes the picture away, and answers with a record that has none', async () => {
    await uploadAs(juan.email, juan.studentId, jpegBuffer());
    const key = fixture.storage.keysWritten[0]!;

    const response = await request(app)
      .delete(`${API}/students/${juan.studentId}/profile-photo`)
      .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`);

    expect(response.status).toBe(200);
    expect(response.body.profilePhoto).toBeNull();
    expect(fixture.storage.keysDeleted).toEqual([key]);
  });

  it('is content to be told twice', async () => {
    await uploadAs(juan.email, juan.studentId, jpegBuffer());
    const remove = async () =>
      request(app)
        .delete(`${API}/students/${juan.studentId}/profile-photo`)
        .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`);

    expect((await remove()).status).toBe(200);
    const second = await remove();

    expect(second.status).toBe(200);
    expect(second.body.profilePhoto).toBeNull();
    // One object existed and one object went; the second request had nothing left to delete, and said
    // so by returning the record rather than an error about a file that is already gone.
    expect(fixture.storage.keysDeleted).toHaveLength(1);
  });
});

describe('reading the bytes back', () => {
  async function fetchPicture(url: string, token: string) {
    return request(app)
      .get(url)
      .set('Authorization', `Bearer ${token}`)
      .buffer()
      .parse((raw, callback) => {
        const chunks: Buffer[] = [];
        raw.on('data', (chunk: Buffer) => chunks.push(chunk));
        raw.on('end', () => callback(null, Buffer.concat(chunks)));
      });
  }

  it('hands the exact bytes to their owner, uncacheable and un-sniffable', async () => {
    const bytes = jpegBuffer(160, 200);
    await uploadAs(juan.email, juan.studentId, bytes);

    const response = await fetchPicture(
      expectedContentPath(juan.studentId),
      await bearerToken(app, juan.email),
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(bytes);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('has no picture to serve for an account that never chose one', async () => {
    const response = await fetchPicture(
      expectedContentPath(juan.studentId),
      await bearerToken(app, juan.email),
    );

    expect(response.status).toBe(404);
  });

  it('refuses another student, and does not leak the bytes doing it', async () => {
    const bytes = jpegBuffer(160, 200);
    await uploadAs(juan.email, juan.studentId, bytes);

    const asOwner = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${await bearerToken(app, maria.email)}`);
    const content = await fetchPicture(
      expectedContentPath(juan.studentId),
      await bearerToken(app, maria.email),
    );

    expect(asOwner.status).toBe(403);
    expect(content.status).toBe(403);
    expect(content.body.toString('base64')).not.toBe(bytes.toString('base64'));
  });

  it('is unreachable without a token', async () => {
    await uploadAs(juan.email, juan.studentId, jpegBuffer());

    const response = await request(app).get(expectedContentPath(juan.studentId));

    expect(response.status).toBe(401);
  });
});

describe('who else may write it', () => {
  it('lets the office put a picture on a student’s account', async () => {
    const response = await uploadAs(admin.email, juan.studentId, jpegBuffer());

    expect(response.status).toBe(200);
    expect(rowOf(juan.studentId).profilePhoto).not.toBeNull();
  });

  it('has no account to picture for a name that is not a student', async () => {
    const response = await uploadAs(
      admin.email,
      '00000000-0000-4000-8000-000000000000',
      jpegBuffer(),
    );

    expect(response.status).toBe(404);
    // The bytes were written before the row was looked for, which is the only order a multipart route
    // can have - so the refusal is only honest if the object goes with it.
    expect(fixture.storage.keysDeleted).toEqual(fixture.storage.keysWritten);
  });
});

describe('the card photograph, untouched', () => {
  it('leaves the application document alone, in both directions', async () => {
    const draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);

    await request(app)
      .post(`${API}/applications/${draft.id}/documents`)
      .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`)
      .field('type', 'photo')
      .attach('file', jpegBuffer(200, 260), 'card.jpg');

    const before = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`);
    expect(before.body.application.documents.photo).not.toBeNull();

    await uploadAs(juan.email, juan.studentId, pngBuffer(90, 120));
    await patchProfile();

    const after = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`);

    // Same document row, same version - the avatar the student chose is not a revision of the
    // photograph the office approved, and the printer reads the second.
    expect(after.body.application.documents).toEqual(before.body.application.documents);
    expect(fixture.documents.rows).toHaveLength(1);
  });

  /** The profile route needs a whole body; this one only needs the save to have happened. */
  async function patchProfile(): Promise<void> {
    const response = await request(app)
      .patch(`${API}/students/${juan.studentId}/profile`)
      .set('Authorization', `Bearer ${await bearerToken(app, juan.email)}`)
      .send({
        firstName: 'Juan',
        middleName: '',
        lastName: 'Alvarez',
        email: juan.email,
        course: 'BSIT',
        yearLevel: '3',
        address: 'Purok 4, Brgy. Alungon',
        contactNumber: '+63 917 555 0142',
      });

    if (response.status !== 200) throw new Error(`Profile save failed: ${response.status}`);
  }
});
