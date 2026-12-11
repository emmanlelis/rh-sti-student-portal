import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RFID_ASSIGNMENT_LIVE_STATUSES,
  RFID_ASSIGNMENT_STATUSES,
  RFID_CARD_STOCK_STATUSES,
  USER_ROLES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * Phase 6D-G1 puts the RFID register and its ledger in the database, and almost all of their value
 * is in rules that no row can state on its own: which columns an authored UPDATE may touch, what a
 * referential action may touch, and which of the two is watching when neither is. Those rules are
 * PL/pgSQL text, so this file reads that text the way the other `*-schema-contract.test.ts` files do
 * - on a machine with no database, against the vocabularies in `@rh-sti/shared`.
 *
 * Four families of claim here have no live-DB twin that a text-blind reader would notice, which is
 * why they are frozen in words:
 *
 * - the **fail-closed** comparison. The guard asks the row what changed and refuses anything outside
 *   a named whitelist, so the whitelist *contents* are the security property and the diff expression
 *   above them is what makes a future column arrive protected rather than ignored;
 * - the **singular** nested exception, including the absence of every `*_role` column from it. A
 *   version that allowed `retired_by_role` to be blanked would quietly rewrite who was in charge;
 * - the **trigger events and names**, because `reject_write` firing before `set_updated_at` is the
 *   only reason `updated_at` is excluded from the comparison, and because a BEFORE INSERT trigger on
 *   `rfid_cards` would break the registration path that G2 has to build on `ON CONFLICT DO NOTHING`;
 * - the **asymmetry of the two rollbacks**, which looks like an inconsistency and is the difference
 *   between refusing to destroy evidence and failing with 42P01 on a relation that is already gone.
 *
 * What the guards actually do to real rows is proved by the dedicated `test:integration:rfid` suite
 * against `rh_sti_id_rfid_test`; this file only proves that the database was *told* these rules.
 */

const cardsSource = readFileSync(
  fileURLToPath(new URL('../src/db/migrations/20261112000001_rfid_cards.ts', import.meta.url)),
  'utf8',
);

const assignmentsSource = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261112000002_rfid_assignments.ts', import.meta.url),
  ),
  'utf8',
);

/**
 * The card inventory's vocabulary is no longer stated in one file. `visitor_pass` arrived on
 * 2026-11-23 in a widening migration that replaces the CHECK under the same name, `disabled` the same
 * day in a second one that also frees `lost`, and the buttons of 2026-11-24 in a third that moves the
 * edges again without touching the words - so the live constraint is read from the newest file and
 * each older one from its own.
 */
const visitorPassSource = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261123000006_rfid_visitor_pass.ts', import.meta.url),
  ),
  'utf8',
);

const disabledSource = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261123000007_rfid_card_disabled.ts', import.meta.url),
  ),
  'utf8',
);

const reinstateSource = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261124000001_rfid_card_reinstatement.ts', import.meta.url),
  ),
  'utf8',
);

/** Comment lines argue in prose, and this prose names columns the migration refuses to write. */
function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

function sectionOf(source: string, start: 'up' | 'down'): string {
  const from = source.indexOf(`export async function ${start}`);

  if (from === -1) throw new Error(`No ${start}() in this migration.`);

  const to = start === 'up' ? source.indexOf('export async function down') : source.length;
  return source.slice(from, to === -1 ? source.length : to);
}

const cardsUp = statementsOf(sectionOf(cardsSource, 'up'));
const cardsDown = statementsOf(sectionOf(cardsSource, 'down'));
const assignmentsUp = statementsOf(sectionOf(assignmentsSource, 'up'));
const assignmentsDown = statementsOf(sectionOf(assignmentsSource, 'down'));
const visitorPassUp = statementsOf(sectionOf(visitorPassSource, 'up'));
const visitorPassDown = statementsOf(sectionOf(visitorPassSource, 'down'));
const disabledUp = statementsOf(sectionOf(disabledSource, 'up'));
const disabledDown = statementsOf(sectionOf(disabledSource, 'down'));
const disabledCode = statementsOf(disabledSource);
const reinstateUp = statementsOf(sectionOf(reinstateSource, 'up'));
const reinstateDown = statementsOf(sectionOf(reinstateSource, 'down'));

/** The guard the live schema carries after 2026-11-24, and the one `down()` hands back. */
const reinstateGuard = functionBody(reinstateUp, 'reject_rfid_inventory_write');
const reinstatePrevious = statementsOf(
  reinstateSource.slice(
    reinstateSource.indexOf('function previousGuard'),
    reinstateSource.indexOf('export async function up'),
  ),
);

/** One trigger function, from its `CREATE OR REPLACE FUNCTION` to the dollar-quote that closes it. */
function functionBody(source: string, name: string): string {
  const marker = `CREATE OR REPLACE FUNCTION ${name}()`;
  const start = source.indexOf(marker);

  if (start === -1) throw new Error(`Function "${name}" was not created in this migration.`);

  const end = source.indexOf('$fn$;', start);
  if (end === -1) throw new Error(`Function "${name}" is not closed by a dollar quote.`);

  return source.slice(start, end);
}

/** Walk the balanced parentheses of one CHECK, and fail loudly if the constraint moved. */
function constraintBody(statements: string, constraintName: string): string {
  const marker = `CONSTRAINT ${constraintName} CHECK (`;
  const start = statements.indexOf(marker);

  if (start === -1) {
    throw new Error(`CHECK constraint "${constraintName}" was not found in the up() SQL.`);
  }

  let cursor = start + marker.length;
  let depth = 1;
  while (cursor < statements.length && depth > 0) {
    const character = statements[cursor];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    cursor += 1;
  }

  return statements.slice(start + marker.length, cursor - 1);
}

function literalsIn(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

/** One rule read as a phrase, so a wrapped line and a single-line one compare the same way. */
function flat(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

/** The statuses named in a CHECK body, in the order written and without duplicates. */
function statusesIn(body: string, vocabulary: readonly string[]): string[] {
  return [...new Set(literalsIn(body).filter((l) => vocabulary.includes(l)))];
}

/** One top-level template literal of a migration, read verbatim - where a widened CHECK is stored. */
function templateOf(source: string, name: string): string {
  const start = source.indexOf(`const ${name} = \``);
  if (start === -1) throw new Error(`No "${name}" template in this migration.`);

  const end = source.indexOf('`;', start);
  if (end === -1) throw new Error(`The "${name}" template is not closed.`);

  return source.slice(start, end);
}

/** The depth-1 whitelist: the columns an authored UPDATE is permitted to change. */
function editableWhitelist(body: string): string[] {
  const match = body.match(/changed <@\s*ARRAY\[([^\]]+)\]/u);
  if (!match) throw new Error('The guard has no `changed <@ ARRAY[...]` whitelist.');
  return literalsIn(match[1] ?? '');
}

/** The actor columns a nested referential action is permitted to blank. */
function nestedWhitelist(body: string): string[] {
  return [...body.matchAll(/changed\[1\] = '([a-z_]+)'/gu)].map((match) => match[1] ?? '');
}

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/**
 * Statement text with its prose removed. `COMMENT ON` sentences describe the rules and name the
 * columns the table deliberately does not have, so every absence assertion reads the code below
 * rather than the documentation above it.
 */
function codeOnly(statements: string): string {
  return statements
    .split('\n')
    .filter((line) => !line.trim().startsWith('COMMENT ON'))
    .join('\n');
}

const cardsCode = codeOnly(cardsUp) + codeOnly(cardsDown);
const assignmentsCode = codeOnly(assignmentsUp) + codeOnly(assignmentsDown);

const cardsGuard = functionBody(cardsUp, 'reject_rfid_inventory_write');
const cardsTruncate = functionBody(cardsUp, 'reject_rfid_inventory_truncate');
const assignmentsGuard = functionBody(assignmentsUp, 'reject_rfid_assignment_write');
const assignmentsTruncate = functionBody(assignmentsUp, 'reject_rfid_assignment_truncate');

/** The diff both guards are built on, asserted as text rather than trusted as behaviour. */
const DIFF = `SELECT coalesce(array_agg(k), '{}'::text[])`;
const DIFF_SOURCE = `FROM jsonb_object_keys(to_jsonb(OLD)) AS k`;
const DIFF_COMPARE = `AND (to_jsonb(OLD) -> k) IS DISTINCT FROM (to_jsonb(NEW) -> k)`;

describe('both RFID guards compute the same fail-closed diff', () => {
  it('asks the live row what changed instead of trusting a hand-written list', () => {
    for (const body of [cardsGuard, assignmentsGuard]) {
      expect(body).toContain(DIFF);
      expect(body).toContain(DIFF_SOURCE);
      expect(body).toContain(DIFF_COMPARE);

      // One exclusion, and it is the load-bearing one: `reject_write` runs before the stamping
      // trigger, so the updated_at it is about to write is not yet in NEW.
      expect(body).toContain(`WHERE k <> 'updated_at'`);
      expect(countOf(body, `k <> `)).toBe(1);
    }
  });

  it('refuses anything outside a whitelist it names in full', () => {
    // Not a list of banned columns: an unknown column has to be *refused*, which is the only way a
    // widening migration adds a mutable column on purpose rather than by forgetting a trigger.
    expect(editableWhitelist(cardsGuard)).toEqual([
      'stock_status',
      'retired_at',
      'retired_by',
      'retired_by_role',
    ]);

    expect(editableWhitelist(assignmentsGuard)).toEqual([
      'status',
      'retired_at',
      'retired_by',
      'retired_by_role',
      'lost_at',
      'lost_by',
      'lost_by_role',
    ]);

    expect(cardsGuard).toContain(`'rfid_cards columns are not editable once written (changed: %)'`);
    expect(assignmentsGuard).toContain(
      `'rfid_assignments columns are not editable once written (changed: %)'`,
    );

    for (const body of [cardsGuard, assignmentsGuard]) {
      expect(countOf(body, 'IF NOT changed <@ ARRAY[')).toBe(1);
      expect(body).toContain(`array_to_string(changed, ', ')`);
    }
  });

  it('refuses a DELETE at every depth, including a cascade that means well', () => {
    for (const body of [cardsGuard, assignmentsGuard]) {
      // The refusal is the first statement in the function and carries no condition of its own.
      expect(flat(body)).toMatch(
        /BEGIN IF TG_OP = 'DELETE' THEN RAISE EXCEPTION .*USING ERRCODE = 'check_violation';/u,
      );
      expect(body).toContain('never deleted.');
    }
  });
});

describe('the nested referential exception is exactly one actor column', () => {
  it('names only the attribution columns, never a role snapshot', () => {
    expect(nestedWhitelist(cardsGuard)).toEqual(['registered_by', 'retired_by']);
    expect(nestedWhitelist(assignmentsGuard)).toEqual(['assigned_by', 'retired_by', 'lost_by']);

    // A blanked role would rewrite who was in charge, which is the fact the snapshot exists to keep.
    for (const body of [cardsGuard, assignmentsGuard]) {
      expect(body).not.toMatch(/changed\[1\] = '\w*_role'/u);
    }
  });

  it('requires the column to be losing a name rather than gaining or changing one', () => {
    const cards = flat(cardsGuard);
    const assignments = flat(assignmentsGuard);

    for (const column of ['registered_by', 'retired_by']) {
      expect(cards).toContain(
        `changed[1] = '${column}' AND OLD.${column} IS NOT NULL AND NEW.${column} IS NULL`,
      );
    }

    for (const column of ['assigned_by', 'retired_by', 'lost_by']) {
      expect(assignments).toContain(
        `changed[1] = '${column}' AND OLD.${column} IS NOT NULL AND NEW.${column} IS NULL`,
      );
    }

    // Nothing in this branch may write: it returns the row PostgreSQL already built.
    for (const text of [cards, assignments]) {
      expect(text).toMatch(/IS NULL\)\) THEN RETURN NEW;/u);
    }
  });

  it('is singular, which is what makes a two-column batch fail loudly', () => {
    // PostgreSQL issues one referential UPDATE per constraint, so the batch this refuses is the one
    // that would blank two attributions in a pass. cardinality = 1 is the whole of that ruling.
    expect(countOf(cardsGuard, 'cardinality(changed) = 1')).toBe(1);
    expect(countOf(assignmentsGuard, 'cardinality(changed) = 1')).toBe(1);

    for (const body of [cardsGuard, assignmentsGuard]) {
      expect(body).toContain('IF pg_trigger_depth() > 1 THEN');
      expect(body).not.toContain('cardinality(changed) <=');
      expect(body).not.toContain('cardinality(changed) < 2');
    }
  });

  it('does not use the depth test for anything but the referential action', () => {
    // In particular not for attribution of the truncate guards: pg_trigger_depth() reads 1 on both
    // the direct and the CASCADE-fired path (measured), so nothing here may claim to tell them apart.
    expect(cardsTruncate).not.toContain('pg_trigger_depth');
    expect(assignmentsTruncate).not.toContain('pg_trigger_depth');
  });
});

describe('the write surface each table allows', () => {
  it('lets an assignment be born only live, attributed and in the office capacity', () => {
    const insert = assignmentsGuard.slice(
      assignmentsGuard.indexOf(`IF TG_OP = 'INSERT' THEN`),
      assignmentsGuard.indexOf(DIFF),
    );

    expect(insert).toContain(`NEW.status <> 'assigned'`);
    expect(insert).toContain('NEW.assigned_at IS NULL');
    expect(insert).toContain('NEW.assigned_by IS NULL');
    expect(insert).toContain(`NEW.assigned_by_role IS DISTINCT FROM 'admin'`);
    expect(countOf(insert, 'RAISE EXCEPTION')).toBe(1);
  });

  it('gives rfid_cards no BEFORE INSERT trigger, and never a reason to want one', () => {
    // Registration is an INSERT ... ON CONSTRAINT ... DO NOTHING, and a skipped insert still fires a
    // BEFORE INSERT row trigger. A guard there would refuse a statement that wrote no row.
    expect(cardsUp).not.toContain('BEFORE INSERT');
    expect(cardsGuard).not.toContain(`TG_OP = 'INSERT'`);
  });

  it('keeps every terminal status terminal', () => {
    const cards = flat(cardsGuard);
    const assignments = flat(assignmentsGuard);

    expect(cards).toContain(`IF OLD.stock_status IN ('lost', 'retired', 'voided')`);
    expect(cards).toContain(`AND NEW.stock_status <> OLD.stock_status THEN`);
    expect(assignments).toContain(`IF OLD.status IN ('replaced', 'retired', 'lost')`);
    expect(assignments).toContain(`AND NEW.status <> OLD.status THEN`);

    // The other direction, which the terminal rule cannot see: an ended assignment is never live
    // again, and `assigned` is a status only INSERT writes.
    expect(assignments).toContain(`IF NEW.status = 'assigned' AND OLD.status <> 'assigned' THEN`);
  });

  it('writes each ending once, and refuses to revise it', () => {
    const cards = flat(cardsGuard);
    const assignments = flat(assignmentsGuard);

    for (const column of ['retired_at', 'retired_by', 'retired_by_role']) {
      expect(cards).toContain(
        `IF '${column}' = ANY(changed) AND (OLD.${column} IS NOT NULL OR NEW.${column} IS NULL) THEN`,
      );
    }

    for (const column of [
      'retired_at',
      'retired_by',
      'retired_by_role',
      'lost_at',
      'lost_by',
      'lost_by_role',
    ]) {
      expect(assignments).toContain(
        `IF '${column}' = ANY(changed) AND (OLD.${column} IS NOT NULL OR NEW.${column} IS NULL) THEN`,
      );
    }

    // The chain link is not in the whitelist and has no once-set branch: it is immutable because the
    // whitelist omits it, and a rewrite would move a credential between people silently.
    expect(assignmentsUp).not.toContain(`'replacement_of_assignment_id' = ANY(changed)`);
  });
});

describe('each table guards its own TRUNCATE, separately', () => {
  it('installs two functions, each reading only the table it protects', () => {
    expect(cardsTruncate).toContain('IF EXISTS (SELECT 1 FROM rfid_cards) THEN');
    expect(cardsTruncate).not.toContain('rfid_assignments');

    expect(assignmentsTruncate).toContain('IF EXISTS (SELECT 1 FROM rfid_assignments) THEN');
    expect(assignmentsTruncate).not.toContain('FROM rfid_cards');

    // One shared function would name the wrong relation in the message an operator reads.
    expect(cardsTruncate).not.toBe(assignmentsTruncate);
  });

  it('refuses with 23514 and stays silent on an empty table', () => {
    for (const body of [cardsTruncate, assignmentsTruncate]) {
      expect(body).toContain(`USING ERRCODE = 'check_violation'`);
      expect(body).toContain('RETURN NULL;');

      // Empty is the harness's case, not an exemption: the shared suite truncates a schema whose RFID
      // tables must always be empty.
      expect(body).not.toContain('RETURN OLD');
      expect(countOf(body, 'IF EXISTS')).toBe(1);
    }
  });
});

describe('the triggers PostgreSQL is told to install', () => {
  it('attaches each guard to exactly the events the approved schema names', () => {
    const both = flat(cardsUp) + flat(assignmentsUp);

    expect(both).toContain(
      `CREATE TRIGGER rfid_cards_reject_write BEFORE UPDATE OR DELETE ON rfid_cards FOR EACH ROW EXECUTE FUNCTION reject_rfid_inventory_write();`,
    );
    expect(both).toContain(
      `CREATE TRIGGER rfid_assignments_reject_write BEFORE INSERT OR UPDATE OR DELETE ON rfid_assignments FOR EACH ROW EXECUTE FUNCTION reject_rfid_assignment_write();`,
    );
    expect(both).toContain(
      `CREATE TRIGGER rfid_cards_reject_truncate BEFORE TRUNCATE ON rfid_cards FOR EACH STATEMENT EXECUTE FUNCTION reject_rfid_inventory_truncate();`,
    );
    expect(both).toContain(
      `CREATE TRIGGER rfid_assignments_reject_truncate BEFORE TRUNCATE ON rfid_assignments FOR EACH STATEMENT EXECUTE FUNCTION reject_rfid_assignment_truncate();`,
    );

    // The stamping trigger is the committed one, reused rather than reimplemented.
    for (const table of ['rfid_cards', 'rfid_assignments']) {
      expect(both).toContain(
        `CREATE TRIGGER ${table}_set_updated_at BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION set_updated_at();`,
      );
    }

    // Four row triggers, two statement triggers, and nothing else firing on these tables.
    expect(countOf(cardsUp, 'CREATE TRIGGER')).toBe(3);
    expect(countOf(assignmentsUp, 'CREATE TRIGGER')).toBe(3);
  });

  it('relies on alphabetical ordering for the stamping trigger, and says so', () => {
    // PostgreSQL fires same-event row triggers in name order. The guard must see the row before
    // updated_at moves, which is what makes it true that r precedes s in these two names - and the
    // exclusion of updated_at from the diff is the consequence written into the guard.
    expect('rfid_cards_reject_write' < 'rfid_cards_set_updated_at').toBe(true);
    expect('rfid_assignments_reject_write' < 'rfid_assignments_set_updated_at').toBe(true);

    // Both are BEFORE UPDATE on the same table, so the ordering is the one that applies.
    expect(flat(cardsUp)).toContain('rfid_cards_reject_write BEFORE UPDATE OR DELETE');
    expect(flat(cardsUp)).toContain('rfid_cards_set_updated_at BEFORE UPDATE');
  });

  it('never reaches for a way to switch its own rules off', () => {
    const both = cardsUp + assignmentsUp;

    expect(both).not.toContain('DISABLE TRIGGER');
    expect(both).not.toContain('session_replication_role');
    expect(both).not.toContain('ENABLE ALWAYS TRIGGER');
    expect(both).not.toContain('ALTER TABLE');
    expect(both).not.toMatch(/DROP TRIGGER(?! IF EXISTS)/u);
  });
});

describe('the two CHECK vocabularies agree with @rh-sti/shared', () => {
  it('states the card inventory statuses the first migration ran with', () => {
    // Five words, because this file records what was executed on the day and the widening that
    // brought the sixth is a migration of its own. A shared status missing from *this* text is
    // therefore not a defect; one missing from the widened CHECK below is.
    const body = constraintBody(cardsUp, 'rfid_cards_stock_status_valid');

    expect(statusesIn(body, RFID_CARD_STOCK_STATUSES)).toEqual([
      'in_stock',
      'assigned',
      'lost',
      'retired',
      'voided',
    ]);
    expect(body).not.toContain('unassigned');
    expect(body).not.toContain('visitor_pass');
  });

  it('widens the card inventory CHECK to the six it left for the disabled migration', () => {
    // The owner's ruling of 2026-11-23: a visitor's pass is a status on the register, not a second
    // column beside it. Six words on the day, and the seventh (`disabled`) arrives in the migration
    // below - which also has to replace this one's guard, so this file keeps the six as they ran.
    expect(visitorPassUp).toContain(
      'ALTER TABLE rfid_cards DROP CONSTRAINT rfid_cards_stock_status_valid;',
    );
    expect(visitorPassUp).toContain('ADD CONSTRAINT rfid_cards_stock_status_valid');
    expect(visitorPassUp).not.toContain('ADD COLUMN');

    // Cheap by design: a superset over five words that already hold. Nothing here touches the
    // guard trigger, whose whitelist is of columns and gained none.
    expect(visitorPassUp).not.toContain('TRIGGER');

    const widened = templateOf(visitorPassSource, 'WIDENED_CHECK');
    expect(statusesIn(widened, RFID_CARD_STOCK_STATUSES)).toEqual([
      'in_stock',
      'visitor_pass',
      'assigned',
      'lost',
      'retired',
      'voided',
    ]);

    // And the rollback refuses rather than re-labels: the five words come back, PostgreSQL
    // re-validates every row on the way in, and a database holding a pass fails with 23514 instead
    // of quietly moving visitor plastic onto the student shelf.
    expect(
      statusesIn(templateOf(visitorPassSource, 'ORIGINAL_CHECK'), RFID_CARD_STOCK_STATUSES),
    ).toEqual(['in_stock', 'assigned', 'lost', 'retired', 'voided']);
    expect(visitorPassDown).toContain('ADD CONSTRAINT rfid_cards_stock_status_valid');
  });

  it('widens the card inventory CHECK again for the seventh status', () => {
    // The owner's ruling of 2026-11-23 that the status list had grown past what the screen could
    // explain. The live constraint is this text, so it carries every status the API will accept, in
    // the shared list's order, because the dropdown and the badge are built from that array.
    expect(disabledUp).toContain(
      'ALTER TABLE rfid_cards DROP CONSTRAINT rfid_cards_stock_status_valid;',
    );
    expect(disabledUp).toContain('ADD CONSTRAINT rfid_cards_stock_status_valid');

    const widened = templateOf(disabledSource, 'WIDENED_CHECK');
    expect(statusesIn(widened, RFID_CARD_STOCK_STATUSES)).toEqual([...RFID_CARD_STOCK_STATUSES]);

    // No column, no new trigger and no rewrite of a row: the plastic the office holds keeps its
    // status, and switching one off is a write the existing columns already describe.
    expect(disabledUp).not.toContain('ADD COLUMN');
    expect(disabledUp).not.toContain('UPDATE rfid_cards');
    expect(disabledUp).not.toContain('CREATE TRIGGER');

    // Down puts the six back and lets PostgreSQL refuse it on a database that disabled a card.
    expect(
      statusesIn(templateOf(disabledSource, 'PREVIOUS_CHECK'), RFID_CARD_STOCK_STATUSES),
    ).toEqual(['in_stock', 'visitor_pass', 'assigned', 'lost', 'retired', 'voided']);
    expect(disabledDown).toContain('ADD CONSTRAINT rfid_cards_stock_status_valid');
  });

  it('replaces the inventory guard so a lost card has an exit and a disabled card has edges', () => {
    // Two of the three status rules in here are the ruling that cannot live in the service alone: a
    // guard that refuses the UPDATE is worth more than a writer that remembers not to attempt it.
    // One function, replaced rather than added, and both directions come from the same text.
    expect(countOf(disabledCode, 'CREATE OR REPLACE FUNCTION reject_rfid_inventory_write()')).toBe(
      1,
    );
    expect(disabledUp).toContain('inventoryGuard(false)');
    expect(disabledDown).toContain('inventoryGuard(true)');

    // `lost` is no longer frozen, so exactly one block still freezes it - the rollback's - and the
    // live rule is the narrower one that names two endings and the single way back from the third.
    expect(countOf(disabledCode, `IF OLD.stock_status IN ('lost', 'retired', 'voided')`)).toBe(1);
    expect(disabledCode).toContain(`IF OLD.stock_status IN ('retired', 'voided')`);
    expect(disabledCode).toContain(
      `IF OLD.stock_status = 'lost' AND NEW.stock_status <> 'in_stock' THEN`,
    );

    // Both edges of the new status: `assigned` is the only way in, and the shelf is not a way out.
    expect(disabledCode).toContain(
      `IF NEW.stock_status = 'disabled' AND OLD.stock_status <> 'assigned' THEN`,
    );
    expect(disabledCode).toContain(
      `AND NEW.stock_status NOT IN ('assigned', 'retired', 'lost') THEN`,
    );

    // Every refusal in the file - including the four new status arms - arrives as a check violation,
    // which is what the service maps to a 409 rather than a 500.
    expect(countOf(disabledCode, "USING ERRCODE = 'check_violation'")).toBe(
      countOf(disabledCode, 'RAISE EXCEPTION'),
    );

    // The mutable whitelist is unchanged: `disabled` is a `stock_status`, not a new column.
    expect(editableWhitelist(functionBody(disabledCode, 'reject_rfid_inventory_write'))).toEqual([
      'stock_status',
      'retired_at',
      'retired_by',
      'retired_by_role',
    ]);
  });

  it('freezes only the attributed ending once the office has four buttons and two doors', () => {
    // The owner's ruling of 2026-11-24 REVERSES two of the edges `20261123000007` wrote: a voided
    // card is not a fact about plastic any more than a switched-off one is, so it has a way back, and
    // `retired` is left alone because an office that took a retirement back would have to un-write a
    // name and a date from the row whose whole point is that they were fixed.
    const live = flat(reinstateGuard);

    expect(live).toContain(
      `IF OLD.stock_status = 'retired' AND NEW.stock_status <> OLD.stock_status`,
    );
    expect(live).not.toContain(`IF OLD.stock_status IN ('retired', 'voided')`);
    expect(live).not.toContain(`IF OLD.stock_status IN ('lost', 'retired', 'voided')`);

    // Three statuses, three doors, and every one of them the shelf. Nothing else in the domain has an
    // exit written here, so `retired` is frozen and `assigned` / `in_stock` / `visitor_pass` are
    // governed by the assignment rules rather than by this block.
    expect(live).toContain(`IF OLD.stock_status = 'lost' AND NEW.stock_status <> 'in_stock' THEN`);
    expect(live).toContain(
      `IF OLD.stock_status = 'voided' AND NEW.stock_status <> 'in_stock' THEN`,
    );
    expect(live).toContain(
      `IF OLD.stock_status = 'disabled' AND NEW.stock_status NOT IN ('in_stock', 'retired', 'lost') THEN`,
    );

    // The button the office has is Re-instate, not Enable: the way out of a switch-off is the drawer,
    // so `disabled -> assigned` is gone from the out-set rather than merely unused. An edge nothing
    // walks is documentation that lies about the surface.
    expect(live).not.toContain(`NOT IN ('assigned', 'retired', 'lost')`);
    expect(live).not.toContain(`OLD.stock_status <> 'assigned'`);

    // The other direction of the switch moved with it: any card with a future can be switched off,
    // because Disable says something about the plastic and not about who was named on it.
    expect(live).toContain(
      `IF NEW.stock_status = 'disabled' AND OLD.stock_status NOT IN ('in_stock', 'visitor_pass', 'assigned') THEN`,
    );
  });

  it('replaces the guard without widening a CHECK, adding a column or rewriting a row', () => {
    // The seven words the screen uses are the seven the domain already holds; only which moves
    // between them are legal, and that is the guard's business. So this migration is one function and
    // one comment, and a DEV database with cards in it changes nothing about them.
    expect(
      countOf(reinstateSource, 'CREATE OR REPLACE FUNCTION reject_rfid_inventory_write()'),
    ).toBe(2);
    expect(countOf(reinstateUp, 'CREATE OR REPLACE FUNCTION reject_rfid_inventory_write()')).toBe(
      1,
    );
    expect(reinstateDown).toContain('previousGuard()');

    const code = codeOnly(reinstateUp);
    expect(code).not.toContain('ALTER TABLE');
    expect(code).not.toContain('ADD CONSTRAINT');
    expect(code).not.toContain('rfid_cards_stock_status_valid');
    expect(code).not.toContain('ADD COLUMN');
    expect(code).not.toContain('UPDATE rfid_cards');
    expect(code).not.toContain('CREATE TRIGGER');
    expect(code).not.toContain('rfid_cards_retired_pairing');

    // The rollback is a restatement rather than an edit: `down()` puts the previous file's function
    // back whole, so the guard it produces is the one that test asserts on, not a third version.
    expect(flat(reinstatePrevious)).toContain(`IF OLD.stock_status IN ('retired', 'voided')`);
    expect(flat(reinstatePrevious)).toContain(
      `IF NEW.stock_status = 'disabled' AND OLD.stock_status <> 'assigned' THEN`,
    );

    // Every refusal still arrives as a check violation - the code the service maps to a 409 - and the
    // whitelist is the same four columns, since a reinstatement writes `stock_status` and, for the
    // ledger row it closes, nothing on the card at all.
    expect(countOf(reinstateGuard, "USING ERRCODE = 'check_violation'")).toBe(
      countOf(reinstateGuard, 'RAISE EXCEPTION'),
    );
    expect(editableWhitelist(reinstateGuard)).toEqual([
      'stock_status',
      'retired_at',
      'retired_by',
      'retired_by_role',
    ]);
    expect(nestedWhitelist(reinstateGuard)).toEqual(['registered_by', 'retired_by']);
  });

  it('states the assignment statuses the shared list names', () => {
    const body = constraintBody(assignmentsUp, 'rfid_assignments_status_valid');

    expect(statusesIn(body, RFID_ASSIGNMENT_STATUSES)).toEqual([...RFID_ASSIGNMENT_STATUSES]);

    // Voiding is what the office does to a card, not to a relationship.
    expect(assignmentsUp).not.toContain('voided');
  });

  it('indexes the live assignment on the one status the shared live list names', () => {
    expect(RFID_ASSIGNMENT_LIVE_STATUSES).toEqual(['assigned']);

    const predicate = `WHERE status = '${RFID_ASSIGNMENT_LIVE_STATUSES[0]}'`;
    expect(countOf(assignmentsUp, predicate)).toBe(2);

    expect(assignmentsUp).toContain(
      `CREATE UNIQUE INDEX rfid_assignments_one_live_per_card
      ON rfid_assignments (rfid_card_id)`,
    );
    expect(assignmentsUp).toContain(
      `CREATE UNIQUE INDEX rfid_assignments_one_live_per_student
      ON rfid_assignments (student_id)`,
    );
  });

  it('keeps the human capacity inside the roles the schema already has', () => {
    expect(USER_ROLES).toContain('admin');

    const cardRoles = new Set(
      literalsIn(flat(constraintBody(cardsUp, 'rfid_cards_retired_pairing'))).filter((l) =>
        (USER_ROLES as readonly string[]).includes(l),
      ),
    );
    const assignmentRoles = new Set(
      literalsIn(
        [
          'rfid_assignments_retired_pairing',
          'rfid_assignments_lost_pairing',
          'rfid_assignments_assigned_by_role_admin',
        ]
          .map((name) => flat(constraintBody(assignmentsUp, name)))
          .join(' '),
      ).filter((l) => (USER_ROLES as readonly string[]).includes(l)),
    );

    expect([...cardRoles]).toEqual(['admin']);
    expect([...assignmentRoles]).toEqual(['admin']);
  });
});

describe('the columns, and the longer list of things this schema does not have', () => {
  it('names the unique UID constraint so the application can address it', () => {
    // An unnamed inline UNIQUE gets an auto-generated `…_key`, and `ON CONSTRAINT` would then fail at
    // run time with 42704 - invisible to every text test and to every insert that does not collide.
    expect(cardsUp).toContain(
      'CONSTRAINT rfid_cards_uid_normalized_unique UNIQUE (uid_normalized)',
    );
    expect(cardsUp).not.toMatch(/uid_normalized\s+text\s+NOT NULL\s+UNIQUE/u);
  });

  it('carries no event timestamp with a DEFAULT now()', () => {
    for (const column of ['registered_at', 'retired_at']) {
      expect(cardsUp).toMatch(new RegExp(`^\\s*${column}\\s+timestamptz[^\\n]*$`, 'mu'));
      expect(cardsUp).not.toMatch(new RegExp(`${column}\\s+timestamptz[^\\n]*DEFAULT`, 'iu'));
    }

    for (const column of ['assigned_at', 'retired_at', 'lost_at']) {
      expect(assignmentsUp).not.toMatch(new RegExp(`${column}\\s+timestamptz[^\\n]*DEFAULT`, 'iu'));
    }

    // The two bookkeeping columns are the only defaults of their kind, and each table has both.
    expect(countOf(cardsUp, 'NOT NULL DEFAULT now()')).toBe(2);
    expect(countOf(assignmentsUp, 'NOT NULL DEFAULT now()')).toBe(2);
  });

  it('compares every role null-safely, which is the release migration trap', () => {
    for (const name of [
      'rfid_cards_retired_pairing',
      'rfid_cards_registered_by_role_admin',
    ] as const) {
      expect(flat(constraintBody(cardsUp, name))).toContain('IS NOT DISTINCT FROM');
    }

    for (const name of [
      'rfid_assignments_retired_pairing',
      'rfid_assignments_lost_pairing',
      'rfid_assignments_assigned_by_role_admin',
    ] as const) {
      expect(flat(constraintBody(assignmentsUp, name))).toContain('IS NOT DISTINCT FROM');
    }

    // A CHECK passes on anything that is not FALSE, and `NULL = 'admin'` is NULL, so the plain
    // operator would excuse a row with no capacity at all.
    expect(cardsUp).not.toMatch(/_by_role\s*=\s*'/u);
    expect(assignmentsUp).not.toMatch(/_by_role\s*=\s*'/u);
  });

  it('refuses a self-replacement, and does not pretend to see a successor', () => {
    expect(flat(constraintBody(assignmentsUp, 'rfid_assignments_not_self'))).toContain(
      'replacement_of_assignment_id IS NULL OR replacement_of_assignment_id <> id',
    );

    // The only evidence a `replaced` row has a successor lives on the other row, so no row-level
    // CHECK can pair them; there is no vacuous constraint here to imply otherwise.
    expect(assignmentsUp).not.toContain('replacement_needs_predecessor');
    expect(assignmentsUp).not.toContain('replaced_at');
  });

  it('holds none of the columns, tables and statuses the design ruled out', () => {
    const both = cardsCode + assignmentsCode;

    // Loss is a statement about a credential in someone's hands, and a void is the office's own
    // decision - neither is attributed on the card.
    expect(codeOnly(cardsUp)).not.toContain('lost_at');
    expect(codeOnly(cardsUp)).not.toContain('lost_by');
    expect(codeOnly(cardsUp)).not.toContain('voided_at');
    expect(codeOnly(cardsUp)).not.toContain('voided_by');

    // An assignment is a fact about the student (ruling F-3), not about the printed card.
    expect(both).not.toContain('id_record_id');
    expect(both).not.toMatch(/\bid_records\b/u);
    expect(both).not.toContain('rfid_history');

    for (const absent of [
      'label',
      'first_assigned',
      'uid_display',
      'manufacturer',
      'serial_number',
      'frequency',
      'card_type',
      'unassigned',
    ]) {
      expect(both.toLowerCase(), `expected no ${absent}`).not.toContain(absent);
    }
  });

  it('indexes the three foreign keys that answer unrestricted questions, and no actor column', () => {
    expect(assignmentsUp).toContain(
      'CREATE INDEX rfid_assignments_card_idx        ON rfid_assignments (rfid_card_id);',
    );
    expect(assignmentsUp).toContain(
      'CREATE INDEX rfid_assignments_student_idx     ON rfid_assignments (student_id);',
    );
    expect(assignmentsUp).toContain(
      'CREATE INDEX rfid_assignments_predecessor_idx ON rfid_assignments (replacement_of_assignment_id);',
    );

    // Matching every committed actor column in this schema: the read is "who did this to card X",
    // answered from the row by primary key.
    for (const column of ['registered_by', 'retired_by', 'assigned_by', 'lost_by']) {
      expect(
        (cardsUp + assignmentsUp).match(new RegExp(`INDEX\\s+\\w*${column}\\w*`, 'u')),
      ).toBeNull();
    }
  });

  it('declares exactly five SET NULL and three RESTRICT foreign keys, and no cascade', () => {
    expect(countOf(cardsUp, 'ON DELETE SET NULL')).toBe(2);
    expect(countOf(assignmentsUp, 'ON DELETE SET NULL')).toBe(3);
    expect(countOf(assignmentsUp, 'ON DELETE RESTRICT')).toBe(3);

    // An omitted referential clause is PostgreSQL's NO ACTION, which reads the same but is checked
    // at a different moment; the three restrictive links say RESTRICT because that is the promise.
    expect(cardsUp + assignmentsUp).not.toContain('ON DELETE CASCADE');
    expect(countOf(cardsUp + assignmentsUp, 'REFERENCES')).toBe(8);
  });
});

describe('the rollbacks are asymmetric on purpose', () => {
  it('refuses before destroying anything, in both migrations', () => {
    for (const [down, table] of [
      [cardsDown, 'rfid_cards'],
      [assignmentsDown, 'rfid_assignments'],
    ] as const) {
      expect(down).toContain('RAISE EXCEPTION');
      expect(down).toContain(`ERRCODE = 'object_not_in_prerequisite_state'`);
      expect(down.indexOf('RAISE EXCEPTION')).toBeLessThan(
        down.indexOf(`DROP TABLE IF EXISTS ${table}`),
      );
    }
  });

  it('refuses when either RFID table has rows, in the migration that can still see both', () => {
    expect(assignmentsDown).toContain('SELECT count(*) INTO assignments FROM rfid_assignments;');
    expect(assignmentsDown).toContain('SELECT count(*) INTO cards FROM rfid_cards;');
    expect(assignmentsDown).toContain('IF assignments > 0 OR cards > 0 THEN');
  });

  it('reads only its own table in the cards rollback, which runs after the ledger is gone', () => {
    // Knex rolls back in reverse order. A symmetric check here would meet a dropped relation and
    // fail with 42P01 instead of the deliberate refusal, which is the difference between an
    // operator reading a rule and reading a crash.
    expect(cardsDown).not.toContain('rfid_assignments');
    expect(cardsDown).toContain('IF EXISTS (SELECT 1 FROM rfid_cards) THEN');

    // Nothing here is conditional in the destructive direction: the guard either raises or the drop
    // proceeds, and the drop is not wrapped in a second check.
    expect(cardsDown).not.toMatch(/CREATE TABLE|INSERT INTO|UPDATE\s+rfid/u);
    expect(assignmentsDown).not.toMatch(/CREATE TABLE|INSERT INTO|UPDATE\s+rfid/u);
  });

  it('drops triggers, then the table, then the functions, and never with CASCADE', () => {
    for (const [down, table] of [
      [cardsDown, 'rfid_cards'],
      [assignmentsDown, 'rfid_assignments'],
    ] as const) {
      const guard = down.indexOf('RAISE EXCEPTION');
      const firstTrigger = down.indexOf(`DROP TRIGGER IF EXISTS ${table}_reject_truncate`);
      const dropTable = down.indexOf(`DROP TABLE IF EXISTS ${table};`);
      const firstFunction = down.indexOf('DROP FUNCTION IF EXISTS');

      expect(firstTrigger).toBeGreaterThan(guard);
      expect(dropTable).toBeGreaterThan(firstTrigger);
      expect(firstFunction).toBeGreaterThan(dropTable);

      // `CASCADE` here would take the foreign keys - and any rule a later migration hangs off them -
      // with the table, silently.
      expect(down).not.toContain('CASCADE');
      expect(countOf(down, 'DROP TRIGGER IF EXISTS')).toBe(3);
    }
  });

  it('leaves every non-RFID table alone', () => {
    // Both migrations read students, users and id_records in prose, so the claim that can actually
    // break is structural: nothing here creates, alters or drops a relation that is not RFID's.
    expect(cardsCode + assignmentsCode).not.toMatch(/CREATE TABLE\s+(?!rfid_)/u);
    expect(cardsCode + assignmentsCode).not.toMatch(/ALTER TABLE\s+(?!rfid_)/u);

    for (const down of [cardsDown, assignmentsDown]) {
      expect(down).not.toMatch(/DROP TABLE\s+(?!IF EXISTS rfid_)\w+/u);
      expect(down).not.toMatch(/DROP FUNCTION IF EXISTS (?!reject_rfid)/u);
      expect(down).not.toMatch(/DROP INDEX/u);
    }
  });
});
