import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  clampCardFraming,
  FRAMING_PAN_STEP,
  FRAMING_ZOOM_STEP,
  MAX_FRAMING_ZOOM,
  MIN_FRAMING_ZOOM,
  maxPanForZoom,
  type CardFraming,
} from '@rh-sti/shared';

import { sqlErrorCode, testKnex } from './support/db.js';
import {
  API,
  COMPLETE_INFORMATION,
  makeLiveApp,
  openDraft,
  registerStudent,
  seedAdmin,
  upload,
  verifyStudent,
  type RegisteredStudent,
} from './support/live-app.js';
import { advanceCard, submitApplication } from './support/replacement-fixture.js';
import { jpegBuffer, pngBuffer } from '../test/support/image-fixtures.js';

/**
 * The desk framing the two pictures on a card, against PostgreSQL.
 *
 * `backend/test/id-records-framing.test.ts` proves the guard order, the vocabulary and the clamp
 * arithmetic on the in-memory fake. Four things can only be measured on the database this feature
 * writes to:
 *
 * - **whether the clamp and the CHECK agree at every stop the slider reaches.** The two rules are
 *   written twice - once in `card-framing.ts`, once in the migration - and the unit suite can only
 *   compare the formulas. Here the desk is asked for the widest pan its own bound allows at each of
 *   the sixty-one zooms, and the write either lands or the transaction is refused. A clamp one
 *   hundredth too generous is a 500 on a card somebody is holding; one too tight is a face the card
 *   could have printed and the desk was never offered. Both are checked, in both directions: the
 *   value the API stores, and the same value plus one step pushed straight at the table by SQL.
 * - **whether the six numbers come back as the same six numbers.** `numeric` reaches node-postgres
 *   as a string, and the desk's preview is built from JSON numbers. A read surface that forgot a
 *   column in its select list shows up here as `null` and nowhere else - the fake carries every
 *   column, because the fake *is* the row.
 * - **what the precision costs.** Two decimals is what the columns hold, so a request with more is
 *   stored with fewer, and a preview built from the response is the only preview that matches the
 *   plastic.
 * - **whether a framing survives the rest of the card's life.** Printing, readiness and the
 *   hand-over each write this row; none of them is asked to preserve six columns, so the claim that
 *   a reprint next term matches the card that was handed over is measured across all four.
 *
 * Everything is earned through routes: registration, the two uploads, the verification, the submit,
 * the approval, `POST /id-records`. The only status supplied is the one no route of this file's
 * reaches, named where it happens.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to frame a card on "${name}".`);
  }
});

type Row = Record<string, unknown>;

const PHOTO: CardFraming = { zoom: 1.4, offsetX: -0.2, offsetY: 0.1 };
const SIGNATURE: CardFraming = { zoom: 1, offsetX: 0.3, offsetY: -0.2 };

/** The six columns, exactly as the catalogue returns them. */
const FRAMING_COLUMNS = [
  'photo_zoom',
  'photo_offset_x',
  'photo_offset_y',
  'signature_zoom',
  'signature_offset_x',
  'signature_offset_y',
] as const;

type Desk = {
  readonly student: RegisteredStudent;
  readonly adminToken: string;
  readonly applicationId: string;
  readonly recordId: string;
};

function framingRequest(token: string, recordId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`${API}/id-records/${recordId}/framing`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

async function framingRow(
  recordId: string,
): Promise<Record<(typeof FRAMING_COLUMNS)[number], string>> {
  const row = await testKnex('id_records').where({ id: recordId }).first<Record<string, unknown>>();
  if (!row) throw new Error(`No card ${recordId}.`);
  return Object.fromEntries(
    FRAMING_COLUMNS.map((column) => [column, String(row[column])]),
  ) as Record<(typeof FRAMING_COLUMNS)[number], string>;
}

/** The whole row, for "nothing but the framing moved". */
async function cardRow(recordId: string): Promise<Row> {
  const row = await testKnex('id_records').where({ id: recordId }).first();
  if (!row) throw new Error(`No card ${recordId}.`);
  return row as Row;
}

/** A write aimed at the table rather than the API, to ask what the CHECK itself says. */
async function storeFramingDirectly(
  recordId: string,
  patch: Record<string, unknown>,
): Promise<'stored' | string> {
  try {
    await testKnex('id_records').update(patch).where({ id: recordId });
    return 'stored';
  } catch (error) {
    const code = sqlErrorCode(error);
    if (code !== '23514') throw error;
    return String((error as { constraint?: unknown }).constraint);
  }
}

async function approvedApplicationOf(
  student: RegisteredStudent,
  adminToken: string,
): Promise<string> {
  const draft = await openDraft(app, student.token, COMPLETE_INFORMATION);
  await upload(app, student.token, draft.id, 'photo', jpegBuffer(220, 280));
  await upload(app, student.token, draft.id, 'signature', pngBuffer(260, 90));
  await verifyStudent(app, adminToken, student.studentId);
  await submitApplication(app, student.token, draft.id);

  const decided = await request(app)
    .post(`${API}/applications/${draft.id}/decision`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'approve' });

  if (decided.status !== 200) {
    throw new Error(`Approval failed: ${decided.status} ${JSON.stringify(decided.body)}`);
  }

  return draft.id;
}

/** A student, the office's judgement, and the card the desk is now holding. */
async function cardOnTheDesk(): Promise<Desk> {
  const student = await registerStudent(app);
  const admin = await seedAdmin(app);
  const applicationId = await approvedApplicationOf(student, admin.token);

  const created = await request(app)
    .post(`${API}/id-records`)
    .set('Authorization', `Bearer ${admin.token}`)
    .send({ applicationId });

  if (created.status !== 200) {
    throw new Error(`Card creation failed: ${created.status} ${JSON.stringify(created.body)}`);
  }

  return {
    student,
    adminToken: admin.token,
    applicationId,
    recordId: String(created.body.record.id),
  };
}

describe('a framing the desk saves', () => {
  it('lands in the six columns and comes back as the same six numbers', async () => {
    const desk = await cardOnTheDesk();
    expect(await framingRow(desk.recordId)).toEqual({
      photo_zoom: 'null',
      photo_offset_x: 'null',
      photo_offset_y: 'null',
      signature_zoom: 'null',
      signature_offset_x: 'null',
      signature_offset_y: 'null',
    });

    const saved = await framingRequest(desk.adminToken, desk.recordId, {
      photo: PHOTO,
      signature: SIGNATURE,
    });

    expect(saved.status).toBe(200);
    expect(saved.body.record.framing).toEqual({ photo: PHOTO, signature: SIGNATURE });

    // `numeric` reaches node-postgres as a string, so this is the shape the columns really hold -
    // and the read surface has to turn it back into the numbers the preview multiplies.
    expect(await framingRow(desk.recordId)).toEqual({
      photo_zoom: '1.40',
      photo_offset_x: '-0.20',
      photo_offset_y: '0.10',
      signature_zoom: '1.00',
      signature_offset_x: '0.30',
      signature_offset_y: '-0.20',
    });

    const queue = await request(app)
      .get(`${API}/id-records?status=pending_print`)
      .set('Authorization', `Bearer ${desk.adminToken}`);
    expect(queue.status).toBe(200);
    const item = (queue.body.items as Row[]).find((row) => row.id === desk.recordId);
    expect(item?.framing).toEqual({ photo: PHOTO, signature: SIGNATURE });

    const me = await request(app)
      .get(`${API}/me`)
      .set('Authorization', `Bearer ${desk.student.token}`);
    expect(me.body.idRecords[0].framing).toEqual({ photo: PHOTO, signature: SIGNATURE });
  });

  it('holds only two decimals, which is what the preview is rebuilt from', async () => {
    const desk = await cardOnTheDesk();

    // A drag that ends between the steps, and a zoom the slider never lands on. The columns keep
    // two decimals either way, so the response - not the request - is what the desk must draw.
    const saved = await framingRequest(desk.adminToken, desk.recordId, {
      photo: { zoom: 2.3456, offsetX: 0.4039, offsetY: -0.001 },
      signature: null,
    });

    expect(saved.status).toBe(200);
    expect(saved.body.record.framing.photo).toEqual({
      zoom: 2.35,
      offsetX: 0.4,
      offsetY: 0,
    });
    expect(await framingRow(desk.recordId)).toMatchObject({
      photo_zoom: '2.35',
      photo_offset_x: '0.40',
      photo_offset_y: '0.00',
    });
    // The half the desk left out of the save stays unframed, and the read says so in both spellings.
    expect(saved.body.record.framing.signature).toBeNull();
    expect(await framingRow(desk.recordId)).toMatchObject({ signature_zoom: 'null' });
  });

  it('writes the framing and nothing else about the card', async () => {
    const desk = await cardOnTheDesk();
    const before = await cardRow(desk.recordId);
    const ledger = await countWhere('application_status_history', {
      application_id: desk.applicationId,
    });

    expect(
      (
        await framingRequest(desk.adminToken, desk.recordId, {
          photo: PHOTO,
          signature: SIGNATURE,
        })
      ).status,
    ).toBe(200);

    const after = await cardRow(desk.recordId);
    for (const [column, value] of Object.entries(before)) {
      if ((FRAMING_COLUMNS as readonly string[]).includes(column)) continue;
      // `updated_at` is the one honest exception: the row changed, on purpose, by an act of the
      // office, and the card's own trigger says so.
      if (column === 'updated_at') {
        expect((value as Date).getTime()).toBeLessThan((after[column] as Date).getTime());
        continue;
      }
      expect(after[column], `${column} moved with the framing`).toEqual(value);
    }

    // Neither of the two logs this transaction could have written into: framing is not a decision
    // about the request, and not a pass at the printer.
    expect(
      await countWhere('application_status_history', { application_id: desk.applicationId }),
    ).toBe(ledger);
    expect(await countWhere('id_print_events', { id_record_id: desk.recordId })).toBe(0);
    expect(after.status).toBe('pending_print');
  });

  it('gives the box back when the desk unframes it', async () => {
    const desk = await cardOnTheDesk();
    await framingRequest(desk.adminToken, desk.recordId, { photo: PHOTO, signature: SIGNATURE });

    const cleared = await framingRequest(desk.adminToken, desk.recordId, {
      photo: null,
      signature: null,
    });

    expect(cleared.status).toBe(200);
    expect(cleared.body.record.framing).toEqual({ photo: null, signature: null });
    // Six NULLs, not six zeroes: "nobody framed this" and "somebody framed it and left it alone"
    // print the same card and mean different things, and only one of them is a claim about a desk.
    expect(Object.values(await framingRow(desk.recordId))).toEqual(Array(6).fill('null'));
  });
});

describe('the clamp and the CHECK, at every stop the slider reaches', () => {
  it('stores the widest pan its own bound offers, and the table refuses one step more', async () => {
    const desk = await cardOnTheDesk();

    for (let zoom = MIN_FRAMING_ZOOM; zoom <= MAX_FRAMING_ZOOM + 1e-9; zoom += FRAMING_ZOOM_STEP) {
      const asked = Math.round(zoom * 100) / 100;
      const bound = maxPanForZoom(asked, 'cover');
      // At 1x the bound is zero, and a zero pan has one spelling in JSON - which is worth as much as
      // the rest of this loop, because two cards framed by two different drags have to compare equal.
      const up = bound === 0 ? 0 : -bound;

      const saved = await framingRequest(desk.adminToken, desk.recordId, {
        photo: { zoom: asked, offsetX: bound, offsetY: -bound },
        signature: null,
      });

      expect(saved.status, `${asked}x was refused`).toBe(200);
      expect(saved.body.record.framing.photo).toEqual({ zoom: asked, offsetX: bound, offsetY: up });
      expect(await framingRow(desk.recordId)).toMatchObject({
        photo_zoom: asked.toFixed(2),
        photo_offset_x: bound.toFixed(2),
        photo_offset_y: up.toFixed(2),
      });

      // The other direction, which is the half that makes this a bound rather than a habit: the same
      // row, one step further out, pushed straight at the table. If the API ever answers a wider pan
      // than the CHECK admits, this is where the build stops.
      expect(
        await storeFramingDirectly(desk.recordId, {
          photo_zoom: asked.toFixed(2),
          photo_offset_x: (bound + FRAMING_PAN_STEP).toFixed(2),
          photo_offset_y: (-bound - FRAMING_PAN_STEP).toFixed(2),
        }),
      ).toBe('id_records_photo_framing_whole');
    }

    // Sixty-one zooms, one card, one row - the loop rewrote the same framing rather than stacking
    // anything up.
    expect(await countRows('id_records')).toBe(1);
  });

  it('pulls a request the columns would refuse back inside the card instead of failing', async () => {
    const desk = await cardOnTheDesk();

    // 1.2x buys a box-tenth of slack; the desk asked for four. The CHECK would have refused the
    // request outright, which on this route is a 500 in front of a card being printed.
    const saved = await framingRequest(desk.adminToken, desk.recordId, {
      photo: { zoom: 1.2, offsetX: 0.4, offsetY: -0.4 },
      signature: { zoom: 3, offsetX: 1.2, offsetY: 0 },
    });

    expect(saved.status).toBe(200);
    expect(saved.body.record.framing).toEqual({
      photo: { zoom: 1.2, offsetX: 0.1, offsetY: -0.1 },
      signature: { zoom: 3, offsetX: 0.5, offsetY: 0 },
    });

    const stored = await framingRow(desk.recordId);
    expect(stored).toMatchObject({
      photo_offset_x: '0.10',
      photo_offset_y: '-0.10',
      signature_offset_x: '0.50',
    });
    // What the caller asked for, sent to the table the way a writer that forgot to clamp would: the
    // refusal this route exists to avoid, demonstrated on the row it would have hit.
    expect(
      await storeFramingDirectly(desk.recordId, {
        photo_zoom: '1.20',
        photo_offset_x: '0.40',
        photo_offset_y: '-0.40',
      }),
    ).toBe('id_records_photo_framing_whole');
    // and the bound the service used is the tightest legal one, not a rounding accident.
    expect(
      await storeFramingDirectly(desk.recordId, {
        photo_zoom: '1.20',
        photo_offset_x: '0.11',
        photo_offset_y: '0.00',
      }),
    ).toBe('id_records_photo_framing_whole');
    expect(clampCardFraming({ zoom: 1.2, offsetX: 0.4, offsetY: -0.4 }, 'cover')).toEqual({
      zoom: 1.2,
      offsetX: 0.1,
      offsetY: -0.1,
    });
  });
});

describe('a framing that outlives the save', () => {
  it('prints, goes ready and leaves the office with the picture where the desk put it', async () => {
    const desk = await cardOnTheDesk();
    expect(
      (await framingRequest(desk.adminToken, desk.recordId, { photo: PHOTO, signature: null }))
        .status,
    ).toBe(200);

    const printed = await request(app)
      .post(`${API}/id-records/${desk.recordId}/print`)
      .set('Authorization', `Bearer ${desk.adminToken}`)
      .send({ result: 'printed_ok' });
    expect(printed.status).toBe(200);
    expect(printed.body.record.framing).toEqual({ photo: PHOTO, signature: null });

    expect(
      (
        await request(app)
          .post(`${API}/id-records/${desk.recordId}/ready-for-release`)
          .set('Authorization', `Bearer ${desk.adminToken}`)
      ).status,
    ).toBe(200);
    await advanceCard(app, desk.adminToken, desk.recordId, 'released');

    // A reprint reads the row, so this is the claim the whole feature rests on measured four writes
    // later: the card that left the office and the card the same row produces next term agree.
    expect(await framingRow(desk.recordId)).toMatchObject({
      photo_zoom: '1.40',
      photo_offset_x: '-0.20',
      photo_offset_y: '0.10',
      signature_zoom: 'null',
    });

    const refused = await framingRequest(desk.adminToken, desk.recordId, {
      photo: { zoom: 2, offsetX: 0.5, offsetY: 0 },
      signature: null,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ID_RECORD_NOT_FRAMEABLE');
    expect(await framingRow(desk.recordId)).toMatchObject({ photo_zoom: '1.40' });
  });
});

async function countRows(table: string): Promise<number> {
  const row = await testKnex(table).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}

async function countWhere(table: string, where: Record<string, unknown>): Promise<number> {
  const row = await testKnex(table).where(where).count('* as n').first<{ n: string }>();
  return Number(row?.n ?? 0);
}
