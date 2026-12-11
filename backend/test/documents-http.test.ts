import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MAX_DOCUMENT_BYTES } from '@rh-sti/shared';

import { hashPassword } from '../src/modules/auth/password.js';
import {
  API,
  COMPLETE_INFORMATION,
  bearerToken,
  makeTestApp,
  openDraft,
  people,
  studentIdOf,
  TEST_PASSWORD,
  type TestApp,
  verifyAccount,
} from './support/make-test-app.js';
import { gifBuffer, jpegBuffer, pngBuffer, svgBuffer } from './support/image-fixtures.js';

/**
 * Uploading, reviewing and streaming a student's photograph and signature.
 *
 * These are the requirements that a unit test cannot reach, because they live in the
 * interaction between multipart parsing, the validator, the ownership middleware and the
 * response headers: a filename that never becomes a path, bytes that only the owner and an
 * administrator can read, no cacheable URL, and no file left on disk when the row fails.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;
let draft: { id: string; applicationNumber: string };

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(async () => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
  draft = await openDraft(app, juan.email, COMPLETE_INFORMATION);
});

async function tokenFor(email: string): Promise<string> {
  return bearerToken(app, email);
}

/** Uploads bytes as the given document type. `filename` defaults to something untrustworthy. */
async function upload(
  applicationId: string,
  type: string,
  body: Buffer,
  options: { email?: string; filename?: string; contentType?: string } = {},
) {
  const token = await tokenFor(options.email ?? juan.email);
  return request(app)
    .post(`${API}/applications/${applicationId}/documents`)
    .set('Authorization', `Bearer ${token}`)
    .field('type', type)
    .attach('file', body, {
      filename: options.filename ?? '../../uploads/PHOTO final.jpg',
      contentType: options.contentType ?? 'image/jpeg',
    });
}

describe('photo and signature upload', () => {
  it('accepts a JPEG and records the metadata the bytes proved', async () => {
    const response = await upload(draft.id, 'photo', jpegBuffer(200, 260));

    expect(response.status).toBe(201);
    expect(response.body.document).toMatchObject({
      applicationId: draft.id,
      documentType: 'photo',
      mimeType: 'image/jpeg',
      widthPx: 200,
      heightPx: 260,
      sizeBytes: jpegBuffer(200, 260).length,
      version: 1,
      isCurrent: true,
      reviewStatus: 'pending',
    });
    expect(response.body.document.id).toBeTypeOf('string');
    expect(response.body.document.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('believes the bytes, not the filename or the declared content type', async () => {
    const response = await upload(draft.id, 'signature', pngBuffer(80, 40), {
      filename: 'my-signature.jpg',
      contentType: 'image/jpeg',
    });

    expect(response.status).toBe(201);
    expect(response.body.document.mimeType).toBe('image/png');

    // The stored key is derived from the document's own uuid; nothing the client named is
    // in it, and nothing the client named reaches the response either.
    const key = fixture.storage.keysWritten[0] ?? '';
    expect(key).toMatch(new RegExp(`^documents/[0-9a-f]{2}/${response.body.document.id}\\.png$`));
    expect(JSON.stringify(response.body)).not.toContain('my-signature');
  });

  it('never returns the storage key or a filesystem path', async () => {
    const response = await upload(draft.id, 'photo', jpegBuffer());
    const body = JSON.stringify(response.body);
    const key = fixture.storage.keysWritten[0] ?? '';

    // `contentPath` legitimately mentions /documents/, so the check is the key itself and
    // the shape a key or a path would have: a shard directory, or a file with an extension.
    expect(key).toBeTruthy();
    expect(body).not.toContain(key);
    expect(body).not.toMatch(/documents\/[0-9a-f]{2}\//);
    expect(body).not.toMatch(/\.jpg|\.png/);
    expect(body).not.toContain('\\');
  });

  it('refuses a GIF sent as a photo', async () => {
    const response = await upload(draft.id, 'photo', gifBuffer());

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details[0].path).toBe('file');
    expect(response.body.error.details[0].message).toContain('GIF');
  });

  it('refuses an SVG, which is markup rather than pixels', async () => {
    expect((await upload(draft.id, 'photo', svgBuffer())).status).toBe(422);
  });

  it('refuses a file over the size ceiling before it reaches storage', async () => {
    const huge = Buffer.concat([jpegBuffer(), Buffer.alloc(MAX_DOCUMENT_BYTES, 0x20)]);
    const response = await upload(draft.id, 'photo', huge);

    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(fixture.storage.keysWritten).toHaveLength(0);
  });

  it('refuses a request with no file part at all', async () => {
    const token = await tokenFor(juan.email);
    const response = await request(app)
      .post(`${API}/applications/${draft.id}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('type', 'photo');

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].message).toContain('Choose an image file');
  });

  it('refuses a document type a student may not upload', async () => {
    const response = await upload(draft.id, 'other', jpegBuffer());

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('type');
  });

  it('refuses to file into somebody else', async () => {
    const response = await upload(draft.id, 'photo', jpegBuffer(), { email: maria.email });

    expect(response.status).toBe(403);
    expect(fixture.documents.rows).toHaveLength(0);
    expect(fixture.storage.keysWritten).toHaveLength(0);
  });

  it('requires a token', async () => {
    const response = await request(app)
      .post(`${API}/applications/${draft.id}/documents`)
      .field('type', 'photo')
      .attach('file', jpegBuffer(), 'x.jpg');

    expect(response.status).toBe(401);
  });

  it('refuses an application that is no longer editable', async () => {
    await upload(draft.id, 'photo', jpegBuffer());
    await upload(draft.id, 'signature', pngBuffer());
    const token = await tokenFor(juan.email);
    await verifyAccount(app, studentIdOf(juan.email));
    const submitted = await request(app)
      .post(`${API}/applications/${draft.id}/submit`)
      .set('Authorization', `Bearer ${token}`)
      .send();
    expect(submitted.status).toBe(200);

    const response = await upload(draft.id, 'photo', jpegBuffer(90, 90));

    expect(response.status).toBe(409);
    expect(fixture.documents.rows.filter((row) => row.documentType === 'photo')).toHaveLength(1);
  });
});

describe('versioned replacement', () => {
  it('supersedes the previous photo instead of destroying it', async () => {
    const first = await upload(draft.id, 'photo', jpegBuffer(100, 100));
    const second = await upload(draft.id, 'photo', jpegBuffer(120, 150));

    expect(second.body.document.version).toBe(2);
    expect(second.body.document.isCurrent).toBe(true);

    const firstId = first.body.document.id as string;
    const superseded = fixture.documents.rows.find((row) => row.id === firstId);
    expect(superseded).toMatchObject({ isCurrent: false, version: 1 });
    expect(superseded?.replacedAt).toBeInstanceOf(Date);

    // Both files are still addressable; the reviewer's history keeps what was rejected.
    expect(fixture.storage.keysWritten).toHaveLength(2);
    const content = await request(app)
      .get(`${API}/documents/${firstId}/content`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);
    expect(content.status).toBe(200);
  });

  it('keeps one current signature next to one current photo', async () => {
    await upload(draft.id, 'photo', jpegBuffer());
    await upload(draft.id, 'signature', pngBuffer());
    await upload(draft.id, 'photo', jpegBuffer(110, 110));

    const current = await fixture.documents.listCurrent(draft.id);
    expect(current.map((row) => [row.documentType, row.version]).sort()).toEqual([
      ['photo', 2],
      ['signature', 1],
    ]);
  });

  it('deletes the file it just wrote when the row cannot be inserted', async () => {
    // The race the partial unique index exists for: the loser must not leave bytes behind.
    fixture.documents.loseInsertRace = true;
    const response = await upload(draft.id, 'photo', jpegBuffer());

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
    expect(fixture.storage.keysWritten).toHaveLength(1);
    expect(fixture.storage.keysDeleted).toEqual(fixture.storage.keysWritten);
    expect(fixture.documents.rows).toHaveLength(0);
  });

  it('answers a closed editability window with the same refusal and no orphan', async () => {
    // The window check moved inside the transaction, so this is the answer a submit that landed
    // between the pre-read and the lock now produces. The bytes went first, so they must come back
    // off - a file no row names is exactly what the sweep would later have to guess about.
    fixture.documents.outcomeOverride = 'not_editable';
    const response = await upload(draft.id, 'photo', jpegBuffer());

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
    expect(response.body.error.message).toMatch(/no longer editable/);
    expect(fixture.storage.keysWritten).toHaveLength(1);
    expect(fixture.storage.keysDeleted).toEqual(fixture.storage.keysWritten);
    expect(fixture.documents.rows).toHaveLength(0);
  });

  it('answers a deleted application with 404 and no orphan', async () => {
    fixture.documents.outcomeOverride = 'application_not_found';
    const response = await upload(draft.id, 'photo', jpegBuffer());

    expect(response.status).toBe(404);
    expect(response.body.error.message).toBe('Application was not found.');
    expect(fixture.storage.keysWritten).toHaveLength(1);
    expect(fixture.storage.keysDeleted).toEqual(fixture.storage.keysWritten);
    expect(fixture.documents.rows).toHaveLength(0);
  });

  it('reports a storage failure as a server error, without a row', async () => {
    fixture.storage.failNextPut = true;
    const response = await upload(draft.id, 'photo', jpegBuffer());

    expect(response.status).toBe(500);
    expect(fixture.documents.rows).toHaveLength(0);
  });
});

/**
 * The card desk's own upload.
 *
 * The route exists because a printed card shows a picture that has to be right at the counter, and
 * the application behind it has by then left the window requirement 5 gives the student. So the
 * interesting assertions are the two halves of that sentence together: the desk lands where the
 * student is refused, and the desk is refused the things the student is refused too - the GIF, the
 * oversized file, the wrong student.
 */
describe('the office replacing a photo or signature for printing', () => {
  /** Replaces bytes as the office, on the route that names the student and carries the application. */
  async function officeUpload(
    studentId: string,
    applicationId: string,
    type: string,
    body: Buffer,
    options: { email?: string; contentType?: string } = {},
  ) {
    const token = await tokenFor(options.email ?? admin.email);
    return request(app)
      .post(`${API}/students/${studentId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('type', type)
      .field('applicationId', applicationId)
      .attach('file', body, {
        filename: 'counter-photo.jpg',
        contentType: options.contentType ?? 'image/jpeg',
      });
  }

  /** Draft, both uploads, verified, submitted, approved - the state a card is cut from. */
  async function approvedApplication(): Promise<string> {
    await upload(draft.id, 'photo', jpegBuffer(300, 300));
    await upload(draft.id, 'signature', pngBuffer(200, 80));
    await verifyAccount(app, studentIdOf(juan.email));

    const studentToken = await tokenFor(juan.email);
    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/submit`)
          .set('Authorization', `Bearer ${studentToken}`)
          .send()
      ).status,
    ).toBe(200);

    expect(
      (
        await request(app)
          .post(`${API}/applications/${draft.id}/decision`)
          .set('Authorization', `Bearer ${await tokenFor(admin.email)}`)
          .send({ decision: 'approve' })
      ).status,
    ).toBe(200);

    return draft.id;
  }

  it('replaces what the student can no longer touch', async () => {
    const applicationId = await approvedApplication();

    // The window has closed for the student, which is the whole reason the desk route exists.
    const asStudent = await upload(applicationId, 'photo', jpegBuffer(90, 90));
    expect(asStudent.status).toBe(409);

    const response = await officeUpload(
      juan.studentId,
      applicationId,
      'photo',
      jpegBuffer(400, 500),
    );

    expect(response.status).toBe(201);
    expect(response.body.document).toMatchObject({
      applicationId,
      documentType: 'photo',
      mimeType: 'image/jpeg',
      widthPx: 400,
      heightPx: 500,
      version: 2,
      isCurrent: true,
      // The desk did not judge the picture it filed; it is the reviewer's word to give.
      reviewStatus: 'pending',
    });

    const superseded = fixture.documents.rows.find((row) => row.version === 1 && !row.isCurrent);
    expect(superseded?.documentType).toBe('photo');
  });

  it('leaves the roster row and the bytes it replaced exactly as they were', async () => {
    const applicationId = await approvedApplication();
    const before = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${await tokenFor(admin.email)}`);
    const firstKey = fixture.storage.keysWritten[0] ?? '';

    await officeUpload(juan.studentId, applicationId, 'photo', jpegBuffer(400, 500));

    const after = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${await tokenFor(admin.email)}`);
    expect(after.body).toEqual(before.body);

    // The old file is not overwritten: the version the reviewer looked at stays addressable.
    expect(fixture.storage.keysWritten).toHaveLength(3);
    expect(fixture.storage.keysWritten.slice(0, 2)).toContain(firstKey);
    expect(fixture.storage.keysDeleted).toHaveLength(0);
  });

  it('refuses the student, even on their own record', async () => {
    const applicationId = await approvedApplication();

    const response = await officeUpload(juan.studentId, applicationId, 'photo', jpegBuffer(), {
      email: juan.email,
    });

    expect(response.status).toBe(403);
    expect(fixture.documents.rows.filter((row) => row.version === 2)).toHaveLength(0);
    // The refusal happens before the bytes are stored, so nothing is left to sweep.
    expect(fixture.storage.keysWritten).toHaveLength(2);
  });

  it('requires a token', async () => {
    const applicationId = await approvedApplication();

    const response = await request(app)
      .post(`${API}/students/${juan.studentId}/documents`)
      .field('type', 'photo')
      .field('applicationId', applicationId)
      .attach('file', jpegBuffer(), 'x.jpg');

    expect(response.status).toBe(401);
  });

  it('refuses an application that belongs to another student, and keeps the pair apart', async () => {
    const mariaApplication = await approvedApplicationFor(maria.email);

    const response = await officeUpload(juan.studentId, mariaApplication, 'photo', jpegBuffer());

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('applicationId');
    // Nothing was filed against either student, and because the pair is checked before the bytes
    // are put, there is no orphan to sweep either.
    expect(
      fixture.documents.rows.filter((row) => row.applicationId === mariaApplication),
    ).toHaveLength(2);
    expect(fixture.storage.keysWritten).toHaveLength(2);
    expect(fixture.storage.keysDeleted).toHaveLength(0);
  });

  /** The same fixture for the second student, so a mismatch is two real records and not a made-up id. */
  async function approvedApplicationFor(email: string): Promise<string> {
    const othersDraft = await openDraft(app, email, COMPLETE_INFORMATION);
    await upload(othersDraft.id, 'photo', jpegBuffer(300, 300), { email });
    await upload(othersDraft.id, 'signature', pngBuffer(200, 80), { email });
    await verifyAccount(app, studentIdOf(email));
    expect(
      (
        await request(app)
          .post(`${API}/applications/${othersDraft.id}/submit`)
          .set('Authorization', `Bearer ${await tokenFor(email)}`)
          .send()
      ).status,
    ).toBe(200);
    return othersDraft.id;
  }

  it('applies the student upload rules to the desk upload', async () => {
    const applicationId = await approvedApplication();

    const gif = await officeUpload(juan.studentId, applicationId, 'photo', gifBuffer());
    const oversized = await officeUpload(
      juan.studentId,
      applicationId,
      'photo',
      Buffer.concat([jpegBuffer(), Buffer.alloc(MAX_DOCUMENT_BYTES, 0x20)]),
    );
    const noFile = await request(app)
      .post(`${API}/students/${juan.studentId}/documents`)
      .set('Authorization', `Bearer ${await tokenFor(admin.email)}`)
      .field('type', 'photo')
      .field('applicationId', applicationId);
    const wrongType = await officeUpload(juan.studentId, applicationId, 'other', jpegBuffer());

    expect(gif.status).toBe(422);
    expect(gif.body.error.details[0].message).toContain('GIF');
    expect(oversized.status).toBe(413);
    expect(noFile.status).toBe(422);
    expect(noFile.body.error.details[0].message).toContain('Choose an image file');
    expect(wrongType.status).toBe(422);
    expect(wrongType.body.error.details[0].path).toBe('type');
    expect(fixture.documents.rows.every((row) => row.version === 1)).toBe(true);
  });

  it('refuses a malformed application id before it reaches the lookup', async () => {
    await approvedApplication();

    const response = await request(app)
      .post(`${API}/students/${juan.studentId}/documents`)
      .set('Authorization', `Bearer ${await tokenFor(admin.email)}`)
      .field('type', 'photo')
      .field('applicationId', 'the-one-with-the-blue-tie')
      .attach('file', jpegBuffer(), 'x.jpg');

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].path).toBe('applicationId');
  });
});

describe('reading a stored document back', () => {
  let documentId: string;
  let bytes: Buffer;

  beforeEach(async () => {
    bytes = pngBuffer(64, 48);
    const response = await upload(draft.id, 'photo', bytes);
    documentId = response.body.document.id as string;
  });

  /** Requests a URL and hands back the raw bytes, whatever the content type claims. */
  async function fetchBytes(url: string, token: string) {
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

  it('streams the exact bytes to their owner, uncacheable and un-sniffable', async () => {
    const response = await fetchBytes(
      `${API}/documents/${documentId}/content`,
      await tokenFor(juan.email),
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(bytes);
    expect(response.headers['content-type']).toBe('image/png');
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-disposition']).toBe('inline; filename="photo-v1.png"');
  });

  it('lets an administrator review it', async () => {
    const response = await request(app)
      .get(`${API}/documents/${documentId}`)
      .set('Authorization', `Bearer ${await tokenFor(admin.email)}`);

    expect(response.status).toBe(200);
    expect(response.body.document).toMatchObject({
      id: documentId,
      applicationId: draft.id,
      documentType: 'photo',
    });
  });

  it('refuses another student, and does not leak the bytes doing it', async () => {
    const mariaToken = await tokenFor(maria.email);
    const asOwner = await request(app)
      .get(`${API}/documents/${documentId}`)
      .set('Authorization', `Bearer ${mariaToken}`);
    const content = await fetchBytes(`${API}/documents/${documentId}/content`, mariaToken);

    expect(asOwner.status).toBe(403);
    expect(content.status).toBe(403);
    expect(content.body.toString('base64')).not.toBe(bytes.toString('base64'));
  });

  it('is unreachable without a token', async () => {
    const response = await request(app).get(`${API}/documents/${documentId}/content`);
    expect(response.status).toBe(401);
  });

  it('reports an unknown document as missing and a malformed id as invalid', async () => {
    const token = await tokenFor(juan.email);

    const missing = await request(app)
      .get(`${API}/documents/00000000-0000-4000-8000-000000000000`)
      .set('Authorization', `Bearer ${token}`);
    const malformed = await request(app)
      .get(`${API}/documents/all-my-photos`)
      .set('Authorization', `Bearer ${token}`);

    expect(missing.status).toBe(404);
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.details[0].path).toBe('documentId');
  });

  it('says the document is gone when the row outlived the volume', async () => {
    // Simulates a rebuilt storage disk behind an unchanged table.
    const key = fixture.storage.keysWritten[0] ?? '';
    fixture.storage.objects.delete(key);

    const response = await request(app)
      .get(`${API}/documents/${documentId}/content`)
      .set('Authorization', `Bearer ${await tokenFor(juan.email)}`);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
  });
});
