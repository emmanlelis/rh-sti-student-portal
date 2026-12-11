import { readFile } from 'node:fs/promises';

import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { jpegBuffer, pdfBuffer, signedPdfBuffer } from '../test/support/image-fixtures.js';
import { storagePathFor, testKnex } from './support/db.js';
import {
  API,
  fetchBytes,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
} from './support/live-app.js';

/**
 * The affidavit of loss on a real volume and in a real row.
 *
 * `image-validation.test.ts` proves the bytes are judged correctly and the contract test proves the
 * migration says what it means. Neither can prove the two agree: a PDF has to pass four database
 * CHECKs - the widened type list, the widened MIME list, a storage key ending `.pdf` and a
 * dimensions rule that accepts a page with no pixels - and all four are only exercised by an
 * INSERT. This file is that insert.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

async function documentRow(documentId: string) {
  return testKnex('student_documents').where({ id: documentId }).first();
}

describe('an affidavit of loss stored', () => {
  it('lands a PDF in the row and on disk with no pixels', async () => {
    const student = await registerStudent(app, { seed: 70 });
    const draft = await openDraft(app, student.token);
    const bytes = signedPdfBuffer();

    const response = await upload(app, student.token, draft.id, 'affidavit', bytes, {
      filename: 'affidavit of loss.pdf',
      contentType: 'application/pdf',
    });
    expect(response.status).toBe(201);
    expect(response.body.document).toMatchObject({
      documentType: 'affidavit',
      mimeType: 'application/pdf',
      widthPx: 0,
      heightPx: 0,
      version: 1,
      isCurrent: true,
    });

    const documentId = response.body.document.id as string;
    const row = await documentRow(documentId);
    expect(row).toMatchObject({
      application_id: draft.id,
      document_type: 'affidavit',
      mime_type: 'application/pdf',
      width_px: 0,
      height_px: 0,
      size_bytes: bytes.length,
    });
    expect(row?.storage_key).toBe(`documents/${documentId.slice(0, 2)}/${documentId}.pdf`);
    expect(await readFile(storagePathFor(documentId, 'pdf'))).toEqual(bytes);
  });

  it('sits beside a photograph and a signature as its own current document', async () => {
    const student = await registerStudent(app, { seed: 71 });
    const draft = await openDraft(app, student.token);

    await upload(app, student.token, draft.id, 'photo', jpegBuffer(100, 100));
    await upload(app, student.token, draft.id, 'signature', jpegBuffer(120, 40));
    const affidavit = await upload(app, student.token, draft.id, 'affidavit', signedPdfBuffer());

    // The partial unique index is on (application, type), so a page does not supersede a picture.
    const rows = await testKnex('student_documents')
      .where({ application_id: draft.id, is_current: true })
      .select('document_type', 'version');
    expect(
      rows
        .map((row) => [row.document_type, row.version])
        .sort((x, y) => String(x).localeCompare(String(y))),
    ).toEqual([
      ['affidavit', 1],
      ['photo', 1],
      ['signature', 1],
    ]);

    const documentId = affidavit.body.document.id as string;
    const served = await fetchBytes(app, `${API}/documents/${documentId}/content`, student.token);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe('application/pdf');
    expect(served.headers['content-disposition']).toBe('inline; filename="affidavit-v1.pdf"');
    expect(served.body).toEqual(signedPdfBuffer());
  });

  it('reaches the reviewer as the affidavit of the application', async () => {
    const student = await registerStudent(app, { seed: 72 });
    const office = await seedAdmin(app);
    const draft = await openDraft(app, student.token);
    const uploaded = await upload(app, student.token, draft.id, 'affidavit', signedPdfBuffer());

    const detail = await request(app)
      .get(`${API}/applications/${draft.id}`)
      .set('Authorization', `Bearer ${office.token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.application.documents.affidavit).toMatchObject({
      id: uploaded.body.document.id,
      documentType: 'affidavit',
      mimeType: 'application/pdf',
      widthPx: 0,
    });
  });

  it('refuses a PDF whose trailer never arrived, and writes nothing', async () => {
    const student = await registerStudent(app, { seed: 73 });
    const draft = await openDraft(app, student.token);

    // `pdfBuffer()` is a header and a body with no `%%EOF`: the attachment from a scan that
    // stopped halfway. Every CHECK below would have accepted it.
    const response = await upload(app, student.token, draft.id, 'affidavit', pdfBuffer());
    expect(response.status).toBe(422);
    expect(response.body.error.details[0].message).toMatch(/incomplete/iu);

    expect(await testKnex('student_documents').where({ application_id: draft.id })).toHaveLength(0);
  });

  it('refuses a document in the type the office did not ask for', async () => {
    const student = await registerStudent(app, { seed: 74 });
    const draft = await openDraft(app, student.token);
    await upload(app, student.token, draft.id, 'photo', jpegBuffer(100, 100));

    // The same bytes answer differently by the field they were sent under: a PDF is an affidavit,
    // never the photograph on a card.
    const asPhoto = await upload(app, student.token, draft.id, 'photo', signedPdfBuffer());
    expect(asPhoto.status).toBe(422);
    expect(asPhoto.body.error.details[0].message).toMatch(/photograph/iu);

    const rows = await testKnex('student_documents').where({ application_id: draft.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.document_type).toBe('photo');
  });
});
