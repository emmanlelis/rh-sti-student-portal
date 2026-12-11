import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VISITOR_ID_TYPES,
  VISITOR_TEXT_LIMITS,
  maskVisitorIdNumber,
  visitorIdTypeLabel,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * VW-1, read out of the migration instead of out of a database.
 *
 * What this migration decides is where the custody of a document lives: which two columns travel
 * together, which three may be added to a visit the book revoked, which columns nobody may
 * touch after the visit was booked, and what PostgreSQL is permitted to do to a hand-back after the
 * desk stopped writing it. Those are claims about statements, and they are provable from the text the
 * database was told. What they *do* to real rows is proved by `test:integration:rfid` against
 * `rh_sti_id_rfid_test`.
 *
 * Two traps shape the assertions below, and both are the nullable family this repository has been
 * bitten by before:
 *
 * - `visitors.id_returned_by` is `ON DELETE SET NULL`, so PostgreSQL will one day write a NULL into a
 *   row the desk stamped with a person in it. Any CHECK of the shape "a hand-back names who recorded
 *   it" would be violated by that referential action, which is why the pairing CHECK reads from
 *   `id_returned_by_role` and the guard admits exactly one column blanked at referential depth;
 * - a guard that restores itself on the way down must restore the *previous* function, not the one it
 *   replaced. `ORIGINAL_GUARD_FUNCTION` is compared against the previous migration's file rather than
 *   against a copy of itself, because a claim about verbatim restoration is worth nothing when both
 *   sides of the comparison live in the same document.
 */

const migrationUrl = new URL(
  '../src/db/migrations/20261129000001_visitor_presented_id.ts',
  import.meta.url,
);

const source = readFileSync(fileURLToPath(migrationUrl), 'utf8');

/** The migration whose guard this one replaces and, on the way down, restores. */
const previousUrl = new URL(
  '../src/db/migrations/20261127000001_visitor_pass_states.ts',
  import.meta.url,
);
const previousSource = readFileSync(fileURLToPath(previousUrl), 'utf8');

/** Comment lines argue in prose, and that prose names the very columns an absence claim is about. */
function statementsOf(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

function sectionOf(start: 'up' | 'down'): string {
  const from = source.indexOf(`export async function ${start}`);
  if (from === -1) throw new Error(`No ${start}() in this migration.`);

  const to = start === 'up' ? source.indexOf('export async function down') : source.length;
  return source.slice(from, to === -1 ? source.length : to);
}

const upSql = statementsOf(sectionOf('up'));
const downSql = statementsOf(sectionOf('down'));

/** Walk the balanced parentheses of one CHECK, and fail loudly if the constraint moved. */
function constraintBody(constraintName: string, text = upSql): string {
  const marker = `CONSTRAINT ${constraintName} CHECK (`;
  const start = text.indexOf(marker);
  if (start === -1) throw new Error(`CHECK constraint "${constraintName}" was not found.`);

  let cursor = start + marker.length;
  let depth = 1;
  while (cursor < text.length && depth > 0) {
    const character = text[cursor];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    cursor += 1;
  }

  return text.slice(start + marker.length, cursor - 1);
}

/** One top-level template literal, read verbatim - which is where the two guard versions are stored. */
function templateOf(name: string): string {
  const start = source.indexOf(`const ${name} = \``);
  if (start === -1) throw new Error(`No "${name}" template in this migration.`);

  const end = source.indexOf('`;', start);
  if (end === -1) throw new Error(`The "${name}" template is not closed.`);
  return source.slice(start, end);
}

/** Just the SQL of one guard: the CREATE line to the dollar quote that closes the body. */
function guardOf(text: string): string {
  const marker = 'CREATE OR REPLACE FUNCTION reject_visitor_pass_write()';
  const start = text.indexOf(marker);
  if (start === -1) throw new Error('No reject_visitor_pass_write() creation was found.');

  const end = text.indexOf('$fn$;', start);
  if (end === -1) throw new Error('The guard function is not closed by a dollar quote.');
  return text.slice(start, end + 5);
}

const UPDATED_GUARD = guardOf(templateOf('UPDATED_GUARD_FUNCTION'));
const RESTORED_GUARD = guardOf(templateOf('ORIGINAL_GUARD_FUNCTION'));
const PREVIOUS_GUARD = guardOf(previousSource);

/** A column as the migration's own ADD statement declares it, to the end of its line. */
function addedColumn(column: string): string {
  const match = upSql.match(new RegExp(`ADD COLUMN\\s+${column}[^\\n]*`, 'u'));
  if (!match) throw new Error(`Column "visitors.${column}" was not added in up().`);
  return match[0];
}

function literalsIn(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

/** One statement, read as a phrase, so a wrapped line and a single-line one compare the same way. */
function flat(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function quotedList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ');
}

/**
 * Every `changed <@ ARRAY[...]` the guard carries, in the order it tests them.
 *
 * The book has two, since this migration: the columns an authored write on an open pass may touch, and
 * the narrower set a closed pass will accept as a hand-back.
 */
function whitelists(body: string): string[][] {
  return [...body.matchAll(/changed\s*<@\s*ARRAY\[([^\]]+)\]/gu)].map((match) =>
    literalsIn(match[1] ?? ''),
  );
}

const CLOSING = ['status', 'closed_at', 'closed_by', 'closed_by_role'];
const HAND_BACK = ['id_returned_at', 'id_returned_by', 'id_returned_by_role'];

describe('the book learns what document was left at the counter', () => {
  it('adds five columns and creates no relation, because the table was cut for this', () => {
    expect(
      [...upSql.matchAll(/ADD COLUMN\s+([a-z_]+)/gu)].map((match) => match[1] as string),
    ).toEqual([
      'presented_id_type',
      'presented_id_number',
      'id_returned_at',
      'id_returned_by',
      'id_returned_by_role',
    ]);
  });

  it('leaves every column it adds empty, because nothing can say what a legacy visit carried', () => {
    // The decision the owner made on 2026-11-29, stated in SQL: the 204 visits this database already
    // keeps were booked by a desk that wrote the document on paper. A NOT NULL would have failed the
    // migration outright, and a DEFAULT would have invented an ID nobody collected.
    for (const column of ['presented_id_type', 'presented_id_number', 'id_returned_at']) {
      expect(addedColumn(column)).not.toContain('NOT NULL');
      expect(addedColumn(column)).not.toContain('DEFAULT');
    }
  });

  it('refuses to write a row it was not asked to write', () => {
    expect(upSql).not.toMatch(/UPDATE\s+visitors/u);
    expect(upSql).not.toMatch(/DELETE\s+FROM\s+visitors/u);
    expect(upSql).not.toContain('CREATE TABLE');
    expect(upSql).not.toContain('INSERT INTO');
  });

  it('names the document from the shared vocabulary, and the screen word beside it', () => {
    expect(constraintBody('visitors_presented_id_type_domain')).toContain(
      `IN (${quotedList(VISITOR_ID_TYPES)})`,
    );
    // A word the desk can choose and cannot render is a half-built feature, so the eight words are
    // checked against each other rather than against a list written a second time in this file.
    expect(new Set(VISITOR_ID_TYPES.map(visitorIdTypeLabel)).size).toBe(VISITOR_ID_TYPES.length);
    expect(VISITOR_ID_TYPES).toContain('other');
  });

  it('carries the number as text and puts no ceiling on it in the table', () => {
    // `visitors` declares full_name, host and purpose without a length CHECK, and this column follows
    // them: the ceiling is the request schema's `VISITOR_TEXT_LIMITS`, one number serving the form and
    // the API. A second ceiling here would be a second rule to forget to widen.
    expect(addedColumn('presented_id_number')).toContain('text');
    expect(flat(upSql)).not.toMatch(/presented_id_number[^)]*length\(/u);
    expect(VISITOR_TEXT_LIMITS.presentedIdNumber).toBe(40);
  });

  it('populates the pair together or not at all, and reads neither from the state', () => {
    expect(flat(constraintBody('visitors_presented_id_pairing'))).toBe(
      '(presented_id_type IS NULL) = (presented_id_number IS NULL)',
    );
    // A CHECK that mentioned `status` could not be satisfied by the 204 rows already in the book,
    // which is the difference between this migration and the one that added the state.
    expect(constraintBody('visitors_presented_id_pairing')).not.toContain('status');
  });

  it('insists a hand-back arrives whole, in the one direction a person can write it', () => {
    // Two arms, and the second is deliberately one-way: the event and the capacity stand or fall
    // together, and a name may not sit at no moment - but a moment may stand with no name, because
    // `id_returned_by` is the column an account deletion is permitted to blank.
    expect(flat(constraintBody('visitors_id_return_pairing'))).toBe(
      '(id_returned_at IS NULL) = (id_returned_by_role IS NULL) AND ' +
        '(id_returned_by IS NULL OR id_returned_at IS NOT NULL)',
    );
    // A symmetric arm on the name would be violated by the referential action rather than by a bad
    // write, which is the trap every SET NULL attribution column in this schema sidesteps.
    expect(constraintBody('visitors_id_return_pairing')).not.toMatch(
      /\(id_returned_by IS NULL\) =/u,
    );

    expect(constraintBody('visitors_id_returned_by_role_admin')).toContain(
      "id_returned_by_role IS NOT DISTINCT FROM 'admin'",
    );
    expect(addedColumn('id_returned_by')).toContain('REFERENCES users (id)');
    expect(addedColumn('id_returned_by')).toContain('ON DELETE SET NULL');
    expect(addedColumn('id_returned_at')).toContain('timestamptz');
  });

  it('keeps the one-way arm in the direction the deletion walks', () => {
    // The reading that matters is the order of the two names in the second arm: an event-less name is
    // refused, a name-less event is not. Written the other way round it would forbid the row a
    // deletion produces, and the departure tests in `test-integration-rfid` would be the proof.
    const second = flat(constraintBody('visitors_id_return_pairing')).split(' AND ')[1];

    expect(second).toBe('(id_returned_by IS NULL OR id_returned_at IS NOT NULL)');
    expect(second).toContain('id_returned_by IS NULL');
    expect(second).toContain('id_returned_at IS NOT NULL');
  });

  it('does not demand the hand-back of a visit that was returned', () => {
    // Deliberate, and the reason the write path rather than the table owns the requirement: every
    // pass closed before this migration would violate "returned means the document went back", and
    // POST /visitors/:id/return is live today.
    expect(upSql).not.toMatch(/status = 'returned'[^)]*id_returned/u);
    expect(constraintBody('visitors_id_return_pairing')).not.toMatch(/\bstatus\b/u);
  });

  it('comments every column the desk will read the domain of', () => {
    for (const column of [
      'presented_id_type',
      'presented_id_number',
      'id_returned_at',
      'id_returned_by',
      'id_returned_by_role',
    ]) {
      expect(upSql).toContain(`COMMENT ON COLUMN visitors.${column} IS`);
    }
    // The number is the one column a screen must never print in full, and the comment says so where a
    // reader looking for the reason would look.
    expect(upSql).toContain('maskVisitorIdNumber');
  });
});

describe('the guard gains the document without losing a rule', () => {
  it('replaces the one machine rather than adding a second, both ways round', () => {
    // Two BEFORE UPDATE guards on one table would each see a write the other refused, and the second
    // RAISE would never be the sentence the desk read.
    expect(upSql).toContain(`await knex.raw(UPDATED_GUARD_FUNCTION)`);
    expect(downSql).toContain(`await knex.raw(ORIGINAL_GUARD_FUNCTION)`);
    expect(UPDATED_GUARD).not.toBe(RESTORED_GUARD);
  });

  it('leaves the trigger and the stamping alone, because the previous migration owns them', () => {
    expect(upSql).not.toContain('CREATE TRIGGER');
    expect(downSql).not.toContain('DROP TRIGGER');
    expect(downSql).not.toContain('DROP FUNCTION');
  });

  it('widens the closing whitelist to the seven columns an ending may carry', () => {
    const [closing] = whitelists(UPDATED_GUARD);
    expect(closing).toEqual([...CLOSING, ...HAND_BACK]);

    // The visit itself - the name, the host, the purpose, the pass, the window and the document in the
    // visitor's hand - is written when it is booked and read back ever after.
    expect(flat(UPDATED_GUARD)).not.toContain("'presented_id");
    for (const visit of [
      'full_name',
      'host',
      'purpose',
      'rfid_card_id',
      'valid_from',
      'valid_until',
    ]) {
      expect(flat(UPDATED_GUARD)).not.toContain(`'${visit}'`);
    }
  });

  it('gives a revoked pass one exception, and admits nothing else inside it', () => {
    const [, recovery] = whitelists(UPDATED_GUARD);
    expect(recovery).toEqual(HAND_BACK);

    const body = flat(UPDATED_GUARD);
    // The settled rule as one condition: the row is revoked, it carries no stamp yet, the statement
    // touches nothing but the release, and the release arrives complete. Each clause is in the
    // predicate and not in a comment, because each is a way the book could be spoiled - "exactly once"
    // by `OLD.id_returned_at IS NULL`, "an ID-return-only UPDATE" by the subset test, "by a named
    // person" by the three NEW-not-null tests.
    expect(body).toContain(
      "IF OLD.status = 'revoked' AND OLD.id_returned_at IS NULL AND changed <@ ARRAY['id_returned_at', 'id_returned_by', 'id_returned_by_role'] AND NEW.id_returned_at IS NOT NULL AND NEW.id_returned_by IS NOT NULL AND NEW.id_returned_by_role IS NOT NULL THEN",
    );
    expect(body).toContain(
      'is not edited: the book keeps the visit as it ended, and only the recovery of an ID still held against a revoked visit may be added to it',
    );
  });

  it('refuses recovery on an open visit and on any status but revoked', () => {
    const body = flat(UPDATED_GUARD);
    // An open row never reaches the exception at all: the outer test sends it to the branch below,
    // where a release written on a pass that stays open is refused outright.
    expect(body).toContain("IF OLD.status <> 'active' THEN");

    // And within the closed rows the exception is revoked, not merely "not active". Written either as
    // the whitelist alone or as the wider test, it would let a stamp be added to a visit the desk
    // closed as served - the repair the owner ruled against on 2026-11-29.
    expect(body).not.toContain("IF changed <@ ARRAY['id_returned_at'");
    expect(body).not.toContain("IF OLD.status <> 'active' AND OLD.id_returned_at IS NULL");
  });

  it('keeps an open pass holding the document, and only an open one', () => {
    const body = flat(UPDATED_GUARD);
    expect(body).toContain(
      "IF ('id_returned_at' = ANY(changed) OR 'id_returned_by' = ANY(changed) OR 'id_returned_by_role' = ANY(changed)) AND NEW.status = 'active' THEN",
    );
    expect(body).toContain(
      'an open pass keeps the presented ID; it is handed back in the statement that ends the visit',
    );
    // The second half of the condition is what makes the Return legal: a write that stamps a release
    // *and* ends the visit in the same statement is the one action the owner ruled, so it must fall
    // through to be attributed rather than be refused here. Without `NEW.status = 'active'` this
    // branch answers every release and the attribution refusals below it can never be reached.
    expect(body.indexOf('an open pass keeps the presented ID')).toBeLessThan(
      body.indexOf('returning a presented ID names when, who and in what capacity'),
    );
  });

  it('attributes a hand-back the way a close is attributed', () => {
    const body = flat(UPDATED_GUARD);
    expect(body).toContain(
      'IF NEW.id_returned_at IS NOT NULL AND (NEW.id_returned_by IS NULL OR NEW.id_returned_by_role IS NULL) THEN',
    );
    expect(body).toContain(
      'returning a presented ID names when, who and in what capacity; one of them is missing',
    );
  });

  it('refuses to hand a document back inside a revoke', () => {
    const body = flat(UPDATED_GUARD);
    expect(body).toContain("IF NEW.status = 'revoked' AND NEW.id_returned_at IS NOT NULL THEN");
    expect(body).toContain(
      'a revoked pass leaves the presented ID held; it is given back as its own act, not inside the revoke',
    );
  });

  it('lets a referential action blank one attribution, and now one of three', () => {
    const body = flat(UPDATED_GUARD);
    expect(body).toContain("changed[1] = 'id_returned_by'");
    expect(body).toContain(
      'a referential action may blank exactly one of issued_by, closed_by or id_returned_by',
    );
    expect(body).toContain('cardinality(changed) = 1');
    // The capacity survives the person who wrote it, exactly as it does for an issue and a close:
    // blanking the role too would leave a release nobody signed.
    expect(body).not.toContain("changed[1] = 'id_returned_by_role'");
  });

  it('keeps every rule the previous migration laid', () => {
    const body = flat(UPDATED_GUARD);
    expect(body).toContain(
      "IF NOT changed <@ ARRAY['status', 'closed_at', 'closed_by', 'closed_by_role',",
    );
    expect(body).toContain("IF 'status' <> ALL(changed) THEN");
    expect(body).toContain(
      'an open pass is closed in the statement that changes its state (changed: %)',
    );
    expect(body).toContain(
      'closing a pass names when, who and in what capacity; one of them is missing',
    );
    expect(body).toContain('FROM jsonb_object_keys(to_jsonb(OLD))');
    expect(body).toContain("WHERE k <> 'updated_at'");
    expect(body).not.toContain("TG_OP = 'DELETE'");
    expect(body).not.toContain('BEFORE INSERT');
  });

  it('answers every refusal with 23514, the code the repository already catches', () => {
    const codes = [...UPDATED_GUARD.matchAll(/ERRCODE = '([a-z_]+)'/gu)].map((m) => m[1]);
    expect(new Set(codes)).toEqual(new Set(['check_violation']));
    expect(codes.length).toBeGreaterThanOrEqual(8);
  });
});

describe('a rollback restores the guard the book had before', () => {
  it('hands back the previous migration function word for word', () => {
    // Both sides read from a file, and not from a copy inside this one: the claim is that a rolled-back
    // book refuses exactly the writes it refused on 2026-11-27.
    expect(flat(RESTORED_GUARD)).toBe(flat(PREVIOUS_GUARD));
    expect(flat(RESTORED_GUARD)).not.toBe(flat(UPDATED_GUARD));
  });

  it('restores a guard that names no column this migration drops', () => {
    const body = flat(RESTORED_GUARD);
    expect(body).not.toContain('id_returned');
    expect(body).not.toContain('presented_id');
    expect(whitelists(RESTORED_GUARD)).toEqual([CLOSING]);
  });

  it('counts both kinds of evidence before it drops anything', () => {
    expect(downSql).toContain(
      'SELECT count(*) INTO recorded FROM visitors WHERE presented_id_type IS NOT NULL',
    );
    expect(downSql).toContain(
      'SELECT count(*) INTO released FROM visitors WHERE id_returned_at IS NOT NULL',
    );
    expect(downSql).toContain('IF recorded > 0 OR released > 0 THEN');
    expect(downSql).toContain("ERRCODE = 'object_not_in_prerequisite_state'");
  });

  it('drops the rules in the reverse of the order they were laid', () => {
    const order = [
      'DROP CONSTRAINT IF EXISTS visitors_id_returned_by_role_admin',
      'DROP CONSTRAINT IF EXISTS visitors_id_return_pairing',
      'DROP CONSTRAINT IF EXISTS visitors_presented_id_pairing',
      'DROP CONSTRAINT IF EXISTS visitors_presented_id_type_domain',
      'DROP COLUMN id_returned_by_role',
      'DROP COLUMN id_returned_by',
      'DROP COLUMN id_returned_at',
      'DROP COLUMN presented_id_number',
      'DROP COLUMN presented_id_type',
      'knex.raw(ORIGINAL_GUARD_FUNCTION)',
    ].map((needle) => downSql.indexOf(needle));

    expect(order.every((at) => at !== -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('leaves the visit itself on the table it was written to', () => {
    expect(downSql).not.toMatch(/DROP COLUMN (full_name|host|purpose|rfid_card_id)/u);
    expect(downSql).not.toContain('DROP TABLE');
    expect(downSql).not.toContain('status');
  });
});

describe('the mask the book screens with', () => {
  it('is what the migration promises the columns hold', () => {
    // The number a screen renders is a fixed width, so a shorter document does not announce how short
    // it was; the four characters that survive are the last ones, which is what a desk reads aloud to
    // confirm a document without reading it out.
    expect(maskVisitorIdNumber('PS1234567')).toBe('••••••••4567');
    expect(String(maskVisitorIdNumber('AB'))).toHaveLength(8);
    expect(maskVisitorIdNumber(null)).toBeNull();
  });
});
