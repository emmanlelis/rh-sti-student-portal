import type { Knex } from 'knex';

import { PROVISIONING_ADVISORY_LOCK_KEY } from './initial-admin.js';

const designatedMasterEmail = 'emmanlelis1@gmail.com';

export type MasterAdminProvisioningOutcome =
  | { readonly kind: 'provisioned' }
  | { readonly kind: 'already_provisioned' }
  | { readonly kind: 'target_not_found' }
  | { readonly kind: 'target_not_eligible' };

/**
 * Assign the single Master privilege to the designated, existing active Admin account.
 *
 * This module is used only by the guarded provisioning command. Runtime authorization reads the
 * persisted flag by user ID and never relies on this address.
 */
export async function provisionMasterAdministrator(
  db: Knex,
): Promise<MasterAdminProvisioningOutcome> {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(?)', [PROVISIONING_ADVISORY_LOCK_KEY]);

    const existingMaster = await trx('users').where({ is_master_admin: true }).first('id');
    if (existingMaster) return { kind: 'already_provisioned' };

    const target = await trx('users')
      .where({ email: designatedMasterEmail })
      .whereNull('deleted_at')
      .forUpdate()
      .first<{ id: string; role: string; is_active: boolean }>('id', 'role', 'is_active');

    if (!target) return { kind: 'target_not_found' };
    if (target.role !== 'admin' || !target.is_active) {
      return { kind: 'target_not_eligible' };
    }

    const updated = await trx('users')
      .where({
        id: target.id,
        role: 'admin',
        is_active: true,
        is_master_admin: false,
      })
      .whereNull('deleted_at')
      .update({ is_master_admin: true });

    return Number(updated) === 1 ? { kind: 'provisioned' } : { kind: 'target_not_eligible' };
  });
}
