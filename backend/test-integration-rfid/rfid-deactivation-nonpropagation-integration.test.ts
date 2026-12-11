import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import { API, makeLiveApp } from '../test-integration/support/live-app.js';
import { createReleasedCardFixture } from '../test-integration/support/replacement-fixture.js';
import { nextEmail, nextStudentNumber } from './support/ids.js';
import { insertAssignment, insertCard, snapshotRow } from './support/rfid-db.js';

/**
 * Phase 6D G1 - a card withdrawn from circulation while its student holds a live RFID credential.
 *
 * `backend/test-integration/deactivation-integration.test.ts` proves what the withdrawal writes and
 * what it refuses, and it measures the promise of "zero writes outside one row" against snapshots of
 * the five tables that transaction could have spoken to. This file adds the sixth and seventh to that
 * list, on the only database that can hold them: `rfid_cards` and `rfid_assignments`.
 *
 * The ruling behind it is that the RFID credential is a fact about the *student*, not about the card
 * the office printed, so withdrawing a printed card says nothing about the tag in that student's
 * pocket, and the two tables must not move - not their statuses, not their metadata, not even
 * `updated_at`, which is the column a "nothing happened here" claim usually fails on because a stamp
 * is easy to write and hard to notice.
 *
 * What is earned and what is supplied, named as the rest of the suite names it:
 *
 * - the released card, its application, its print log, the desk's administrator and the student are
 *   all earned through the routes, by the same fixture the 6B and 6C suites use;
 * - the RFID card and its live assignment are written by direct SQL, and they have to be: G1 ships
 *   the register with no writer at all, because the issuance route that would create an assignment is
 *   G2's work. Nothing in this repository can currently put a row in either table through a route, so
 *   supplying them is the only honest option and the row's status is exactly what G2 will be
 *   required to produce.
 *
 * The identities the fixture draws come from `support/ids.ts` rather than the shared suite's
 * per-process counters, because this database keeps what it is given and a reused email or student
 * number would collide with the row an earlier run left behind.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

describe('what a withdrawal does not do to the register', () => {
  it('withdraws the card and leaves both RFID rows exactly as they were, stamp included', async () => {
    const fixture = await createReleasedCardFixture(app, {
      email: await nextEmail('student'),
      studentNumber: await nextStudentNumber(),
      adminEmail: await nextEmail('registrar'),
    });

    const cardId = await insertCard({ registeredBy: fixture.admin.id });
    const assignmentId = await insertAssignment({
      cardId,
      studentId: fixture.studentId,
      assignedBy: fixture.admin.id,
    });

    const cardBefore = await snapshotRow('rfid_cards', cardId);
    const assignmentBefore = await snapshotRow('rfid_assignments', assignmentId);

    const response = await request(app)
      .post(`${API}/id-records/${fixture.recordId}/deactivate`)
      .set('Authorization', `Bearer ${fixture.admin.token}`);

    expect(response.status).toBe(200);

    // The withdrawal happened. A test that only looked at the RFID tables would pass on a route that
    // refused to act, and "untouched because nothing was allowed to run" is not the claim here.
    const record = await testKnex('id_records').where({ id: fixture.recordId }).first<{
      status: string;
      deactivated_at: Date | null;
      deactivated_by: string | null;
    }>();
    expect(record?.status).toBe('deactivated');
    expect(record?.deactivated_at instanceof Date).toBe(true);
    expect(record?.deactivated_by).toBe(fixture.admin.id);

    expect(await snapshotRow('rfid_cards', cardId)).toEqual(cardBefore);
    expect(await snapshotRow('rfid_assignments', assignmentId)).toEqual(assignmentBefore);

    expect((await snapshotRow('rfid_cards', cardId)).stock_status).toBe('in_stock');
    expect((await snapshotRow('rfid_assignments', assignmentId)).status).toBe('assigned');
  });
});
