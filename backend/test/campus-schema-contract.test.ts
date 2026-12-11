import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  CAMPUS_DIRECTIONS,
  CAMPUS_HOLDER_KINDS,
  CAMPUS_OUTCOMES,
  CAMPUS_REFUSALS,
  DEFAULT_CAMPUS_DEDUPE_SECONDS,
  MAX_CAMPUS_DEDUPE_SECONDS,
  MIN_CAMPUS_DEDUPE_SECONDS,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * CM-2 and HB-1, read out of the migrations instead of out of a database.
 *
 * The campus register's rules are mostly about the gap between two tables: which column is allowed to
 * be empty when another one is not, which of the two holder references a row may fill, and what
 * PostgreSQL is permitted to do to a row after the office stopped writing it. Those are the claims
 * below, and they are the ones a live-row test cannot make when it is read backwards - an integration
 * suite proves a bad row was refused, and only proves the *first* bad row it tried.
 *
 * The family that matters most here is the holder CHECKs. `campus_events.student_id` is
 * `ON DELETE SET NULL`, which means PostgreSQL will one day write a NULL into a row the office wrote
 * with a student in it, and a CHECK of the shape "a student event has a student_id" would be violated
 * by that referential action - the same trap `rfid_assignments` documents for `assigned_by`, arriving
 * here by a different road. So every pairing is asserted in its *direction*: from the column that is
 * present to the tag, never from the tag to the column. That is a property of the SQL text, and this
 * is the only place it can be checked without deleting a student to find out.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261126000001_campus_monitoring.ts', import.meta.url),
  ),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const downSql = migrationSql.slice(migrationSql.indexOf('export async function down'));

/**
 * HB-1, the heartbeat row beside the register. Read the same way because it is the opposite kind of
 * object: `campus_events` is guarded against every write PostgreSQL can be asked to undo, and this table
 * is overwritten every thirty seconds and rolled back without a argument. The absence claims below -
 * no trigger, no index, no `updated_at` - are therefore the ones that hold the two apart, and an
 * absence can only be proven against the text that would have stated it.
 */
const heartbeatSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261210000001_campus_device_heartbeat.ts', import.meta.url),
  ),
  'utf8',
);

const heartbeatUpSql = heartbeatSql.slice(
  heartbeatSql.indexOf('export async function up'),
  heartbeatSql.indexOf('export async function down'),
);

const heartbeatDownSql = heartbeatSql.slice(heartbeatSql.indexOf('export async function down'));

/** Comment lines argue in prose, and that prose names the very columns an absence claim is about. */
function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const statements = statementsOf(upSql);
const downStatements = statementsOf(downSql);
const heartbeatStatements = statementsOf(heartbeatUpSql);
const heartbeatDownStatements = statementsOf(heartbeatDownSql);

/** One `CREATE TABLE`, from its opening parenthesis to the semicolon that closes the body. */
function tableBody(table: string, source = statements): string {
  const marker = `CREATE TABLE ${table} (`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Table "${table}" was not created in up().`);

  const end = source.indexOf('\n    );', start);
  if (end === -1) throw new Error(`Table "${table}" was never closed.`);
  return source.slice(start, end);
}

/** Walk the balanced parentheses of one CHECK, and fail loudly if the constraint moved. */
function constraintBody(constraintName: string, source = statements): string {
  const marker = `CONSTRAINT ${constraintName} CHECK (`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`CHECK constraint "${constraintName}" was not found in up().`);

  let cursor = start + marker.length;
  let depth = 1;
  while (cursor < source.length && depth > 0) {
    const character = source[cursor];
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    cursor += 1;
  }

  return source.slice(start + marker.length, cursor - 1);
}

/** A column as its own table states it, read as far as the end of its line. */
function columnDefinition(table: string, column: string, source = statements): string {
  const match = tableBody(table, source).match(new RegExp(`^\\s+${column}\\s+[^\\n]*`, 'm'));
  if (!match) throw new Error(`Column "${table}.${column}" was not declared in up().`);
  return match[0];
}

/** The columns a table declares, in the order it declares them. */
function columnsOf(table: string, source = statements): string[] {
  return [
    ...tableBody(table, source).matchAll(/^\s+([a-z_]+)\s+(?:uuid|text|integer|timestamptz)/gm),
  ].map((match) => match[1] as string);
}

function quotedList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ');
}

const DEVICES = 'campus_devices';
const EVENTS = 'campus_events';
const VISITORS = 'visitors';
const HEARTBEATS = 'campus_device_heartbeats';

describe('the doors carry the direction, and the reader is trusted with nothing else', () => {
  it('states the direction domain from the shared vocabulary, on the device and on the event', () => {
    const expected = `IN (${quotedList(CAMPUS_DIRECTIONS)})`;
    expect(constraintBody('campus_devices_direction_valid')).toContain(expected);
    expect(constraintBody('campus_events_direction_valid')).toContain(expected);
  });

  it('names the device that may not be dropped out from under its own log', () => {
    expect(columnDefinition(EVENTS, 'device_id')).toContain('NOT NULL');
    expect(columnDefinition(EVENTS, 'device_id')).toContain('REFERENCES campus_devices (id)');
    expect(columnDefinition(EVENTS, 'device_id')).toContain('ON DELETE RESTRICT');
  });

  it('keys a device by name and by key, so a rotation and a lookup are both exact', () => {
    expect(columnDefinition(DEVICES, 'name')).toContain('UNIQUE');
    expect(columnDefinition(DEVICES, 'secret_digest')).toContain('UNIQUE');
    expect(columnDefinition(DEVICES, 'name')).toContain('NOT NULL');
  });

  it('gives every door a debounce window, bounded by the numbers @rh-sti/shared states', () => {
    expect(columnDefinition(DEVICES, 'dedupe_seconds')).toContain(
      `NOT NULL DEFAULT ${DEFAULT_CAMPUS_DEDUPE_SECONDS}`,
    );
    expect(constraintBody('campus_devices_dedupe_bounds')).toContain(
      `BETWEEN ${MIN_CAMPUS_DEDUPE_SECONDS} AND ${MAX_CAMPUS_DEDUPE_SECONDS}`,
    );
  });

  it('stores a digest of the device key and nothing that can be turned back into it', () => {
    expect(constraintBody('campus_devices_digest_shape')).toContain("'^[0-9a-f]{64}$'");
    // The device table is the only place a credential lives, so its column list *is* the claim: a
    // plaintext key, a second secret, or a copy of the JWT signing convention would have to appear here.
    expect(columnsOf(DEVICES)).toEqual([
      'id',
      'name',
      'location',
      'direction',
      'secret_digest',
      'dedupe_seconds',
      'created_at',
      'updated_at',
    ]);
  });

  it('keeps the one mutable table on the shared updated_at trigger', () => {
    expect(statements).toContain(
      'CREATE TRIGGER campus_devices_set_updated_at\n      BEFORE UPDATE ON campus_devices\n      FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
    );
  });
});

describe('one event table, tagged', () => {
  it('states the outcome and holder domains from the shared vocabularies', () => {
    expect(constraintBody('campus_events_outcome_valid')).toContain(
      `IN (${quotedList(CAMPUS_OUTCOMES)})`,
    );
    expect(constraintBody('campus_events_holder_kind_valid')).toContain(
      `IN (${quotedList(CAMPUS_HOLDER_KINDS)})`,
    );
  });

  it('admits the refusals the register shipped with, and records none of them twice', () => {
    // The domain travels with the vocabulary it was written against. `pass_closed` arrives with the
    // visitor book's own states (VP-2) and is asserted against the CHECK that replaces this one, because
    // the file below is a record of what the register shipped with, not of what the schema now allows.
    const domain = constraintBody('campus_events_refusal_domain');
    for (const refusal of CAMPUS_REFUSALS.filter((word) => word !== 'pass_closed')) {
      expect(domain).toContain(`'${refusal}'`);
    }
    expect(domain).not.toContain("'pass_closed'");
    expect(constraintBody('campus_events_duplicate_not_recorded')).toContain(
      "refusal IS DISTINCT FROM 'duplicate'",
    );
  });

  it('pairs the outcome with the reason, in both directions', () => {
    const body = constraintBody('campus_events_refusal_pairing');
    expect(body).toContain("outcome = 'accepted' AND refusal IS NULL");
    expect(body).toContain("outcome = 'rejected' AND refusal IS NOT NULL");
  });

  it('requires an accepted passage to name the kind of person who walked', () => {
    expect(constraintBody('campus_events_accepted_has_holder')).toContain(
      "outcome = 'rejected' OR holder_kind IS NOT NULL",
    );
  });

  it('holds the two holder columns apart, and tags whichever one is filled', () => {
    expect(constraintBody('campus_events_one_holder')).toContain(
      'student_id IS NULL OR visitor_id IS NULL',
    );
    expect(constraintBody('campus_events_student_tagged')).toContain(
      "student_id IS NULL OR holder_kind = 'student'",
    );
    expect(constraintBody('campus_events_visitor_tagged')).toContain(
      "visitor_id IS NULL OR holder_kind = 'visitor'",
    );
  });

  it('writes every pairing from the column that is present, so a roster deletion cannot break it', () => {
    // The point of the section. A CHECK that read the other way - `holder_kind = 'student' implies
    // student_id IS NOT NULL` - is violated by the referential UPDATE the foreign key itself asks
    // PostgreSQL to perform, which is the failure the RFID guard documents for assigned_by.
    const pairings = ['campus_events_one_holder', 'campus_events_student_tagged'];

    for (const name of pairings) {
      expect(constraintBody(name)).not.toContain('student_id IS NOT NULL');
    }

    expect(constraintBody('campus_events_visitor_tagged')).not.toContain('visitor_id IS NOT NULL');
    expect(columnDefinition(EVENTS, 'student_id')).toContain('ON DELETE SET NULL');
    expect(columnDefinition(EVENTS, 'visitor_id')).toContain('ON DELETE SET NULL');
  });

  it('makes an unregistered card the only event without a row to name', () => {
    const body = constraintBody('campus_events_card_resolution');
    expect(body).toContain("refusal = 'unknown_card' AND card_id IS NULL");
    expect(body).toContain("refusal IS DISTINCT FROM 'unknown_card' AND card_id IS NOT NULL");
    expect(columnDefinition(EVENTS, 'card_id')).toContain('REFERENCES rfid_cards (id)');
    expect(columnDefinition(EVENTS, 'card_id')).toContain('ON DELETE RESTRICT');
  });

  it('carries the UID beside the reference, because the UID is the one fact a stranger has', () => {
    expect(columnDefinition(EVENTS, 'uid_normalized')).toContain('NOT NULL');
    expect(constraintBody('campus_events_uid_present')).toContain('BETWEEN 4 AND 40');
  });

  it('takes the moment from the server and refuses a default that would fake it', () => {
    // No DEFAULT on purpose: a column that answers for itself invites a write path that never states
    // the clock it means. The service supplies transaction_timestamp(), which is what makes the
    // debounce window and the feed agree with the transaction that wrote them.
    expect(columnDefinition(EVENTS, 'occurred_at')).toContain('timestamptz NOT NULL');
    expect(columnDefinition(EVENTS, 'occurred_at')).not.toContain('DEFAULT');
  });

  it('is append-only through the shared function, and guarded against the harness too', () => {
    expect(statements).toContain(
      'CREATE TRIGGER campus_events_is_append_only\n      BEFORE UPDATE OR DELETE ON campus_events\n      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write()',
    );
    expect(statements).toContain(
      'CREATE TRIGGER campus_events_reject_truncate\n      BEFORE TRUNCATE ON campus_events\n      FOR EACH STATEMENT EXECUTE FUNCTION reject_campus_event_truncate()',
    );
    expect(statements).toContain('IF EXISTS (SELECT 1 FROM campus_events) THEN');
  });

  it('indexes the log for the two questions the screen and the door ask', () => {
    for (const column of ['device_id', 'card_id', 'student_id', 'visitor_id']) {
      expect(statements).toMatch(
        new RegExp(`CREATE INDEX campus_events_${column.replace(/_id$/u, '')}_idx`),
      );
    }
    expect(statements).toContain('CREATE INDEX campus_events_recent_idx');
    expect(statements).toContain('(occurred_at DESC)');
    expect(statements).toContain(
      'CREATE INDEX campus_events_dedupe_idx  ON campus_events (device_id, uid_normalized, occurred_at DESC)',
    );
  });

  it('has no actor columns, because the door is not a person and the tap has no author', () => {
    expect(columnsOf(EVENTS)).toEqual([
      'id',
      'occurred_at',
      'device_id',
      'direction',
      'outcome',
      'refusal',
      'uid_normalized',
      'card_id',
      'holder_kind',
      'student_id',
      'visitor_id',
    ]);
  });
});

describe('the visitor book is a book, not a second roster', () => {
  it('refuses to be an account', () => {
    const body = tableBody(VISITORS);
    expect(body).not.toContain('REFERENCES students');
    expect(body).not.toContain('student_accounts');
    expect(columnsOf(VISITORS)).toEqual([
      'id',
      'full_name',
      'host',
      'purpose',
      'rfid_card_id',
      'valid_from',
      'valid_until',
      'issued_by',
      'issued_by_role',
      'created_at',
      'updated_at',
    ]);
  });

  it('issues the pass as a registered card, held by RESTRICT and repeated by design', () => {
    expect(columnDefinition(VISITORS, 'rfid_card_id')).toContain('NOT NULL');
    expect(columnDefinition(VISITORS, 'rfid_card_id')).toContain('REFERENCES rfid_cards (id)');
    expect(columnDefinition(VISITORS, 'rfid_card_id')).toContain('ON DELETE RESTRICT');
    // The same plastic serves a later visitor, so which row is current is a window question. A unique
    // constraint here would make the second visitor of the term a database error.
    expect(columnDefinition(VISITORS, 'rfid_card_id')).not.toContain('UNIQUE');
    expect(statements).toContain('CREATE INDEX visitors_card_idx ON visitors (rfid_card_id)');
    expect(statements).not.toContain('CREATE UNIQUE INDEX visitors');
  });

  it('keeps the visit inside a window that opens before it closes', () => {
    expect(constraintBody('visitors_window_ordered')).toContain('valid_until > valid_from');
    expect(columnDefinition(VISITORS, 'valid_from')).toContain('NOT NULL');
    expect(columnDefinition(VISITORS, 'valid_until')).toContain('NOT NULL');
  });

  it('attributes the issue the way every other office act is attributed', () => {
    expect(columnDefinition(VISITORS, 'issued_by')).toContain('REFERENCES users (id)');
    expect(columnDefinition(VISITORS, 'issued_by')).toContain('ON DELETE SET NULL');
    expect(constraintBody('visitors_issued_by_role_admin')).toContain(
      "issued_by_role IS NOT DISTINCT FROM 'admin'",
    );
    expect(statements).not.toContain('CREATE INDEX visitors_issued_by');
  });
});

describe('the heartbeat row is telemetry the next beat replaces', () => {
  // Every reader below is handed its migration explicitly. The defaults in the helpers point at CM-2,
  // and a heartbeat assertion that silently read the campus table instead would pass for the wrong
  // reason - which is the one way a text contract test can lie.
  const hb = heartbeatStatements;

  it('creates one table whose key is the door it belongs to', () => {
    expect(hb).toContain(`CREATE TABLE ${HEARTBEATS} (`);
    expect(columnDefinition(HEARTBEATS, 'device_id', hb)).toContain('uuid PRIMARY KEY');
  });

  it('carries the beat out with the door it describes', () => {
    // The one campus reference that is not RESTRICT, and not by accident: `campus_events.device_id`
    // refuses to lose a door that a passage still names, while a beat answers a question nobody is
    // asking once the reader is de-provisioned. The register's own deletion is the only route here.
    expect(columnDefinition(HEARTBEATS, 'device_id', hb)).toContain(
      'REFERENCES campus_devices (id)',
    );
    expect(columnDefinition(HEARTBEATS, 'device_id', hb)).toContain('ON DELETE CASCADE');
    expect(columnDefinition(EVENTS, 'device_id')).toContain('ON DELETE RESTRICT');
  });

  it('takes the moment from the server and refuses a default that would fake it', () => {
    // Same ruling the register's `occurred_at` carries, for a sharper reason: with a default, a row
    // could be created for a reader that never spoke, which is the exact state `never` exists to name.
    expect(columnDefinition(HEARTBEATS, 'last_seen_at', hb)).toContain('timestamptz NOT NULL');
    expect(columnDefinition(HEARTBEATS, 'last_seen_at', hb)).not.toContain('DEFAULT');
  });

  it('is two columns and nothing else', () => {
    // The exhaustive list is where "no `updated_at` column" is stated. A table whose only mutable column
    // is the timestamp it is dated by has nothing left for a second clock to record, and a column that
    // is written but never read is a column the next migration will be asked to index.
    expect(columnsOf(HEARTBEATS, hb)).toEqual(['device_id', 'last_seen_at']);
  });

  it('attaches no trigger, because a guard would refuse the only write this table takes', () => {
    expect(hb).not.toMatch(/CREATE TRIGGER/u);
    expect(hb).not.toContain('set_updated_at()');
    expect(hb).not.toContain('reject_append_only_write()');
  });

  it('adds no index, because the primary key already is one on that column', () => {
    // Every other foreign key in this schema gets a supporting index, and the reason this one does not
    // is that the key and the reference are the same column: a second on the same column would be
    // written on every beat of every door to serve a lookup the unique constraint already serves.
    expect(hb).not.toMatch(/CREATE (?:UNIQUE )?INDEX/u);
  });

  it('says on the schema what the row is, and what no row means', () => {
    expect(hb).toContain(`COMMENT ON TABLE ${HEARTBEATS} IS`);
    for (const column of ['device_id', 'last_seen_at']) {
      expect(hb, column).toContain(`COMMENT ON COLUMN ${HEARTBEATS}.${column} IS`);
    }

    // The two sentences the design turns on, quoted rather than paraphrased: a reader of this table who
    // mistakes it for the register would start treating a missing row as a deletion, and a monitor that
    // reads an old timestamp where silence belongs reports a dead gate for a never-flashed board.
    expect(hb).toContain('Not attendance evidence');
    expect(hb).toContain('Absence of a row means no beat was ever received');
  });

  it('drops the telemetry without arguing, and without reaching past it', () => {
    // The rollback is the mirror of the register's: no count, no refusal, because nothing stored here is
    // evidence. And it names one table - the door row and every passage stay exactly where they are.
    expect(heartbeatDownStatements).toContain(`DROP TABLE IF EXISTS ${HEARTBEATS}`);
    expect(heartbeatDownStatements).not.toMatch(/count\(\*\)/u);
    expect(heartbeatDownStatements).not.toMatch(/RAISE EXCEPTION/u);
    expect(heartbeatDownStatements).not.toContain(DEVICES);
    expect(heartbeatDownStatements).not.toContain(EVENTS);
  });
});

describe('a used register is not rolled back', () => {
  it('counts both evidence tables before it drops anything', () => {
    expect(downStatements).toContain('SELECT count(*) INTO events FROM campus_events');
    expect(downStatements).toContain('SELECT count(*) INTO visitors FROM visitors');
    expect(downStatements).toContain('IF events > 0 OR visitors > 0 THEN');
    expect(downStatements).toContain("ERRCODE = 'object_not_in_prerequisite_state'");
  });

  it('removes the triggers and the function before the relations they sit on', () => {
    const order = [
      'DROP TRIGGER IF EXISTS campus_events_reject_truncate ON campus_events',
      'DROP FUNCTION IF EXISTS reject_campus_event_truncate()',
      'DROP TABLE IF EXISTS campus_events',
      'DROP TABLE IF EXISTS visitors',
      'DROP TRIGGER IF EXISTS campus_devices_set_updated_at ON campus_devices',
      'DROP TABLE IF EXISTS campus_devices',
    ].map((needle) => downStatements.indexOf(needle));

    expect(order.every((at) => at !== -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
