import type { Knex } from 'knex';
import { z } from 'zod';
import { PASSWORD_MIN_LENGTH, emailSchema, passwordSchema } from '@rh-sti/shared';

import { hashPassword } from '../auth/password.js';
import { createUsersRepository, isUniqueViolation, type UserRow } from './repository.js';

/**
 * Provisioning the first administrator.
 *
 * There is no route that hands out the admin role and there must not be one: the login
 * identities of this system decide who may read every student's photograph, address and
 * emergency contact, so the door that opens the first administrator stays on the server,
 * in the operator's hands, and closes behind them. This module is the whole mechanism -
 * the guard that decides whether provisioning is still open, the transaction that writes
 * the row, and the sentences the CLI prints about the result.
 *
 * Everything here takes a `Knex` and a plain object, and returns a discriminated union
 * instead of throwing for the three refusals. The alternative - an error per refusal -
 * would make the CLI's job "work out which failure the operator caused" out of an
 * exception message, and a deployment runbook written that way is a runbook where somebody
 * eventually mistakes "an administrator already exists" for "the command is broken".
 */

/**
 * The full name reaches `users.full_name`, whose only rule is `users_full_name_present`.
 * 80 is the ceiling the auth forms use for a person's name, restated here rather than
 * imported because `auth/schemas.ts` keeps its field builders private to the HTTP contract.
 *
 * Exported because the account the office adds from a screen is the same kind of account as the
 * one provisioned from a terminal: one name rule, read by both doors rather than written twice.
 */
export const administratorFullNameSchema = z
  .string()
  .trim()
  .min(1, 'The administrator needs a name.')
  .max(80, 'That name is too long.');

/**
 * The same three rules the sign-up form enforces, and no others.
 *
 * `emailSchema` lowercases, so a provisioning run typed as `Registrar@RH-STI.edu.ph` cannot
 * create a row that `users_email_normalized` would refuse or that login would fail to find.
 * `passwordSchema` is the shared length rule - not trimmed, because a space the operator
 * typed inside the password is part of it - and the confirmation is checked here rather than
 * trusted from the terminal, which is how `registerStudentSchema` treats the same pair.
 */
export const initialAdminRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    confirmPassword: z.string(),
    fullName: administratorFullNameSchema,
  })
  .refine((values) => values.password === values.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
  });

/**
 * What the mechanism accepts. Deliberately narrower than `NewUserInput`: there is no role
 * field, so no caller - present or future - can aim this command at a different role, and no
 * `isActive` field, so a provisioned administrator is active by the column's own default
 * rather than by a value chosen here.
 */
export type InitialAdminRequest = {
  readonly email: string;
  readonly password: string;
  readonly fullName: string;
};

export type InitialAdminFieldError = {
  readonly path: 'email' | 'password' | 'confirmPassword' | 'fullName';
  readonly message: string;
};

export type ParsedInitialAdminRequest =
  | { readonly ok: true; readonly request: InitialAdminRequest }
  | { readonly ok: false; readonly errors: InitialAdminFieldError[] };

/**
 * Validation as a function the CLI calls, and a test can call without a terminal.
 *
 * Only zod's own issue messages are returned, never the offending value: the field that
 * usually fails is the password, and an error object that quotes it is a secret that has
 * just entered the operator's scrollback, the log file and possibly the project's chat.
 */
export function parseInitialAdminRequest(raw: {
  email: string;
  password: string;
  confirmPassword: string;
  fullName: string;
}): ParsedInitialAdminRequest {
  const parsed = initialAdminRequestSchema.safeParse(raw);
  if (parsed.success) {
    const { email, password, fullName } = parsed.data;
    return { ok: true, request: { email, password, fullName } };
  }

  return {
    ok: false,
    errors: parsed.error.issues.map((issue) => ({
      path: (issue.path[0] ?? 'email') as InitialAdminFieldError['path'],
      message: issue.message,
    })),
  };
}

/** The field copy a deployment runbook quotes, in one place so it cannot drift from the rule. */
export const PASSWORD_RULE_HINT = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;

/**
 * The number of administrator accounts on this database - including a soft-deleted one.
 *
 * `users`' own repository methods filter `deleted_at`, which is right for every read surface
 * and wrong here. The question provisioning asks is historical - "has this deployment ever
 * had its first administrator?" - and an administrator who left the school and was removed
 * does not make the deployment un-provisioned again. Reopening the door on that reading
 * would let whoever deletes the last administrator re-provision one with a password they
 * chose, which is the attack on a stolen-but-locked server.
 */
export async function countAdministratorAccounts(db: Knex | Knex.Transaction): Promise<number> {
  const result = await db('users')
    .where({ role: 'admin' })
    .count('id as count')
    .first<{ count: string | number }>();
  return Number(result?.count ?? 0);
}

export async function isInitialAdminProvisioned(db: Knex | Knex.Transaction): Promise<boolean> {
  return (await countAdministratorAccounts(db)) > 0;
}

/**
 * A private lock key, chosen once, that no other query in this repository takes.
 *
 * PostgreSQL advisory locks are named by an integer the application invents; 704201109 is
 * this project's. The `SELECT`-then-`INSERT` below is not atomic on its own, so without a
 * lock two operators on two terminals - or a script run twice by accident - can both read
 * zero administrators and both write one, which is exactly the duplicate the command exists
 * to prevent. The lock is transaction-scoped, so it is released by the commit or the
 * rollback without this module having to track it.
 *
 * Exported because the integration suite parks a transaction on this same key to prove the
 * serialisation is real rather than probable. Nothing outside a test should take it.
 */
export const PROVISIONING_ADVISORY_LOCK_KEY = 704_201_109;

export type InitialAdminOutcome =
  | { readonly kind: 'provisioned'; readonly user: UserRow }
  | { readonly kind: 'already_provisioned'; readonly administratorCount: number }
  | { readonly kind: 'email_taken' };

/**
 * Creates the first administrator, or refuses.
 *
 * The password is hashed before the transaction opens because argon2id is the slow part by
 * design (64 MiB, three passes) and no advisory lock should be held while the CPU works.
 * Inside the transaction: take the lock, re-read the count - after the lock, so a racing
 * run has either finished or will wait - and only then insert. The insert's unique violation
 * is mapped rather than trusted away, because `users_email_unique` covers soft-deleted rows
 * too and the readable `findByEmail` cannot see them.
 *
 * A refusal writes nothing. There is no `UPDATE` anywhere in this function: an existing
 * account is never promoted, reset, reactivated or renamed as a side effect of provisioning.
 */
export async function provisionInitialAdministrator(
  db: Knex,
  request: InitialAdminRequest,
): Promise<InitialAdminOutcome> {
  const passwordHash = await hashPassword(request.password);

  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(?)', [PROVISIONING_ADVISORY_LOCK_KEY]);

    const administrators = await countAdministratorAccounts(trx);
    if (administrators > 0)
      return { kind: 'already_provisioned', administratorCount: administrators };

    const users = createUsersRepository(trx);

    // The friendly path for a live email; the catch below is for the one this read cannot see.
    if (await users.findByEmail(request.email)) return { kind: 'email_taken' };

    try {
      const user = await users.insert({
        email: request.email,
        passwordHash,
        role: 'admin',
        fullName: request.fullName,
      });
      return { kind: 'provisioned', user };
    } catch (error) {
      // PostgreSQL aborts the transaction on any error, so this return commits a transaction
      // that PostgreSQL ends as a rollback: no row, and no error for the operator to read as
      // "the command crashed" when the real answer is "that address belongs to somebody".
      if (isUniqueViolation(error, 'users_email_unique')) return { kind: 'email_taken' };
      throw error;
    }
  });
}

export type InitialAdminReport = {
  readonly lines: readonly string[];
  readonly exitCode: number;
};

/**
 * What the operator is told, as data rather than as console calls.
 *
 * A provisioned account is confirmed by its id and email - enough to prove the write landed
 * and enough to sign in with - and never by anything about the password, not even its length
 * or a fingerprint of it. Both refusals say plainly that nothing was written, because the
 * failure an operator must not be left guessing about is whether they just changed the
 * authentication state of a live database.
 */
export function describeInitialAdminOutcome(outcome: InitialAdminOutcome): InitialAdminReport {
  switch (outcome.kind) {
    case 'provisioned':
      return {
        exitCode: 0,
        lines: [
          'The initial administrator was provisioned.',
          `  user id: ${outcome.user.id}`,
          `  email:   ${outcome.user.email}`,
          `  name:    ${outcome.user.fullName}`,
          'Sign in with that email address and the password you just typed. Neither is repeated here.',
        ],
      };

    case 'already_provisioned':
      return {
        exitCode: 1,
        lines: [
          `Initial provisioning is closed: this database already has ${outcome.administratorCount} administrator account${outcome.administratorCount === 1 ? '' : 's'}.`,
          'Nothing was written. No account was created, promoted, reset, reactivated or renamed.',
          'This command provisions the first administrator only. See database/SETUP.md for what to do about a second one.',
        ],
      };

    case 'email_taken':
      return {
        exitCode: 1,
        lines: [
          'That email address already belongs to another account on this database.',
          'Nothing was written. The existing account was not promoted, reset or reactivated.',
          'Provision the administrator under an address nobody has used, or delete the account that holds this one through Account Management first.',
        ],
      };
  }
}

/**
 * The sentence printed before any prompting, so an operator aiming at the wrong database
 * finds out from the name on their screen rather than from an unexpected row count later.
 */
export function describeProvisioningState(administratorCount: number): string {
  return administratorCount > 0
    ? `This database has ${administratorCount} administrator account${administratorCount === 1 ? '' : 's'}; provisioning is closed.`
    : 'This database has no administrator yet; provisioning is open.';
}

/**
 * Whether the typed confirmation matches the target database's name.
 *
 * Case-insensitive and whitespace-tolerant because it is typed by a person at the end of a
 * deployment, not by a machine; it is a deliberate-friction check ("did you mean to write to
 * the school's database or your laptop's"), not an authorisation control - the authorisation
 * control is that this program only runs on a server the operator can already log into.
 */
export function confirmsTargetDatabase(typed: string, target: string | null): boolean {
  if (!target) return false;
  return typed.trim().toLowerCase() === target.trim().toLowerCase();
}
