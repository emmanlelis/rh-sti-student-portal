import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const migration = readFileSync(
  new URL('../src/db/migrations/20261214000001_master_admin_privilege.ts', import.meta.url),
  'utf8',
);

describe('Master Administrator migration contract', () => {
  it('keeps Master privilege separate from the operational Admin role', () => {
    expect(migration).toContain('ADD COLUMN is_master_admin boolean NOT NULL DEFAULT false');
    expect(migration).toContain(
      "ADD CONSTRAINT users_master_admin_role CHECK (NOT is_master_admin OR role = 'admin')",
    );
    expect(migration).not.toContain("'master_admin'");
  });

  it('enforces at most one Master Administrator with a partial unique index', () => {
    expect(migration).toContain('CREATE UNIQUE INDEX users_single_master_admin');
    expect(migration).toContain('ON users (is_master_admin)');
    expect(migration).toContain('WHERE is_master_admin;');
  });

  it('removes only the added index, constraint and column on rollback', () => {
    expect(migration).toContain('DROP INDEX IF EXISTS users_single_master_admin');
    expect(migration).toContain('DROP CONSTRAINT IF EXISTS users_master_admin_role');
    expect(migration).toContain('DROP COLUMN IF EXISTS is_master_admin');
  });
});
