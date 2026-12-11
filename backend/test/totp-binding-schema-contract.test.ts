import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { USER_ROLES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import {
  TOTP_SECRET_BYTES,
  encodeBase32,
  generateTotpSecret,
  isCanonicalTotpSecret,
} from '../src/modules/auth/totp.js';

/**
 * The two columns an administrator's second factor lives in, read as the text PostgreSQL was told.
 *
 * The rule this file exists to keep is a lockout rule: an account is challenged exactly when it has a
 * device, and never otherwise. Both halves of that are decided by columns this migration adds, and both
 * are easy to undo with an edit that looks like tidying - make the secret required, add a default
 * timestamp, move the role test into a plain comparison. None of those would be caught by the service
 * tests, which run against a fake.
 *
 * What the rows themselves do is proved by `test-integration/totp-binding-integration.test.ts`: the same
 * inserts refused or accepted by a real database.
 */

const migrationSql = readFileSync(
  fileURLToPath(
    new URL('../src/db/migrations/20261124000002_admin_totp_binding.ts', import.meta.url),
  ),
  'utf8',
);

const upSql = migrationSql.slice(
  migrationSql.indexOf('export async function up'),
  migrationSql.indexOf('export async function down'),
);

const downSql = migrationSql.slice(migrationSql.indexOf('export async function down'));

function statementsOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('//'))
    .join('\n');
}

const statements = statementsOf(upSql);
const downStatements = statementsOf(downSql);

/** Walk the balanced parentheses of one CHECK, and fail loudly if the constraint moved. */
function constraintBody(constraintName: string): string {
  const marker = `ADD CONSTRAINT ${constraintName} CHECK (`;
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

/** A column definition, read as far as the end of its line. */
function columnDefinition(column: string): string {
  const match = statements.match(new RegExp(`ADD COLUMN\\s+${column}[^\\n]*`, 'u'));
  if (!match) throw new Error(`Column "${column}" was not added in the up() SQL.`);
  return match[0];
}

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

const alphabet = constraintBody('users_totp_secret_base32');
const coherence = constraintBody('users_totp_binding_coherent');
const adminOnly = constraintBody('users_totp_admin_only');

describe('the administrator binding columns match what the login path reads', () => {
  it('adds exactly two columns, and an account that never enrolled has both empty', () => {
    // A third column here - a per-account or per-deployment "require a code" flag - is how a migration
    // ends up locking the office out of its own system, which is the ruling this file is written against.
    expect(countOf(statements, 'ADD COLUMN')).toBe(2);
    expect(statements).toContain('ADD COLUMN totp_secret');
    expect(statements).toContain('ADD COLUMN totp_enabled_at');

    for (const column of ['totp_secret', 'totp_enabled_at']) {
      expect(columnDefinition(column), column).not.toContain('NOT NULL');
      expect(columnDefinition(column), column).not.toMatch(/DEFAULT/iu);
    }
  });

  it('gives the secret its text type and the moment its timestamp, and does not guess either', () => {
    expect(columnDefinition('totp_secret')).toContain('text');
    expect(columnDefinition('totp_enabled_at')).toContain('timestamptz');

    // A `DEFAULT now()` on the moment would challenge every administrator the deployment has, with no
    // device to answer, and a default secret would be a key nobody was given.
    expect(statements).not.toMatch(/totp_enabled_at\s+timestamptz\s+DEFAULT/iu);
    expect(statements).not.toMatch(/totp_secret\s+text\s+DEFAULT/iu);
  });

  it('holds the secret in the form an authenticator app is handed', () => {
    expect(alphabet).toContain("totp_secret ~ '^[A-Z2-7]+$'");
    expect(alphabet).toContain('length(totp_secret) >= 16');
    expect(alphabet).toContain('length(totp_secret) % 8 = 0');

    // The branch that lets an un-enrolled account exist at all. Without it every student row in the
    // table would violate the CHECK the moment the constraint was added.
    expect(alphabet.replace(/\s+/gu, ' ')).toContain('totp_secret IS NULL OR (');

    // Lower case, padding and spaces are the shapes a human paste brings, and the column refuses them so
    // that a stored key is always one an app can be re-shown from.
    expect(alphabet).not.toMatch(/A-Za-z/u);
    expect(alphabet).not.toMatch(/2-7=/u);
    expect(alphabet).not.toContain('lower(');
  });

  it('accepts the key the generator makes, which is the pair the CHECK and totp.ts must never split', () => {
    const generated = generateTotpSecret();

    expect(isCanonicalTotpSecret(generated)).toBe(true);
    expect(generated).toMatch(/^[A-Z2-7]+$/u);
    expect(generated.length % 8).toBe(0);
    expect(generated.length).toBeGreaterThanOrEqual(16);
    expect(encodeBase32(Buffer.alloc(TOTP_SECRET_BYTES, 0))).toHaveLength(generated.length);
  });

  it('refuses a half-bound row in both directions, which is what makes the login gate honest', () => {
    expect(coherence).toContain('(totp_secret IS NULL OR totp_enabled_at IS NOT NULL)');
    expect(coherence).toContain('(totp_enabled_at IS NULL OR totp_secret IS NOT NULL)');

    // Both implications, not one: the first stops a secret nobody can sign in with, and the second stops
    // a challenge no key could ever answer. Either alone leaves a state the screen cannot explain.
    expect(countOf(coherence, 'IS NULL OR')).toBe(2);

    // Written as implications rather than `NOT NULL = NOT NULL`, and with the columns themselves left
    // nullable, so the empty/empty case - every account in the school today - stays legal.
    expect(coherence).not.toContain('NOT NULL = NOT NULL');
  });

  it('keeps the binding inside the administrator role, null-safely', () => {
    expect(adminOnly).toContain('totp_secret IS NULL OR');
    expect(adminOnly).toContain("role IS NOT DISTINCT FROM 'admin'");

    // The same trap the release migration documents: a CHECK passes on anything that is not FALSE, so a
    // plain comparison against a missing role is not a refusal but a pass.
    expect(adminOnly).not.toMatch(/role\s*=\s*'admin'/u);

    // The literal is the shared vocabulary's, not a word this file invented.
    expect(USER_ROLES).toContain('admin');
    expect([
      ...new Set(adminOnly.match(/'(admin|student)'/gu)?.map((word) => word.slice(1, -1))),
    ]).toEqual(['admin']);
  });

  it('names three constraints and no more, all on the users table', () => {
    expect(countOf(statements, 'ADD CONSTRAINT')).toBe(3);

    for (const name of [
      'users_totp_secret_base32',
      'users_totp_binding_coherent',
      'users_totp_admin_only',
    ]) {
      expect(statements, `expected the constraint named ${name}`).toContain(
        `ADD CONSTRAINT ${name}`,
      );
      expect(name.startsWith('users_'), name).toBe(true);
    }

    expect(statements).not.toMatch(/ALTER TABLE\s+(?!users)\w+/u);
  });

  it('says on the schema what the columns are, since the value is the point of them', () => {
    for (const column of ['totp_secret', 'totp_enabled_at']) {
      expect(statements).toContain(`COMMENT ON COLUMN users.${column} IS`);
    }

    // The plain-text ruling is written where a reader of the schema meets it, not only in a docstring.
    expect(statements).toContain('Plain text by ruling');
  });

  it('rewrites nothing: no backfill, no index, no new table, no second factor of its own', () => {
    expect(statements).not.toMatch(/UPDATE\s+users/u);
    expect(statements).not.toMatch(/INSERT INTO/u);
    expect(statements).not.toMatch(/CREATE TABLE/u);
    expect(statements).not.toMatch(/CREATE INDEX/u);

    // The ruled-out extras, each of which reads later like an improvement: recovery codes, a per-login
    // counter, an encrypted column with an initialisation vector, and a master key.
    for (const absent of [
      'recovery_code',
      'totp_verified_at',
      'last_code',
      'totp_attempts',
      'iv',
      'nonce',
      'master_key',
    ]) {
      expect(
        statements.toLowerCase(),
        `expected no ${absent} in the binding migration`,
      ).not.toContain(absent);
    }
  });

  it('rolls the whole feature back, constraints first, and takes the enrolments with it', () => {
    for (const name of [
      'users_totp_admin_only',
      'users_totp_binding_coherent',
      'users_totp_secret_base32',
    ]) {
      expect(downStatements).toContain(`DROP CONSTRAINT IF EXISTS ${name}`);
    }

    for (const column of ['totp_enabled_at', 'totp_secret']) {
      expect(downStatements).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }

    // A CHECK is the only thing that reads the columns it guards, so it has to leave first; and dropping
    // a column takes its comment with it, so nothing here is left orphaned.
    expect(downStatements.indexOf('DROP CONSTRAINT')).toBeLessThan(
      downStatements.indexOf('DROP COLUMN'),
    );

    expect(downStatements).not.toMatch(/DROP TABLE/u);
    expect(downStatements).not.toMatch(/UPDATE\s+users/u);
    expect(downStatements).not.toMatch(/ALTER TABLE\s+(?!users)\w+/u);
  });
});
