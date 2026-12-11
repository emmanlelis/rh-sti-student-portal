import type { Express } from 'express';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from '../test-integration/support/db.js';
import { makeLiveApp, seedAdmin } from '../test-integration/support/live-app.js';
import { nextEmail } from './support/ids.js';
import {
  countRows,
  exceptColumn,
  expectConstraint,
  expectGuardRefusal,
  insertCard,
  snapshotVisitor,
  type Row,
} from './support/rfid-db.js';

/**
 * VW-1 - the presented document, executed by PostgreSQL.
 *
 * `backend/test/visitor-presented-id-schema-contract.test.ts` reads this migration as text and proves
 * the rules are stated: the nullable columns, the two pairing CHECKs, the widened whitelist, the single
 * exception a revoked pass grants a hand-back, and the guard restored verbatim on the way down. What only
 * a live database answers is whether those statements say what they are meant to say - and a trigger
 * whose branch order differs from its intent is exactly the defect a text reading cannot see. Four
 * things are measured here rather than asserted there:
 *
 * - **which refusal speaks.** The guard tests seven conditions in a row, and a write can be illegal in
 *   two of them at once. The sentences below are the ones PostgreSQL actually answers with, named in
 *   full, because a rule that is shadowed by an earlier branch is a rule the desk never reads. The
 *   case that found the ordering this file now pins was a Return carrying `id_returned_at` with nobody
 *   named behind it: it must be refused as an unattributed hand-back, not as a release written on an
 *   open pass.
 * - **that a legitimate Return is not refused.** One statement closes the pass and hands the document
 *   back, and the whole design fails if the guard answers it with its own cleverness.
 * - **that the exception is narrow.** A revoked row with no stamp yet accepts a hand-back exactly once,
 *   and nothing else - not its state, not its window, not the document it was booked with. A row closed
 *   as served accepts none, which is the half of the rule a text reading of `OLD.status <> 'active'`
 *   would have let through.
 * - **that a departure does not spoil the release.** `id_returned_by` is the column an account deletion
 *   blanks, so the pairing CHECK is one-way about it, and the row a deletion leaves behind is the row
 *   the CHECK must accept.
 * - **that the legacy book still opens.** 204 visits on this database were booked before the school
 *   kept custody, with both columns NULL, and every one of them must still be closeable.
 *
 * `rh_sti_id_rfid_test` is never reset, so every assertion is about a row this file wrote, addressed by
 * its own id. The rows stay: they are the evidence that a visit can carry a document, which is what the
 * feature is for.
 */

const SIX_HOURS = 6 * 3_600_000;

let app: Express;
let desk: { id: string };

beforeAll(async () => {
  app = makeLiveApp();
  desk = await seedAdmin(app, await nextEmail('desk'));
});

/** Books a visit straight into the table, which is the only door a document has until G2 opens one. */
async function book(columns: Row = {}): Promise<string> {
  const [row] = await testKnex('visitors')
    .insert({
      full_name: 'Nelia Cruz',
      host: 'Registrar',
      purpose: 'Transcript request',
      rfid_card_id: await insertCard({ registeredBy: desk.id, stockStatus: 'visitor_pass' }),
      valid_from: new Date(Date.now() - 60_000),
      valid_until: new Date(Date.now() + SIX_HOURS),
      issued_by: desk.id,
      issued_by_role: 'admin',
      presented_id_type: 'passport',
      presented_id_number: 'PS1234567',
      ...columns,
    })
    .returning('id');

  return String(row?.id);
}

/**
 * The two writes the book makes, with the account they name.
 *
 * The actor is a parameter because one of the claims below is about a departure: the columns a visit
 * points at decide how many referential passes a `DELETE FROM users` has to make, and a fixture that
 * attributed everything to the desk could not show it.
 */
const CLOSED = (as: 'returned' | 'revoked', by: string = desk.id): Row => ({
  status: as,
  closed_at: new Date(),
  closed_by: by,
  closed_by_role: 'admin',
});

const handedBack = (by: string = desk.id): Row => ({
  id_returned_at: new Date(),
  id_returned_by: by,
  id_returned_by_role: 'admin',
});

async function visit(id: string): Promise<Row> {
  return snapshotVisitor(id);
}

describe('a visit carries the document it was booked with', () => {
  it('writes the pair on the row and reads both back', async () => {
    const id = await book();
    const row = await visit(id);

    expect(row.presented_id_type).toBe('passport');
    expect(row.presented_id_number).toBe('PS1234567');
    expect(row.status).toBe('active');
  });

  it('leaves a visit booked before the book kept custody empty in both columns', async () => {
    // The 204 rows this database already holds look exactly like this one, which is why the columns
    // arrived nullable: a school cannot say what a visitor carried in October.
    const id = await book({ presented_id_type: null, presented_id_number: null });
    const row = await visit(id);

    expect(row.presented_id_type).toBeNull();
    expect(row.presented_id_number).toBeNull();
  });

  it('refuses half a pair in either direction', async () => {
    // A type with no number claims a document the office cannot produce; a number with no type claims
    // one it cannot name. Both are worse than the blank, and the CHECK reads the two columns alone.
    await expectConstraint(
      () => book({ presented_id_number: null }),
      'visitors_presented_id_pairing',
    );
    await expectConstraint(
      () => book({ presented_id_type: null }),
      'visitors_presented_id_pairing',
    );
  });

  it('refuses a document the eight words do not name', async () => {
    await expectConstraint(
      () => book({ presented_id_type: 'library_card' }),
      'visitors_presented_id_type_domain',
    );
  });

  it('puts no ceiling on the number in the table, because the request schema carries it', async () => {
    const long = 'A'.repeat(200);
    const id = await book({ presented_id_number: long });

    expect(String((await visit(id)).presented_id_number)).toBe(long);
  });
});

describe('a Return hands the pass and the document back in one statement', () => {
  it('closes the visit and releases the document together', async () => {
    const id = await book();
    await testKnex('visitors')
      .where({ id })
      .update({ ...CLOSED('returned'), ...handedBack() });

    const row = await visit(id);
    expect(row.status).toBe('returned');
    expect(row.closed_by).toBe(desk.id);
    expect(row.id_returned_at instanceof Date).toBe(true);
    expect(row.id_returned_by).toBe(desk.id);
    expect(row.id_returned_by_role).toBe('admin');
  });

  it('still closes a visit that has nothing to hand back', async () => {
    // Admitted, not demanded. A CHECK of the shape "returned means the document went back" would be
    // violated by every pass closed before this migration, and this route is live today.
    const id = await book({ presented_id_type: null, presented_id_number: null });
    await testKnex('visitors').where({ id }).update(CLOSED('returned'));

    const row = await visit(id);
    expect(row.status).toBe('returned');
    expect(row.id_returned_at).toBeNull();
  });

  it('refuses a release written on a pass that stays open', async () => {
    const id = await book();

    await expectGuardRefusal(
      () => testKnex('visitors').where({ id }).update(handedBack()),
      'an open pass keeps the presented ID; it is handed back in the statement that ends the visit',
    );

    expect((await visit(id)).id_returned_at).toBeNull();
  });

  it('refuses a hand-back that names no one behind it', async () => {
    // The write that found the guard's branch order: a close carrying a release with nobody named must
    // be refused as the unattributed hand-back it is, not as a release written on an open pass.
    const id = await book();

    await expectGuardRefusal(
      () =>
        testKnex('visitors')
          .where({ id })
          .update({ ...CLOSED('returned'), id_returned_at: new Date(), id_returned_by: desk.id }),
      'returning a presented ID names when, who and in what capacity; one of them is missing',
    );
  });

  it('refuses to release a document inside a revoke', async () => {
    // A revoke is a refusal. The visitor leaves with the pass taken and the ID still in the drawer, and
    // giving it back is a separate act with its own name on it.
    const id = await book();

    await expectGuardRefusal(
      () =>
        testKnex('visitors')
          .where({ id })
          .update({ ...CLOSED('revoked'), ...handedBack() }),
      'a revoked pass leaves the presented ID held; it is given back as its own act, not inside the revoke',
    );

    const row = await visit(id);
    expect(row.status).toBe('active');
    expect(row.id_returned_at).toBeNull();
  });
});

describe('a revoked visit can still give a document back', () => {
  it('records the recovery of an ID held against a visit that was revoked', async () => {
    const id = await book();
    await testKnex('visitors').where({ id }).update(CLOSED('revoked'));
    const closed = await visit(id);
    expect(closed.id_returned_at).toBeNull();

    await testKnex('visitors').where({ id }).update(handedBack());

    const recovered = await visit(id);
    expect(recovered.status, 'the recovery is not a change of verdict').toBe('revoked');
    expect(recovered.presented_id_number).toBe('PS1234567');
    expect(recovered.id_returned_at instanceof Date).toBe(true);
    expect(recovered.id_returned_by).toBe(desk.id);
    expect(recovered.id_returned_by_role).toBe('admin');
  });

  it('refuses a second hand-back on a revoked row that already carries one', async () => {
    // Two dates for one release is a book that cannot say which is true. The row here is revoked, so
    // the status clause is satisfied and the stamp clause is the only thing left refusing the write -
    // which is the difference between the exception being "once" and being "while the drawer is open".
    const id = await book();
    await testKnex('visitors').where({ id }).update(CLOSED('revoked'));
    await testKnex('visitors').where({ id }).update(handedBack());
    const released = await visit(id);
    expect(
      released.id_returned_at instanceof Date,
      'the row carries a stamp to be refused a second',
    ).toBe(true);

    await expectGuardRefusal(
      () =>
        testKnex('visitors')
          .where({ id })
          .update({
            id_returned_at: new Date(0),
            id_returned_by: desk.id,
            id_returned_by_role: 'admin',
          }),
      'a revoked pass is not edited: the book keeps the visit as it ended, and only the recovery of an ID still held against a revoked visit may be added to it',
    );

    expect(await visit(id)).toEqual(released);
  });

  it('refuses to bring a visit closed as served up to date', async () => {
    // The consequence of the status clause: a returned row with no stamp was written by a desk that did
    // not keep documents, and no later write may add one. The exception is for the visitor thrown out
    // whose passport is still in the drawer, and for nobody else - so a legacy visit stays as it was
    // written rather than be repaired from memory by whoever notices first.
    const id = await book();
    await testKnex('visitors').where({ id }).update(CLOSED('returned'));

    await expectGuardRefusal(
      () => testKnex('visitors').where({ id }).update(handedBack()),
      'a returned pass is not edited: the book keeps the visit as it ended, and only the recovery of an ID still held against a revoked visit may be added to it',
    );

    expect((await visit(id)).id_returned_at).toBeNull();
  });

  it('refuses a recovery that moves the state, the window or the document with it', async () => {
    const id = await book();
    await testKnex('visitors').where({ id }).update(CLOSED('revoked'));
    const closed = await visit(id);

    await expectGuardRefusal(
      () =>
        testKnex('visitors')
          .where({ id })
          .update({ status: 'active', ...handedBack() }),
      // The row is revoked, so the exception is reached and refused by its own subset test rather than
      // by the status clause: an ending may not ride along with a recovery.
      'a revoked pass is not edited: the book keeps the visit as it ended, and only the recovery of an ID still held against a revoked visit may be added to it',
    );

    await expectGuardRefusal(
      () =>
        testKnex('visitors')
          .where({ id })
          .update({ valid_until: new Date(Date.now() + SIX_HOURS * 2), ...handedBack() }),
      // The changed list names every column of the write, in the table's own order, and not just the
      // one that put the statement outside the whitelist.
      'a visitor record is not rewritten once issued (changed: valid_until, id_returned_at, id_returned_by, id_returned_by_role)',
    );

    // The row a closed visit sits on with its document still in the drawer, unchanged by both refusals.
    expect(closed.id_returned_at).toBeNull();
    expect(await visit(id)).toEqual(closed);
  });

  it('refuses to revise what the visitor handed over, on an open pass too', async () => {
    const id = await book();
    const before = await visit(id);

    await expectGuardRefusal(
      () => testKnex('visitors').where({ id }).update({ presented_id_number: 'PS7654321' }),
      'a visitor record is not rewritten once issued (changed: presented_id_number)',
    );

    expect(await visit(id)).toEqual(before);
  });
});

describe('the table holds a release to its own rule', () => {
  it('refuses a hand-back that names who without saying when', async () => {
    // The guard is a BEFORE UPDATE machine, so a row arriving already attributed to a hand and to no
    // moment is the table's to refuse. This is the arm the account deletion is written around: it
    // forbids an event-less name, never a name-less event, and so is never violated by a departure.
    await expectConstraint(() => book({ id_returned_by: desk.id }), 'visitors_id_return_pairing');
  });
});

describe('what a departure does to a hand-back', () => {
  it('blanks the release alone, and keeps the capacity that signed it', async () => {
    // Issued and closed by the desk, released by the clerk: the departing account is the one column
    // this visit points at, so the claim "one pass, one column" has nothing else riding on it.
    const clerk = await seedAdmin(app, await nextEmail('clerk'));
    const id = await book();
    // One statement, because only one statement is legal: a `returned` row may not be given a stamp
    // afterwards, so the release rides with the close exactly as the desk's Return button sends it.
    await testKnex('visitors')
      .where({ id })
      .update({ ...CLOSED('returned'), ...handedBack(clerk.id) });
    const before = await visit(id);

    await testKnex('users').where({ id: clerk.id }).del();

    const after = await visit(id);
    expect(after.id_returned_by).toBeNull();
    // The document went back, and that does not stop being true because the account that wrote it is
    // gone - which is also why the pairing CHECK reads the role and never the person.
    expect(after.id_returned_by_role).toBe('admin');
    expect(after.id_returned_at instanceof Date).toBe(true);
    expect(exceptColumn(after, 'id_returned_by', 'updated_at')).toEqual(
      exceptColumn(before, 'id_returned_by', 'updated_at'),
    );
  });

  it('takes three passes when one departure erases three attributions', async () => {
    const clerk = await seedAdmin(app, await nextEmail('clerk'));
    const id = await book({ issued_by: clerk.id });
    await testKnex('visitors')
      .where({ id })
      .update({ ...CLOSED('returned', clerk.id), ...handedBack(clerk.id) });

    await testKnex('users').where({ id: clerk.id }).del();

    const after = await visit(id);
    expect(after.issued_by).toBeNull();
    expect(after.closed_by).toBeNull();
    expect(after.id_returned_by).toBeNull();
    // Each foreign key does its own work, so the guard's one-column rule is satisfied three times over
    // rather than broken by a statement that blanks a row. The capacities are not nullable by FK and
    // stay where they were written.
    expect(after.issued_by_role).toBe('admin');
    expect(after.closed_by_role).toBe('admin');
    expect(after.id_returned_by_role).toBe('admin');
    expect(after.status).toBe('returned');
    expect(after.presented_id_type).toBe('passport');
  });

  it('refuses an authored blanking of a hand-back, which only a departure may do', async () => {
    const id = await book();
    await testKnex('visitors')
      .where({ id })
      .update({ ...CLOSED('returned'), ...handedBack() });

    await expectGuardRefusal(
      () => testKnex('visitors').where({ id }).update({ id_returned_by: null }),
      'a returned pass is not edited: the book keeps the visit as it ended, and only the recovery of an ID still held against a revoked visit may be added to it',
    );
  });
});

describe('the book keeps what it kept', () => {
  it('leaves the visits that were already here in the book', async () => {
    const before = await countRows('visitors');
    const id = await book();

    expect(await countRows('visitors')).toBe(before + 1);
    expect((await visit(id)).status).toBe('active');
  });
});
