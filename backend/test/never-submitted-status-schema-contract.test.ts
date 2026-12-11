import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { APPLICATION_STATUS_TRANSITIONS } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

/**
 * Phase 5B Group 2 fixed the collision Group 1 measured: `id_applications_submitted_needs_timestamp`
 * refused `draft -> cancelled`, and the replacement decision needed both that edge and
 * `draft -> rejected`. The fix is one added clause to one CHECK, and this file is what keeps it
 * that size.
 *
 * The rule it protects is the one the brief states: do not fabricate a `submitted_at`, and do not
 * weaken an unrelated lifecycle constraint. Those are the two ways this migration could have been
 * written wrong, so the assertions are the two directions of the same question - the original
 * expression is still in the new one verbatim, and the only statuses the new clause speaks about
 * are the ones the shared state machine lets a draft reach on its own.
 *
 * What PostgreSQL accepts is not tested here; `cancelled-status-integration.test.ts` writes the
 * rows and asks the server.
 */

function sourceOf(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../src/db/migrations/${name}`, import.meta.url)),
    'utf8',
  );
}

const migrationSource = sourceOf('20261108000002_never_submitted_statuses.ts');

/** Everything after the first block comment, which is this migration's header. */
const afterHeader = migrationSource.slice(migrationSource.indexOf('*/') + 2);

/** The header argues for its omissions in prose, so absence is asserted against code only. */
const code = afterHeader
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

function constraintBodyAfter(marker: string, text: string): string {
  const start = text.indexOf(marker);
  if (start === -1) throw new Error(`"${marker}" was not found.`);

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

/** SQL is whitespace-insensitive; the comparison is about the expression, not the formatting. */
function flatten(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

/** The migration names its literals in constants; read them the way knex interpolates them. */
function declaredValue(name: string): string {
  const match = new RegExp(`const ${name} =\\s*(['"\`])([\\s\\S]*?)\\1;`).exec(code);
  if (!match) throw new Error(`"${name}" is not declared in this migration.`);
  return String(match[2]);
}

function interpolated(sql: string): string {
  return sql.replace(/\$\{(\w+)\}/g, (_whole, name: string) => declaredValue(name));
}

const CONSTRAINT = 'id_applications_submitted_needs_timestamp';

const phase2 = sourceOf('20261031000003_applications.ts');
const phase2Body = flatten(constraintBodyAfter(`CONSTRAINT ${CONSTRAINT} CHECK (`, phase2));

const up = code.slice(
  code.indexOf('export async function up'),
  code.indexOf('export async function down'),
);
const down = code.slice(code.indexOf('export async function down'));
const newBody = flatten(
  interpolated(constraintBodyAfter(`ADD CONSTRAINT ${CONSTRAINT} CHECK (`, up)),
);

/** The statuses a draft may reach without going through `submitted` - the widening's whole subject. */
const neverSubmitted = APPLICATION_STATUS_TRANSITIONS.draft.filter(
  (status) => status !== 'submitted',
);

describe('the never-submitted migration widens one CHECK', () => {
  it('drops and re-adds exactly the constraint it is about', () => {
    expect(up).toContain(`DROP CONSTRAINT ${CONSTRAINT}`);
    expect(up).toContain(`ADD CONSTRAINT ${CONSTRAINT}`);

    const widened = [...up.matchAll(/ADD CONSTRAINT (\w+)/g)].map((match) => match[1]);
    expect(widened).toEqual([CONSTRAINT]);
  });

  it('alters one table and creates nothing', () => {
    const altered = [...code.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]);
    expect([...new Set(altered)]).toEqual(['id_applications']);

    expect(code).not.toMatch(/\bCREATE TABLE\b/);
    expect(code).not.toMatch(/\bDROP TABLE\b/);
    expect(code).not.toMatch(/\bADD COLUMN\b/);
    expect(code).not.toMatch(/\bCREATE INDEX\b/);
  });

  it('keeps the Phase 2 expression inside the new one', () => {
    // The widening adds a clause rather than restating the rule, so both halves of what Phase 2
    // wrote are still in the live CHECK, word for word.
    const [draftClause, submittedClause] = [
      "(status = 'draft' AND submitted_at IS NULL)",
      "(status <> 'draft' AND submitted_at IS NOT NULL)",
    ] as const;

    expect(phase2Body).toBe(`${draftClause} OR ${submittedClause}`);
    expect(newBody).toContain(draftClause);
    expect(newBody).toContain(submittedClause);
  });

  it('names only the statuses a draft can reach on its own', () => {
    expect(neverSubmitted).toEqual(['cancelled', 'rejected']);

    const exempt = [...newBody.matchAll(/status IN \(([^)]*)\)/g)].flatMap((match) =>
      String(match[1])
        .split(',')
        .map((literal) => literal.trim().replace(/'/g, '')),
    );
    expect([...new Set(exempt)].sort()).toEqual([...neverSubmitted].sort());

    // The whole expression mentions no other status literal. Every status the vocabulary holds
    // besides these three is covered by the untouched `status <> 'draft' AND submitted_at IS NOT
    // NULL` clause, so anything appearing here that is not `draft` or an exempt status would be a
    // second exemption nobody asked for.
    const mentioned = [...newBody.matchAll(/'([^']*)'/g)].map((match) => String(match[1]));
    expect([...new Set(mentioned)].sort()).toEqual([...neverSubmitted, 'draft'].sort());
  });

  it('adds no data rewrite and touches no other rule', () => {
    expect(code).not.toMatch(/\bUPDATE\b/);
    expect(code).not.toMatch(/\bDELETE\b/);
    expect(code).not.toMatch(/\bINSERT\b/);

    // The two things a reader might "fix" on the way past. `submitted_at` is never set by this
    // migration, and the restore list belongs to the ledger, not to the application.
    expect(code).not.toMatch(/submitted_at\s*=/);
    expect(code).not.toContain('replacement_requests_previous_status_valid');
    expect(code).not.toContain('require_documents');
    expect(code).not.toContain('id_records');
  });

  it('documents the column the way the new rule reads', () => {
    expect(up).toContain('COMMENT ON COLUMN id_applications.submitted_at');
    expect(flatten(up)).toContain('never left draft');
  });

  it('sorts after both the CHECK it widens and the migration that left it alone', () => {
    const names = readdirSync(new URL('../src/db/migrations/', import.meta.url)).sort();
    const own = names.indexOf('20261108000002_never_submitted_statuses.ts');
    expect(own, 'this migration is not in the migrations directory').toBeGreaterThanOrEqual(0);

    for (const earlier of [
      '20261031000003_applications.ts',
      '20261108000001_cancelled_status.ts',
    ]) {
      expect(names.indexOf(earlier), `${earlier} must apply first`).toBeLessThan(own);
    }
  });
});

describe('the rollback restores the original rule', () => {
  it('puts the Phase 2 expression back verbatim', () => {
    // Two halves of one claim: the constant the rollback interpolates is the Phase 2 text, and
    // the rollback rebuilds the constraint from that constant alone.
    expect(flatten(declaredValue('ORIGINAL_CHECK'))).toBe(phase2Body);
    expect(down).toContain(`ADD CONSTRAINT ${CONSTRAINT}`);
    expect(down).toContain('CHECK (${ORIGINAL_CHECK});');
  });

  it('clears the comment it added', () => {
    expect(down).toContain('COMMENT ON COLUMN id_applications.submitted_at IS NULL');
  });

  it('deletes nothing to make the old constraint satisfiable', () => {
    // Honest about the consequence: PostgreSQL validates the restored CHECK against every row, so
    // a rollback after a never-submitted application was ended fails with 23514 rather than
    // falsifying a submission time. That is the correct outcome, and the migration says so.
    expect(down).not.toMatch(/\bUPDATE\b/);
    expect(down).not.toMatch(/\bDELETE\b/);
  });
});
