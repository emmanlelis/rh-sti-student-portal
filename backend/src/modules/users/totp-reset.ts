import type { Knex } from 'knex';

/**
 * Clearing an administrator's authenticator binding from the server.
 *
 * The owner's ruling on a lost device: the escape hatch is a command on the machine that runs the API,
 * not a route in the application. That keeps the property the feature is bought for - the second factor
 * cannot be turned off by whoever holds the first. Somebody who has both the password and this terminal
 * has the server itself, which is a different and much larger problem than a phone left in a taxi.
 *
 * The shape is the same as `initial-admin.ts` on purpose: a `Knex` and a plain value in, a discriminated
 * union out, and the sentences the operator reads produced by a pure function the suite can call without
 * a terminal or a database. Every refusal states whether the row changed, because the question an
 * operator has at 6 p.m. with an office locked out is not "what is the error code" but "did I just alter
 * the authentication state of the school's database".
 *
 * Nothing here prints the key. The binding is reported as bound or not, with its date - never its value,
 * which would put a live second factor into the terminal's scrollback and into whatever log a support
 * ticket is pasted from.
 */

export type AdministratorBinding = {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly bound: boolean;
  readonly boundAt: Date | string | null;
};

/**
 * Every administrator the command could be pointed at, bound or not.
 *
 * Printed before anything is asked, because an operator who is locked out usually knows they are locked
 * out and not which of the office's addresses was the one with the device - and because a list is the
 * only honest way to show that the account they mean exists but was never bound, which is a different
 * fix (their password, not this command).
 *
 * Soft-deleted accounts are excluded: their login is already closed, and clearing a binding nobody can
 * use would leave the operator believing they had fixed the wrong row.
 */
export async function listAdministratorBindings(db: Knex): Promise<AdministratorBinding[]> {
  const rows = await db('users')
    .where({ role: 'admin' })
    .whereNull('deleted_at')
    .orderBy('email', 'asc')
    .select<
      { id: string; email: string; full_name: string; totp_enabled_at: Date | string | null }[]
    >('id', 'email', 'full_name', 'totp_enabled_at');

  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    bound: row.totp_enabled_at !== null,
    boundAt: row.totp_enabled_at,
  }));
}

/** The address as the login path would read it: trimmed, and lower-case like `users_email_normalized`. */
export function normalizeAdminEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export type TotpResetOutcome =
  | { readonly kind: 'cleared'; readonly email: string; readonly revokedSessions: number }
  | { readonly kind: 'not_bound'; readonly email: string }
  | { readonly kind: 'unknown_email' }
  | { readonly kind: 'not_an_administrator' };

/**
 * Remove one administrator's binding and close the sessions opened under the stronger rule.
 *
 * The two writes are one transaction. A binding cleared while sessions stay alive would leave the
 * office holding logins that were opened with a second factor nobody can now reproduce, which is the
 * opposite of why the device was removed. The revocation is the same rule `POST /auth/totp/disable`
 * applies from inside the session, reached here on the table the auth repository owns.
 *
 * The read is by email and re-checked for the admin role inside the transaction, so this cannot be
 * aimed at a student account even by an operator who types a student's address: students have no
 * binding, and a command that quietly "cleared" one would be a command that lies about what it wrote.
 */
export async function clearAdministratorTotp(
  db: Knex,
  rawEmail: string,
): Promise<TotpResetOutcome> {
  const email = normalizeAdminEmail(rawEmail);

  return db.transaction(async (trx) => {
    const row = await trx('users')
      .where({ email })
      .whereNull('deleted_at')
      .first<{ id: string; role: string; totp_enabled_at: Date | string | null }>(
        'id',
        'role',
        'totp_enabled_at',
      );

    if (!row) return { kind: 'unknown_email' };
    if (row.role !== 'admin') return { kind: 'not_an_administrator' };
    if (row.totp_enabled_at === null) return { kind: 'not_bound', email };

    await trx('users').where({ id: row.id }).update({ totp_secret: null, totp_enabled_at: null });

    const revoked = await trx('refresh_tokens')
      .where({ user_id: row.id })
      .whereNull('revoked_at')
      .update({ revoked_at: trx.fn.now() });

    return { kind: 'cleared', email, revokedSessions: revoked };
  });
}

export type TotpResetReport = {
  readonly lines: readonly string[];
  readonly exitCode: number;
};

/**
 * What the operator is told, as data.
 *
 * Only `cleared` exits 0. The refusals each name the fact they did not touch, and the success states
 * both halves of what changed - the binding is gone and the sessions are closed - so nobody has to
 * guess whether a password-only sign-in afterwards is the command working or the command lying.
 */
export function describeTotpResetOutcome(outcome: TotpResetOutcome): TotpResetReport {
  switch (outcome.kind) {
    case 'cleared':
      return {
        exitCode: 0,
        lines: [
          `The authenticator binding for ${outcome.email} was removed.`,
          `That account now signs in with its password alone, until a device is bound again.`,
          outcome.revokedSessions === 1
            ? '1 open session was revoked; the next sign-in needs the password.'
            : `${outcome.revokedSessions} open sessions were revoked; the next sign-in needs the password.`,
          'Nothing else about the account changed: the password, the role and the status are as they were.',
        ],
      };

    case 'not_bound':
      return {
        exitCode: 1,
        lines: [
          `${outcome.email} has no authenticator device bound, so there was nothing to remove.`,
          'Nothing was written. The account can already sign in with its password alone.',
          'If this administrator is being locked out anyway, the password is the thing to check.',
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
          'That address belongs to a student account, which never holds an authenticator binding.',
          'Nothing was written. The account, its applications and its card are untouched.',
          'A student who is locked out is helped through Account Management, not from this terminal.',
        ],
      };
  }
}

/** The list printed before prompting, in the same "as data" style as the outcome report. */
export function describeAdministratorBindings(bindings: readonly AdministratorBinding[]): string[] {
  if (bindings.length === 0) return ['This database has no administrator account.'];

  const lines = [`${bindings.length} administrator account${bindings.length === 1 ? '' : 's'}:`];
  for (const binding of bindings) {
    lines.push(
      `  ${binding.email} · ${binding.fullName} · ${
        binding.bound ? `device bound ${when(binding.boundAt)}` : 'no device'
      }`,
    );
  }
  return lines;
}

/** A date the operator can read, or the honest sentence when the stored value is not one. */
function when(value: Date | string | null): string {
  const date = value instanceof Date ? value : value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime())
    ? date.toISOString().slice(0, 10)
    : '(date unreadable)';
}
