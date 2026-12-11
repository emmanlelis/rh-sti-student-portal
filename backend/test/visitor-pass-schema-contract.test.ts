import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  CAMPUS_REFUSALS,
  USER_ROLES,
  VISITOR_PASS_STATUSES,
  visitorPassStatusLabel,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * VP-2, read out of the migration instead of out of a database.
 *
 * A pass's ending is mostly a claim about gaps between rows and statements: which column may be empty
 * when another is not, which columns an office write may touch and which the database keeps to itself,
 * and what PostgreSQL is permitted to do to a closed pass after the desk stopped writing it. Those are
 * the claims below. What they *do* to real rows is proved by `test:integration:rfid` against
 * `rh_sti_id_rfid_test`; this file proves the database was told them in the first place.
 *
 * The family that matters most is the nullable one, and it is the same trap the campus register
 * documents for its holder columns. `visitors.closed_by` is `ON DELETE SET NULL`, so PostgreSQL will
 * one day write a NULL into a row the office closed with a person in it. Any CHECK of the shape "a
 * closed pass names who closed it" would be violated by that referential action, which is why the
 * attribution CHECK below reads from `status`, never from `closed_by` - and why the guard allows one
 * column blanked at referential depth instead of trying to forbid the deletion that asks for it.
 */

const migrationUrl = new URL(
  '../src/db/migrations/20261127000001_visitor_pass_states.ts',
  import.meta.url,
);

const source = readFileSync(fileURLToPath(migrationUrl), 'utf8');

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

/** One trigger function, from its CREATE to the dollar-quote that closes it. */
function functionBody(name: string): string {
  const marker = `CREATE OR REPLACE FUNCTION ${name}()`;
  const start = upSql.indexOf(marker);
  if (start === -1) throw new Error(`Function "${name}" was not created in up().`);

  const end = upSql.indexOf('$fn$;', start);
  if (end === -1) throw new Error(`Function "${name}" is not closed by a dollar quote.`);
  return upSql.slice(start, end);
}

/** One top-level template literal, read verbatim - where the two refusal domains are stored. */
function templateOf(name: string): string {
  const start = source.indexOf(`const ${name} = \``);
  if (start === -1) throw new Error(`No "${name}" template in this migration.`);

  const end = source.indexOf('`;', start);
  if (end === -1) throw new Error(`The "${name}" template is not closed.`);
  return source.slice(start, end);
}

/** One single-quoted string constant, read for the words it carries. */
function stringOf(name: string): string {
  const match = source.match(new RegExp(`const ${name} =\\s*'([^']*)'`, 'u'));
  if (!match) throw new Error(`No "${name}" string constant in this migration.`);
  return match[1] ?? '';
}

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
  return text.replace(/\s+/gu, ' ');
}

function quotedList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ');
}

/** The columns the guard lets an authored UPDATE change, read out of its whitelist. */
function editableWhitelist(body: string): string[] {
  const match = body.match(/changed <@\s*ARRAY\[([^\]]+)\]/u);
  if (!match) throw new Error('The guard has no `changed <@ ARRAY[...]` whitelist.');
  return literalsIn(match[1] ?? '');
}

const GUARD = 'reject_visitor_pass_write';

describe('the book keeps a state, and not only a window', () => {
  it('adds the four columns and creates no relation, because the table was cut for this', () => {
    expect(
      [...upSql.matchAll(/ADD COLUMN\s+([a-z_]+)/gu)].map((match) => match[1] as string),
    ).toEqual(['status', 'closed_at', 'closed_by', 'closed_by_role']);
    expect(upSql).not.toContain('CREATE TABLE');
  });

  it('refuses to rewrite a row it did not earn the right to close', () => {
    // The decision, not an omission: no existing pass was returned or revoked by anybody, and stamping
    // one with the desk's word for "the plastic is back in the drawer" would invent the act that tells
    // the register it may issue the card again.
    expect(upSql).not.toMatch(/UPDATE\s+visitors/u);
    expect(upSql).not.toMatch(/DELETE\s+FROM\s+visitors/u);
  });

  it('opens every row the migration finds, by default rather than by guesswork', () => {
    expect(addedColumn('status')).toContain('text NOT NULL DEFAULT ');
    expect(addedColumn('status')).toContain("'active'");
  });

  it('states the domain from the shared vocabulary, and the label beside it', () => {
    expect(constraintBody('visitors_status_domain')).toContain(
      `IN (${quotedList(VISITOR_PASS_STATUSES)})`,
    );
    // The words on the screen are the words in the column, one for one - a fourth state would fail
    // here before it reached a desk that had nothing to call it.
    expect(VISITOR_PASS_STATUSES.map(visitorPassStatusLabel)).toEqual([
      'On site',
      'Returned',
      'Revoked',
    ]);
  });

  it('pairs the state with the moment, in both directions', () => {
    const body = constraintBody('visitors_state_pairing');
    expect(body).toContain("status = 'active' AND closed_at IS NULL");
    expect(body).toContain("status <> 'active' AND closed_at IS NOT NULL");
  });

  it('attributes a close the way the issue is attributed, and never from the column that can vanish', () => {
    const body = constraintBody('visitors_closed_by_role_admin');
    expect(body).toContain("closed_by_role IS NOT DISTINCT FROM 'admin'");
    expect(body).toContain("status = 'active' OR");
    expect(body).not.toContain('closed_by IS NOT NULL');

    expect(addedColumn('closed_by')).toContain('REFERENCES users (id)');
    expect(addedColumn('closed_by')).toContain('ON DELETE SET NULL');
    expect(addedColumn('closed_at')).toContain('timestamptz');
    expect(addedColumn('closed_at')).not.toContain('NOT NULL');
    expect(addedColumn('closed_at')).not.toContain('DEFAULT');
  });

  it('names a capacity the accounts table already recognises', () => {
    expect(USER_ROLES).toContain('admin');
  });
});

describe('one card holds one open pass at a time', () => {
  it('builds the rule as a partial unique index on the state, not on the window', () => {
    expect(flat(upSql)).toContain(
      "CREATE UNIQUE INDEX visitors_one_active_per_card ON visitors (rfid_card_id) WHERE status = 'active'",
    );
  });

  it('keeps the predicate immutable, because a STABLE one cannot be indexed', () => {
    // The 42P17 the refresh_tokens live index records: `valid_until > now()` is the right question and
    // the wrong constraint, which is why "current" stays a query and "open" becomes the invariant.
    const index = upSql
      .split('\n')
      .find((line) => line.includes('CREATE UNIQUE INDEX visitors_one_active_per_card'));

    expect(index).toBeDefined();
    expect(index).not.toContain('now()');
  });

  it('leaves the plastic re-issuable, which is what the register was cut to allow', () => {
    // The base migration's `rfid_card_id` is a reference and not a key: the same card cut for a visitor
    // next term is a different visit. This index only says two visits may not be open at once, so no
    // statement here may make the column unique outright.
    expect(upSql).not.toMatch(/rfid_card_id[^;\n]*UNIQUE/u);
    expect(upSql).not.toMatch(/ADD CONSTRAINT [a-z_]+ UNIQUE/u);
    expect(downSql).toContain('DROP INDEX IF EXISTS visitors_one_active_per_card');
  });
});

describe('the guard is the desk, and only the desk', () => {
  it('watches authored updates, and keeps the stamp alongside', () => {
    expect(upSql).toContain(
      `CREATE TRIGGER ${GUARD}\n      BEFORE UPDATE ON visitors\n      FOR EACH ROW EXECUTE FUNCTION ${GUARD}()`,
    );
    expect(upSql).toContain(
      'CREATE TRIGGER visitors_set_updated_at\n      BEFORE UPDATE ON visitors\n      FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
    );
    expect(upSql).not.toContain('BEFORE INSERT ON visitors');
    expect(upSql).not.toContain('BEFORE DELETE ON visitors');
  });

  it('asks the row what changed, and forgives the trigger that stamps it', () => {
    const body = functionBody(GUARD);
    expect(body).toContain('FROM jsonb_object_keys(to_jsonb(OLD))');
    expect(body).toContain("WHERE k <> 'updated_at'");
    expect(body).toContain('pg_trigger_depth() > 1');
  });

  it('permits an authored update to touch the four closing columns and nothing else', () => {
    // The visit itself - the name, the host, the purpose, the pass, the window - is written when it is
    // booked. A mistyped book entry is revoked and cut again, because the gate acted on what was read.
    expect(editableWhitelist(functionBody(GUARD))).toEqual([
      'status',
      'closed_at',
      'closed_by',
      'closed_by_role',
    ]);
    for (const visit of [
      'full_name',
      'host',
      'purpose',
      'rfid_card_id',
      'valid_from',
      'valid_until',
    ]) {
      expect(flat(functionBody(GUARD))).not.toContain(`'${visit}'`);
    }
  });

  it('lets a referential action blank one attribution, and only ever one of the two', () => {
    const body = flat(functionBody(GUARD));
    expect(body).toContain("changed[1] = 'issued_by'");
    expect(body).toContain("changed[1] = 'closed_by'");
    expect(body).toContain('cardinality(changed) = 1');
    // A version that also let the role be blanked would leave a close nobody signed, which is the
    // difference between an anonymous record and a rewritten one.
    expect(body).not.toContain("changed[1] = 'issued_by_role'");
    expect(body).not.toContain("changed[1] = 'closed_by_role'");
  });

  it('never reopens a pass', () => {
    const body = functionBody(GUARD);
    expect(body).toContain("IF OLD.status <> 'active' THEN");
    expect(body).toContain('is not edited: the book keeps the visit as it ended');
  });

  it('closes in one statement, with the whole attribution', () => {
    const body = flat(functionBody(GUARD));
    expect(body).toContain("IF 'status' <> ALL(changed) THEN");
    expect(body).toContain(
      'IF NEW.closed_at IS NULL OR NEW.closed_by IS NULL OR NEW.closed_by_role IS NULL THEN',
    );
  });

  it('does not guard the delete, because the passage and the person are different records', () => {
    // `campus_events.visitor_id` is SET NULL by design: who walked the door is evidence that outlives
    // the book entry, and a school may be asked to remove a visitor's own record.
    expect(functionBody(GUARD)).not.toContain("TG_OP = 'DELETE'");
  });
});

describe('the gate gets a seventh word', () => {
  it('admits every refusal the API can answer with, in the order the vocabulary lists them', () => {
    expect(literalsIn(templateOf('WIDENED_REFUSAL_CHECK'))).toEqual([...CAMPUS_REFUSALS]);
    expect(upSql).toContain('DROP CONSTRAINT campus_events_refusal_domain');
    expect(upSql).toContain('ADD CONSTRAINT campus_events_refusal_domain');
  });

  it('restores the six it found, verbatim, on the way down', () => {
    const previous = templateOf('PREVIOUS_REFUSAL_CHECK');
    expect(literalsIn(previous)).toEqual(
      CAMPUS_REFUSALS.filter((refusal) => refusal !== 'pass_closed'),
    );

    // The two domains are bound to the two halves by name, so the widening cannot be rolled back with
    // the widened list still in hand.
    expect(upSql).toContain('campus_events_refusal_domain ${WIDENED_REFUSAL_CHECK}');
    expect(downSql).toContain('campus_events_refusal_domain ${PREVIOUS_REFUSAL_CHECK}');
  });

  it('keeps the column comment in step with the domain, both ways', () => {
    const updated = stringOf('UPDATED_REFUSAL_COMMENT');
    const original = stringOf('ORIGINAL_REFUSAL_COMMENT');

    for (const refusal of CAMPUS_REFUSALS) expect(updated).toContain(refusal);
    expect(original).not.toContain('pass_closed');
    expect(upSql).toContain(
      "COMMENT ON COLUMN campus_events.refusal IS '${UPDATED_REFUSAL_COMMENT}'",
    );
    expect(downSql).toContain(
      "COMMENT ON COLUMN campus_events.refusal IS '${ORIGINAL_REFUSAL_COMMENT}'",
    );
  });

  it('leaves the duplicate rule where the register put it', () => {
    // A held card is still the same passage counted twice, and this migration has no business changing
    // which refusals are written - only which words a written one may carry.
    expect(upSql).not.toContain('campus_events_duplicate_not_recorded');
  });
});

describe('a kept book is not rolled back', () => {
  it('counts both kinds of evidence before it drops anything', () => {
    expect(downSql).toContain("SELECT count(*) INTO closed FROM visitors WHERE status <> 'active'");
    expect(downSql).toContain(
      "SELECT count(*) INTO refused FROM campus_events WHERE refusal = 'pass_closed'",
    );
    expect(downSql).toContain('IF closed > 0 OR refused > 0 THEN');
    expect(downSql).toContain("ERRCODE = 'object_not_in_prerequisite_state'");
  });

  it('removes the rules in the order they were laid', () => {
    const order = [
      'DROP TRIGGER IF EXISTS visitors_set_updated_at ON visitors',
      'DROP TRIGGER IF EXISTS reject_visitor_pass_write ON visitors',
      'DROP FUNCTION IF EXISTS reject_visitor_pass_write()',
      'DROP INDEX IF EXISTS visitors_one_active_per_card',
      'ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_closed_by_role_admin',
      'ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_state_pairing',
      'ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_status_domain',
      'DROP COLUMN closed_by_role',
      'DROP COLUMN status',
    ].map((needle) => downSql.indexOf(needle));

    expect(order.every((at) => at !== -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
