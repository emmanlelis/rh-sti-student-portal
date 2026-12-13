import type { Knex } from 'knex';
import { z } from 'zod';
import { emailSchema, passwordSchema, type AdministratorStatus } from '@rh-sti/shared';

import { hashPassword } from '../auth/password.js';
import { countAdministratorAccounts, PROVISIONING_ADVISORY_LOCK_KEY } from './initial-admin.js';
import { createUsersRepository, isUniqueViolation, type UserRow } from './repository.js';

/**
 * Every change to an administrator's *account* runs through this file.
 *
 * The initial administrator is created by a command on the server, and from the first one onwards the
 * office manages the rest from a screen. Two doors, one set of rules: an account added, shut off, put
 * back or recovered must behave the same whichever half pulled the lever, because the guarantee the
 * guards buy - this deployment always has someone who can sign in - is a property of the database and
 * not of the caller. So the CLI and the HTTP service both call here, and neither writes to `users`
 * for an administrator anywhere else.
 *
 * The shape follows `initial-admin.ts` on purpose: a `Knex` and plain values in, a discriminated union
 * out, and the operator's sentences produced by pure functions. The refusals are outcomes rather than
 * thrown errors for the same reason - the command has to distinguish "that address belongs to somebody"
 * from "you are the last one and I will not shut you off", and an exception message is a bad place to
 * read either.
 *
 * No function here returns a password hash, and none returns the authenticator key: `users` carries
 * both, and the row type this module hands back is the list of columns that are safe to put in a
 * response body or print in a terminal.
 */

/**
 * What a caller may be told about an administrator account.
 *
 * Deliberately narrower than `UserRow`, which is what this table is read into everywhere else and which
 * carries `passwordHash`. A read surface that receives the hash has to remember not to serialise it;
 * this one cannot.
 */
export type AdministratorAccount = {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly isActive: boolean;
  readonly isMasterAdmin: boolean;
  readonly totpEnabled: boolean;
  readonly lastLoginAt: Date | null;
  readonly createdAt: Date;
};

type AccountDbRow = {
  id: string;
  email: string;
  full_name: string;
  is_active: boolean;
  is_master_admin: boolean;
  totp_enabled_at: Date | string | null;
  last_login_at: Date | null;
  created_at: Date;
};

const ACCOUNT_COLUMNS = [
  'id',
  'email',
  'full_name',
  'is_active',
  'is_master_admin',
  'totp_enabled_at',
  'last_login_at',
  'created_at',
] as const;

function toAccount(row: AccountDbRow): AdministratorAccount {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    isActive: row.is_active,
    isMasterAdmin: row.is_master_admin,
    totpEnabled: row.totp_enabled_at !== null,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
  };
}

/**
 * The office's accounts, oldest first.
 *
 * Soft-deleted rows are excluded - the deletion is the reason they appear nowhere else, and a list the
 * office cannot act on is noise. The one place the dead rows still count is `countAdministratorAccounts`
 * in the provisioning guard, which asks a historical question rather than a present one.
 */
export async function listAdministratorAccounts(db: Knex): Promise<AdministratorAccount[]> {
  const rows = await db('users')
    .where({ role: 'admin' })
    .whereNull('deleted_at')
    .orderBy('created_at', 'asc')
    .select<AccountDbRow[]>(...ACCOUNT_COLUMNS);

  return rows.map(toAccount);
}

/**
 * How many accounts could sign in and manage the others right now.
 *
 * The number the shutdown guard compares against. It is `role='admin'` *and* `is_active` *and* not
 * deleted, because a student who could be reactivated would not help anybody, and neither would a
 * disabled administrator counted as though they were available.
 */
export async function countActiveAdministratorAccounts(
  db: Knex | Knex.Transaction,
): Promise<number> {
  const result = await db('users')
    .where({ role: 'admin', is_active: true })
    .whereNull('deleted_at')
    .count('id as count')
    .first<{ count: string | number }>();

  return Number(result?.count ?? 0);
}

/** Same three fields the initial provisioning command accepts, and no role or status field. */
export type NewAdministratorRequest = {
  readonly email: string;
  readonly password: string;
  readonly fullName: string;
};

export type AddAdministratorOutcome =
  | { readonly kind: 'added'; readonly account: AdministratorAccount }
  | { readonly kind: 'no_administrator_yet' }
  | { readonly kind: 'email_taken' };

/**
 * Add another administrator to a database that already has one.
 *
 * The `no_administrator_yet` refusal is the reason this is not simply the provisioning command run
 * twice. `db:provision-admin` closes itself the moment a single administrator exists, so that a stolen
 * server cannot be handed a fresh set of credentials; this command refuses to work until that door has
 * done its job, so the first account always arrives from a terminal and the rest arrive from an account
 * that is already accountable. A deployment cannot skip the first half by using the second.
 *
 * The password is hashed before the transaction opens for the same reason as the initial provisioning -
 * argon2id is slow by design, and the advisory lock that serialises the counting below should not be
 * held while the CPU works.
 */
export async function addAdministratorAccount(
  db: Knex,
  request: NewAdministratorRequest,
): Promise<AddAdministratorOutcome> {
  const passwordHash = await hashPassword(request.password);

  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(?)', [PROVISIONING_ADVISORY_LOCK_KEY]);

    if ((await countAdministratorAccounts(trx)) === 0) return { kind: 'no_administrator_yet' };

    const users = createUsersRepository(trx);
    if (await users.findByEmail(request.email)) return { kind: 'email_taken' };

    try {
      const user = await users.insert({
        email: request.email,
        passwordHash,
        role: 'admin',
        fullName: request.fullName,
      });
      return { kind: 'added', account: accountOf(user) };
    } catch (error) {
      if (isUniqueViolation(error, 'users_email_unique')) return { kind: 'email_taken' };
      throw error;
    }
  });
}

/**
 * The account shape read out of the row the insert returned.
 *
 * `UserRow` carries `passwordHash` and `totpEnabled` rather than `totp_enabled_at`, so the projection is
 * written here rather than by pretending the two shapes are the same.
 */
function accountOf(user: UserRow): AdministratorAccount {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    isActive: user.isActive,
    isMasterAdmin: user.isMasterAdmin,
    totpEnabled: user.totpEnabled,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

export type SetAccessInput = {
  readonly administratorId: string;
  readonly status: AdministratorStatus;
  /** The signed-in administrator asking, so the call cannot shut its own account off. */
  readonly actorId: string;
};

export type SetAccessOutcome =
  | {
      readonly kind: 'changed';
      readonly account: AdministratorAccount;
      /** Always 0 when enabling: an account with no sessions has nothing to revoke. */
      readonly revokedSessions: number;
    }
  | { readonly kind: 'unchanged'; readonly account: AdministratorAccount }
  | { readonly kind: 'self_action' }
  | { readonly kind: 'last_active_administrator' }
  | { readonly kind: 'master_protected' }
  | { readonly kind: 'unknown_account' }
  | { readonly kind: 'not_an_administrator' };

/**
 * Shut an administrator's account off, or put it back.
 *
 * Two refusals make this more than an `UPDATE`, and both are about `disabled`: an account may not be
 * shut off by whoever is signed in as it, and the last account that can sign in may not be shut off at
 * all. Either one, allowed, leaves the school with an application it cannot administer - and, since the
 * API that would open it again is behind an administrator's token, one it cannot reopen either. The
 * recovery command on the server resets a password; nothing resets a status that was turned off by
 * mistake, so the status is what has to be protected here.
 *
 * Disabling also revokes the account's refresh sessions in the same transaction, which is the rule a
 * password change and a TOTP unbind already follow: an account that is no longer permitted should not
 * keep minting access tokens from a cookie issued while it was. The access token itself is caught
 * separately, on every request, by the middleware in `administrator-live.ts`.
 *
 * Both guards are evaluated inside the transaction after the advisory lock, so two operators cannot
 * each watch the other pass the count and leave the deployment with nobody. The lock is the same key
 * provisioning takes, which makes "add" and "shut off" one serialised sequence rather than two reads of
 * a number each of them is about to change.
 */
export async function setAdministratorAccess(
  db: Knex,
  input: SetAccessInput,
): Promise<SetAccessOutcome> {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(?)', [PROVISIONING_ADVISORY_LOCK_KEY]);

    const row = await trx('users')
      .where({ id: input.administratorId })
      .first<AccountDbRow & { role: string; deleted_at: Date | null }>(
        ...ACCOUNT_COLUMNS,
        'role',
        'deleted_at',
      );

    // Soft-deleted and never-existing answer alike: the row is closed either way, and which one it was
    // is a fact about a deleted account that no caller needs.
    if (!row || row.deleted_at !== null) return { kind: 'unknown_account' };
    if (row.role !== 'admin') return { kind: 'not_an_administrator' };
    if (row.is_master_admin) return { kind: 'master_protected' };

    const account = toAccount(row);
    const wantsActive = input.status === 'active';
    if (account.isActive === wantsActive) return { kind: 'unchanged', account };

    if (!wantsActive) {
      if (account.id === input.actorId) return { kind: 'self_action' };
      if ((await countActiveAdministratorAccounts(trx)) <= 1) {
        return { kind: 'last_active_administrator' };
      }
    }

    await trx('users').where({ id: account.id }).update({ is_active: wantsActive });

    let revokedSessions = 0;
    if (!wantsActive) {
      revokedSessions = await trx('refresh_tokens')
        .where({ user_id: account.id })
        .whereNull('revoked_at')
        .update({ revoked_at: trx.fn.now() });
    }

    return { kind: 'changed', account: { ...account, isActive: wantsActive }, revokedSessions };
  });
}

export type RecoveryInput = {
  readonly email: string;
  readonly password: string;
};

/**
 * The two rules a recovery prompt is checked against, plus the confirmation.
 *
 * The same pair the sign-up and the initial provisioning enforce, and no stricter: a recovery command
 * that demanded more of the operator than the account was created with would be refused for reasons the
 * office cannot satisfy at the terminal. A name is not asked for, because the name on the row is the
 * school's record of who that administrator is and is not part of a lost credential.
 */
export const recoveryRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((values) => values.password === values.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
  });

export type RecoveryFieldError = {
  readonly path: 'email' | 'password' | 'confirmPassword';
  readonly message: string;
};

export type ParsedRecoveryRequest =
  | { readonly ok: true; readonly request: RecoveryInput }
  | { readonly ok: false; readonly errors: RecoveryFieldError[] };

/**
 * Validation the CLI calls, and a test can call without a terminal.
 *
 * Zod's issue messages only, never the offending value - the field that usually fails here is the
 * password, and an error object that quotes it is a secret that has entered the operator's scrollback.
 */
export function parseRecoveryRequest(raw: {
  email: string;
  password: string;
  confirmPassword: string;
}): ParsedRecoveryRequest {
  const parsed = recoveryRequestSchema.safeParse(raw);
  if (parsed.success) {
    return { ok: true, request: { email: parsed.data.email, password: parsed.data.password } };
  }

  return {
    ok: false,
    errors: parsed.error.issues.map((issue) => ({
      path: (issue.path[0] ?? 'email') as RecoveryFieldError['path'],
      message: issue.message,
    })),
  };
}

export type RecoveryOutcome =
  | {
      readonly kind: 'recovered';
      readonly account: AdministratorAccount;
      readonly revokedSessions: number;
    }
  | { readonly kind: 'unknown_email' }
  | { readonly kind: 'not_an_administrator' }
  | { readonly kind: 'account_disabled'; readonly account: AdministratorAccount };

/**
 * Give an administrator a new password without the old one - from the server, not from a route.
 *
 * This is the escape hatch for the office that has lost its credential, and it is a command rather than
 * an endpoint for the reason every other one here is: a route that sets a password from nothing is a
 * route, and a route is reachable by whoever holds a token. Reaching this needs a shell on the machine
 * that runs the API, which is a strictly larger claim on the operator than knowing an email address.
 *
 * Three things are deliberately absent. It does not read the old password, so it works when the old
 * password is the thing that is lost. It does not reactivate: a shut-off account answers
 * `account_disabled` and writes nothing, because a password that cannot open the door would be a
 * recovery that lied about recovering something. And it does not touch the authenticator binding -
 * clearing a second factor is `db:clear-totp`, whose own report says what it cost; this command only
 * notes that the device is still bound, so an operator who lost the phone and the password together
 * knows to run both.
 *
 * Every session the account has is revoked, which is what makes the reset mean "whoever held the old
 * credential is out now" rather than "a new sign-in would use the new one". The write needs no advisory
 * lock because no count is consulted, and a concurrent status change from the API loses nothing: both
 * write different columns.
 */
export async function recoverAdministratorPassword(
  db: Knex,
  input: RecoveryInput,
): Promise<RecoveryOutcome> {
  const email = input.email.trim().toLowerCase();
  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (trx) => {
    const row = await trx('users')
      .where({ email })
      .whereNull('deleted_at')
      .first<AccountDbRow & { role: string }>(...ACCOUNT_COLUMNS, 'role');

    if (!row) return { kind: 'unknown_email' };
    if (row.role !== 'admin') return { kind: 'not_an_administrator' };

    const account = toAccount(row);
    if (!account.isActive) return { kind: 'account_disabled', account };

    await trx('users').where({ id: account.id }).update({ password_hash: passwordHash });

    const revokedSessions = await trx('refresh_tokens')
      .where({ user_id: account.id })
      .whereNull('revoked_at')
      .update({ revoked_at: trx.fn.now() });

    return { kind: 'recovered', account, revokedSessions };
  });
}

export type AccountReport = {
  readonly lines: readonly string[];
  readonly exitCode: number;
};

/**
 * The accounts the operator can be pointed at, as text.
 *
 * Printed before anything is asked, so the address is copied from the screen rather than typed from
 * memory, and so a database with no administrator is visible before somebody spends an hour on a
 * recovery command that has no target. The status and device columns are included because the two
 * refusals below depend on them.
 */
export function describeAdministratorAccounts(accounts: readonly AdministratorAccount[]): string[] {
  if (accounts.length === 0) return ['No administrator account is listed on this database.'];

  const lines = [`${accounts.length} administrator account${accounts.length === 1 ? '' : 's'}:`];
  for (const account of accounts) {
    lines.push(
      `  ${account.email} · ${account.fullName} · ${account.isActive ? 'active' : 'DISABLED'} · ${
        account.totpEnabled ? 'device bound' : 'no device'
      }`,
    );
  }
  return lines;
}

/**
 * The add-admin command's answer, as data.
 *
 * Both refusals exit non-zero and both say nothing was written; the success names the account by id and
 * address, never by the password that was just typed - not its length, not a fingerprint of it.
 */
export function describeAddAdministratorOutcome(outcome: AddAdministratorOutcome): AccountReport {
  switch (outcome.kind) {
    case 'added':
      return {
        exitCode: 0,
        lines: [
          'The administrator account was created.',
          `  user id: ${outcome.account.id}`,
          `  email:   ${outcome.account.email}`,
          `  name:    ${outcome.account.fullName}`,
          'Sign in with that address and the password you just typed. Neither is repeated here.',
        ],
      };

    case 'no_administrator_yet':
      return {
        exitCode: 1,
        lines: [
          'This database has no administrator account, so there is nothing to add one to.',
          'Nothing was written.',
          'Create the first one from a terminal with npm run db:provision-admin; this command only adds accounts after that.',
        ],
      };

    case 'email_taken':
      return {
        exitCode: 1,
        lines: [
          'That email address already belongs to another account on this database.',
          'Nothing was written. The existing account was not promoted, reset or reactivated.',
          'The list above shows the addresses in use.',
        ],
      };
  }
}

/**
 * The recovery command's answer, as data.
 *
 * `recovered` is the only zero exit. It states both halves of what changed - the credential and the
 * sessions - and, when the account holds a device, points at the command that would be needed if the
 * device rather than the password is what went missing.
 */
export function describeRecoveryOutcome(outcome: RecoveryOutcome): AccountReport {
  switch (outcome.kind) {
    case 'recovered':
      return {
        exitCode: 0,
        lines: [
          `The password for ${outcome.account.email} was replaced.`,
          outcome.revokedSessions === 1
            ? '1 open session was revoked.'
            : `${outcome.revokedSessions} open sessions were revoked.`,
          'Everyone signed in as that administrator is now signed out, and the next sign-in needs the new password.',
          ...(outcome.account.totpEnabled
            ? [
                'That account still has an authenticator device bound. If the device rather than the password is what was lost, run npm run db:clear-totp.',
              ]
            : []),
          'Nothing else about the account changed: the name, the role and the status are as they were.',
        ],
      };

    case 'unknown_email':
      return {
        exitCode: 1,
        lines: [
          'No account on this database signs in with that address.',
          'Nothing was written.',
          'The list above shows every administrator account; copy the address from it rather than from memory.',
        ],
      };

    case 'not_an_administrator':
      return {
        exitCode: 1,
        lines: [
          'That address belongs to a student account, which is not an administrator.',
          'Nothing was written. The student, their applications and their card are untouched.',
          'A student who is locked out is helped through Account Management, not from this terminal.',
        ],
      };

    case 'account_disabled':
      return {
        exitCode: 1,
        lines: [
          `${outcome.account.email} is deactivated, so a new password would not open anything.`,
          'Nothing was written.',
          'Another active administrator has to switch the account back on from Admin Accounts; this command does not change an account status.',
        ],
      };
  }
}

/**
 * The port the HTTP service is given.
 *
 * The service takes this rather than a `Knex` because every other module's service does, and because it
 * keeps the four operations the interface has - list, add, set, recover - visible as a set. The
 * functions above stay exported for the commands, which already hold a database handle.
 */
export type AdministratorAccountStore = {
  list(): Promise<AdministratorAccount[]>;
  isMasterAdministrator(userId: string): Promise<boolean>;
  add(request: NewAdministratorRequest): Promise<AddAdministratorOutcome>;
  setAccess(input: SetAccessInput): Promise<SetAccessOutcome>;
  recover(input: RecoveryInput): Promise<RecoveryOutcome>;
};

export function createAdministratorAccountStore(db: Knex): AdministratorAccountStore {
  return {
    list: () => listAdministratorAccounts(db),
    async isMasterAdministrator(userId) {
      const row = await db('users')
        .where({ id: userId, role: 'admin', is_master_admin: true, is_active: true })
        .whereNull('deleted_at')
        .first('id');
      return row !== undefined;
    },
    add: (request) => addAdministratorAccount(db, request),
    setAccess: (input) => setAdministratorAccess(db, input),
    recover: (input) => recoverAdministratorPassword(db, input),
  };
}
