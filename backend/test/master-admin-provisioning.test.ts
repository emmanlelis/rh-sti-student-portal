import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { runMasterProvisioning } from '../src/db/scripts/provision-master-admin.js';
import type { PromptIo } from '../src/db/scripts/_prompt.js';
import type { MasterAdminProvisioningOutcome } from '../src/modules/users/master-admin-provisioning.js';

function prompt(answers: string[]) {
  const output: string[] = [];
  const io: PromptIo = {
    ask: async () => answers.shift() ?? '',
    askHidden: async () => '',
    say: (message) => output.push(message),
    close: () => undefined,
  };
  return { io, output };
}

describe('guarded Master Administrator provisioning command', () => {
  it('does not call the provisioner without a readable target database', async () => {
    const { io } = prompt([]);
    const provision = vi.fn();

    const result = await runMasterProvisioning(io, null, provision);

    expect(result).toBe(1);
    expect(provision).not.toHaveBeenCalled();
  });

  it('requires both the exact database name and an explicit confirmation', async () => {
    const cases = [
      { answers: ['other-db', 'MASTER'], database: 'rh_sti_id_test' },
      { answers: ['rh_sti_id_test', 'master'], database: 'rh_sti_id_test' },
    ];

    for (const testCase of cases) {
      const { io } = prompt([...testCase.answers]);
      const provision = vi.fn();

      expect(await runMasterProvisioning(io, testCase.database, provision)).toBe(1);
      expect(provision).not.toHaveBeenCalled();
    }
  });

  it('calls the guarded provisioner only after both confirmations', async () => {
    const { io, output } = prompt(['rh_sti_id_test', 'MASTER']);
    const provision = vi.fn<() => Promise<MasterAdminProvisioningOutcome>>().mockResolvedValue({
      kind: 'provisioned',
    });

    expect(await runMasterProvisioning(io, 'rh_sti_id_test', provision)).toBe(0);
    expect(provision).toHaveBeenCalledOnce();
    expect(output.join('\n')).not.toContain('password');
  });
});

describe('fixed-target provisioning safeguards', () => {
  const source = readFileSync(
    new URL('../src/modules/users/master-admin-provisioning.ts', import.meta.url),
    'utf8',
  );

  it('targets only the designated existing, active, undeleted Admin', () => {
    expect(source).toContain("const designatedMasterEmail = 'emmanlelis1@gmail.com'");
    expect(source).toContain('where({ email: designatedMasterEmail })');
    expect(source).toContain(".whereNull('deleted_at')");
    expect(source).toContain('.forUpdate()');
    expect(source).toContain("target.role !== 'admin' || !target.is_active");
  });

  it('serializes provisioning and writes only the separate privilege flag', () => {
    expect(source).toContain('pg_advisory_xact_lock');
    expect(source).toContain('.where({ is_master_admin: true })');
    expect(source).toContain('.update({ is_master_admin: true })');
    expect(source).not.toContain('password_hash');
    expect(source).not.toContain("update({ role: 'admin' })");
  });
});
