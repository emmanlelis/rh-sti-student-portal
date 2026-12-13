import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../src/modules/users/admin-accounts.ts', import.meta.url),
  'utf8',
);
const start = source.indexOf('export async function setAdministratorAccess(');
const end = source.indexOf('export type RecoveryInput', start);
if (start < 0 || end < 0) throw new Error('Administrator access write path was not found.');
const setAccess = source.slice(start, end);

describe('Master Administrator data-layer guard', () => {
  it('refuses a persisted Master account before any status write', () => {
    const guard = setAccess.indexOf('row.is_master_admin');
    const write = setAccess.indexOf('.update({ is_active: wantsActive })');

    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(write);
    expect(setAccess).toContain("{ kind: 'master_protected' }");
  });
});
