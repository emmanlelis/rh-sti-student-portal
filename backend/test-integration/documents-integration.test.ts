import { createHash } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { DOCUMENT_UPLOAD_FIELD } from '@rh-sti/shared';
import { storageRoot } from '../src/config/env.js';
import { jpegBuffer, pngBuffer, svgBuffer } from '../test/support/image-fixtures.js';
import { storagePathFor, testKnex } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  fetchBytes,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
} from './support/live-app.js';

/**
 * Bytes on a disk.
 *
 * The fake provider in `backend/test` keeps objects in a Map, which is enough to prove the
 * service calls `put` and `delete` in the right order. It cannot prove that a file exists at
 * the path the row points at, that the bytes in it are the bytes that were uploaded, that the
 * name on disk came from the document's own uuid rather than the filename in the request, or
 * that a second current photo is impossible once two real connections race. This file does.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

/** Every object under the storage root, as provider-relative keys. */
async function storedKeys(): Promise<string[]> {
  async function walk(directory: string, prefix: string): Promise<string[]> {
    const names = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const found: string[] = [];
    for (const entry of names) {
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) found.push(...(await walk(join(directory, entry.name), relative)));
      else found.push(relative);
    }
    return found;
  }
  return (await walk(storageRoot, '')).sort();
}

async function documentRow(documentId: string) {
  return testKnex('student_documents').where({ id: documentId }).first();
}

describe('an upload really writes', () => {
  it('stores the bytes the client sent, under the key the row names', async () => {
    const student = await registerStudent(app, { seed: 41 });
    const draft = await openDraft(app, student.token);
    const bytes = jpegBuffer(240, 320);

    const response = await upload(app, student.token, draft.id, 'photo', bytes, {
      filename: 'C:\\Users\\juan\\Pictures\\me.jpg',
    });
    expect(response.status).toBe(201);

    const documentId = response.body.document.id as string;
    const row = await documentRow(documentId);
    expect(row).toMatchObject({
      application_id: draft.id,
      student_id: student.studentId,
      document_type: 'photo',
      mime_type: 'image/jpeg',
      size_bytes: bytes.length,
      width_px: 240,
      height_px: 320,
      version: 1,
      is_current: true,
      created_by: student.userId,
    });

    // The row's key and the file on disk are the same object, and its contents are exact.
    expect(row?.storage_key).toBe(`documents/${documentId.slice(0, 2)}/${documentId}.jpg`);
    expect(await storedKeys()).toEqual([row?.storage_key]);
    const onDisk = await readFile(storagePathFor(documentId, 'jpg'));
    expect(onDisk.equals(bytes)).toBe(true);
    expect(row?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));

    // Nothing the client named is anywhere in the tree, the row, or the response.
    expect(JSON.stringify(row)).not.toContain('me.jpg');
    expect(JSON.stringify(response.body)).not.toMatch(/Pictures|juan/u);
  });

  it('sniffs the type from the bytes and stores the extension that matches', async () => {
    const student = await registerStudent(app, { seed: 42 });
    const draft = await openDraft(app, student.token);
    const response = await upload(app, student.token, draft.id, 'signature', pngBuffer(150, 60), {
      filename: 'signature.jpg',
      contentType: 'image/jpeg',
    });

    const documentId = response.body.document.id as string;
    expect(response.body.document).toMatchObject({ mimeType: 'image/png', widthPx: 150 });

    const row = await documentRow(documentId);
    expect(row?.storage_key).toBe(`documents/${documentId.slice(0, 2)}/${documentId}.png`);
    expect(await readFile(storagePathFor(documentId, 'png'))).toEqual(pngBuffer(150, 60));
    // One object only: the declared jpeg name left no second file behind.
    expect(await storedKeys()).toEqual([row?.storage_key]);
  });

  it('refuses a non-image before anything reaches the disk', async () => {
    const student = await registerStudent(app, { seed: 43 });
    const draft = await openDraft(app, student.token);

    const response = await upload(app, student.token, draft.id, 'photo', svgBuffer());
    expect(response.status).toBe(422);
    expect(await storedKeys()).toHaveLength(0);
    expect(await testKnex('student_documents')).toHaveLength(0);
  });

  it('writes nothing when an upload targets another student', async () => {
    const juan = await registerStudent(app, { seed: 44, studentNumber: '2026-08001' });
    const maria = await registerStudent(app, { seed: 45, studentNumber: '2026-08002' });
    const draft = await openDraft(app, juan.token);

    const response = await upload(app, maria.token, draft.id, 'photo', jpegBuffer());
    expect(response.status).toBe(403);
    expect(await storedKeys()).toHaveLength(0);
    expect(await testKnex('student_documents')).toHaveLength(0);
  });

  it('refuses a request whose file part is named something else', async () => {
    const student = await registerStudent(app, { seed: 46 });
    const draft = await openDraft(app, student.token);

    // The route accepts exactly one field, `file`; a client that guesses another name gets the
    // same 422 as one that sends no file at all, and nothing is written.
    expect(DOCUMENT_UPLOAD_FIELD).toBe('file');
    const response = await request(app)
      .post(`${API}/applications/${draft.id}/documents`)
      .set('Authorization', `Bearer ${student.token}`)
      .field('type', 'photo')
      .attach('document', jpegBuffer(), 'photo.jpg');

    expect(response.status).toBe(422);
    expect(response.body.error.details[0].message).toMatch(/exactly one file/iu);
    expect(await storedKeys()).toHaveLength(0);
  });
});

describe('replacement keeps history', () => {
  it('supersedes the current photo and leaves both files on disk', async () => {
    const student = await registerStudent(app, { seed: 47 });
    const draft = await openDraft(app, student.token);

    const first = await upload(app, student.token, draft.id, 'photo', jpegBuffer(100, 100));
    const second = await upload(app, student.token, draft.id, 'photo', jpegBuffer(120, 150));

    const firstId = first.body.document.id as string;
    const secondId = second.body.document.id as string;
    expect(second.body.document).toMatchObject({ version: 2, isCurrent: true });

    const old = await documentRow(firstId);
    expect(old).toMatchObject({ is_current: false, version: 1 });
    expect(old?.replaced_at).toBeInstanceOf(Date);

    // The reviewer's history is the reason the first file is still there.
    const keys = (await Promise.all([documentRow(firstId), documentRow(secondId)])).map((row) =>
      String(row?.storage_key),
    );
    expect(await storedKeys()).toEqual([...keys].sort());

    const currents = await testKnex('student_documents')
      .where({ application_id: draft.id, document_type: 'photo', is_current: true })
      .select('id');
    expect(currents).toHaveLength(1);
    expect(currents[0]?.id).toBe(secondId);
  });

  it('leaves one current photo when two uploads race', async () => {
    const student = await registerStudent(app, { seed: 48 });
    const draft = await openDraft(app, student.token);

    // Two pooled connections, so the outcome depends on real timing and both branches are
    // legal: if the second transaction sees the first row it locks and supersedes it (two
    // 201s), and if it sees nothing it loses on the partial unique index, answers 409 and
    // deletes the file it had already written. What must never happen is two current rows, or
    // a file on disk that no row describes.
    const [a, b] = await Promise.all([
      upload(app, student.token, draft.id, 'photo', jpegBuffer(100, 100)),
      upload(app, student.token, draft.id, 'photo', jpegBuffer(110, 110)),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses.every((status) => status === 201 || status === 409)).toBe(true);
    expect(statuses.filter((status) => status === 201).length).toBeGreaterThanOrEqual(1);

    const rows = await testKnex('student_documents')
      .where({ application_id: draft.id, document_type: 'photo' })
      .select('version', 'is_current', 'storage_key');

    expect(rows.filter((row) => row.is_current)).toHaveLength(1);
    expect(new Set(rows.map((row) => row.version)).size).toBe(rows.length);
    expect(await storedKeys()).toEqual(rows.map((row) => String(row.storage_key)).sort());
  });

  it('holds one current photo beside one current signature', async () => {
    const student = await registerStudent(app, { seed: 49 });
    const draft = await openDraft(app, student.token);

    await upload(app, student.token, draft.id, 'photo', jpegBuffer());
    await upload(app, student.token, draft.id, 'signature', pngBuffer());
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(90, 90));

    const currents = await testKnex('student_documents')
      .where({ application_id: draft.id, is_current: true })
      .select('document_type', 'version');
    expect(
      currents
        .map((row) => [row.document_type, row.version])
        .sort((x, y) => String(x).localeCompare(String(y))),
    ).toEqual([
      ['photo', 2],
      ['signature', 1],
    ]);
  });

  it('refuses an upload once the application has been submitted', async () => {
    const student = await registerStudent(app, { seed: 50 });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer());
    await upload(app, student.token, draft.id, 'signature', pngBuffer());
    await request(app)
      .post(`${API}/applications/${draft.id}/submit`)
      .set('Authorization', `Bearer ${student.token}`)
      .send();

    const response = await upload(app, student.token, draft.id, 'photo', jpegBuffer(80, 80));
    expect(response.status).toBe(409);

    // Rejected before the provider was asked, so the disk still holds exactly two objects.
    expect(await storedKeys()).toHaveLength(2);
    expect(
      await testKnex('student_documents').where({ application_id: draft.id, version: 2 }),
    ).toHaveLength(0);
  });
});

describe('reading the stored bytes back', () => {
  it('streams the file to its owner, uncacheable, and refuses another student', async () => {
    const student = await registerStudent(app, { seed: 51 });
    const other = await registerStudent(app, { seed: 52, studentNumber: '2026-08003' });
    const draft = await openDraft(app, student.token);
    const bytes = pngBuffer(64, 48);

    const uploaded = await upload(app, student.token, draft.id, 'photo', bytes, {
      contentType: 'image/png',
    });
    const documentId = uploaded.body.document.id as string;

    const owner = await fetchBytes(app, `${API}/documents/${documentId}/content`, student.token);
    expect(owner.status).toBe(200);
    expect(owner.body).toEqual(bytes);
    expect(owner.headers['cache-control']).toBe('private, no-store');
    expect(owner.headers['x-content-type-options']).toBe('nosniff');
    expect(owner.headers['content-disposition']).toBe('inline; filename="photo-v1.png"');

    const stranger = await fetchBytes(app, `${API}/documents/${documentId}/content`, other.token);
    expect(stranger.status).toBe(403);
    expect(stranger.body.length).not.toBe(bytes.length);

    const anonymous = await request(app).get(`${API}/documents/${documentId}/content`);
    expect(anonymous.status).toBe(401);
  });

  it('lets an administrator review the metadata of a document they do not own', async () => {
    const student = await registerStudent(app, { seed: 53 });
    const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
    const uploaded = await upload(app, student.token, draft.id, 'photo', jpegBuffer());
    const admin = await seedAdmin(app);

    const metadata = await request(app)
      .get(`${API}/documents/${uploaded.body.document.id}`)
      .set('Authorization', `Bearer ${admin.token}`);

    expect(metadata.status).toBe(200);
    expect(metadata.body.document).toMatchObject({ id: uploaded.body.document.id });
    expect(JSON.stringify(metadata.body)).not.toContain('storage_key');

    const content = await fetchBytes(
      app,
      `${API}/documents/${uploaded.body.document.id}/content`,
      admin.token,
    );
    expect(content.status).toBe(200);
  });

  it('fails loudly when the row outlives the volume', async () => {
    const student = await registerStudent(app, { seed: 54 });
    const draft = await openDraft(app, student.token);
    const uploaded = await upload(app, student.token, draft.id, 'photo', jpegBuffer());
    const documentId = uploaded.body.document.id as string;

    await rm(storagePathFor(documentId, 'jpg'));

    // A plain request, not fetchBytes: this response is a JSON error, and the streaming helper
    // above deliberately parses every body as raw bytes.
    const response = await request(app)
      .get(`${API}/documents/${documentId}/content`)
      .set('Authorization', `Bearer ${student.token}`);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    // The row is still there - a missing file is an operator problem, not a student's.
    expect(await documentRow(documentId)).toBeTruthy();
  });
});
