import type { Knex } from 'knex';
import type { UserRole } from '@rh-sti/shared';

/**
 * Data access for login identities.
 *
 * `password_hash` is selected with every row on purpose: the login path needs it and
 * a repository that can hand back a hash is a repository that forces its callers to
 * treat it as sensitive. Nothing outside this module serialises a `UserRow` into a
 * response body — see `toPublicUser` in the auth service.
 */

export type UserRow = {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly role: UserRole;
  readonly fullName: string;
  readonly isActive: boolean;
  readonly lastLoginAt: Date | null;
  readonly createdAt: Date;
  /**
   * Whether a second factor guards this login - the fact the sign-in form and every read surface need.
   *
   * The secret itself is deliberately absent. `findByEmail`/`findById` select the whole row, so this is
   * derived from the confirmation timestamp rather than carried: one boolean is what answers "must we ask
   * for a code", and a repository whose user row holds a key is a repository whose every caller has to
   * remember not to serialise it.
   */
  readonly totpEnabled: boolean;
};

export type NewUserInput = {
  readonly email: string;
  readonly passwordHash: string;
  readonly role: UserRole;
  readonly fullName: string;
};

type UserDbRow = {
  id: string;
  email: string;
  password_hash: string;
  role: string;
  full_name: string;
  is_active: boolean;
  last_login_at: Date | null;
  created_at: Date;
  totp_enabled_at?: Date | string | null;
};

function toUser(row: UserDbRow): UserRow {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role as UserRole,
    fullName: row.full_name,
    isActive: row.is_active,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
    totpEnabled: row.totp_enabled_at !== null && row.totp_enabled_at !== undefined,
  };
}

const live = (db: Knex) => db('users').whereNull('deleted_at');

export interface UsersRepository {
  findById(userId: string): Promise<UserRow | null>;
  findByEmail(email: string): Promise<UserRow | null>;
  insert(input: NewUserInput): Promise<UserRow>;
  setPasswordHash(userId: string, passwordHash: string): Promise<void>;
  recordSuccessfulLogin(userId: string): Promise<void>;
  countByRole(role: UserRole): Promise<number>;
  /** The authenticator key, or null. The only read in the codebase allowed to name this column. */
  findTotpSecret(userId: string): Promise<string | null>;
  /** Binds and confirms in one statement, which is what `users_totp_binding_coherent` requires. */
  bindTotp(userId: string, secret: string): Promise<void>;
  clearTotp(userId: string): Promise<void>;
}

export function createUsersRepository(db: Knex): UsersRepository {
  return {
    async findById(userId) {
      const row = await live(db).where({ id: userId }).first<UserDbRow>();
      return row ? toUser(row) : null;
    },

    async findByEmail(email) {
      // The column is CHECK-constrained to already be lowercase, so an exact match on
      // the normalised value is enough — no function call that would skip the index.
      const row = await live(db).where({ email: email.toLowerCase() }).first<UserDbRow>();
      return row ? toUser(row) : null;
    },

    async insert(input) {
      const row = await db('users')
        .insert({
          email: input.email.toLowerCase(),
          password_hash: input.passwordHash,
          role: input.role,
          full_name: input.fullName,
        })
        .returning('*')
        .then((result) => (Array.isArray(result) ? result[0] : result) as UserDbRow);

      return toUser(row);
    },

    async setPasswordHash(userId, passwordHash) {
      await db('users').update({ password_hash: passwordHash }).where({ id: userId });
    },

    async recordSuccessfulLogin(userId) {
      await db('users').update({ last_login_at: db.fn.now() }).where({ id: userId });
    },

    async countByRole(role) {
      const result = await live(db)
        .where({ role })
        .count('id as count')
        .first<{ count: string | number }>();
      return Number(result?.count ?? 0);
    },

    /**
     * The key, read one column at a time.
     *
     * `live(db)` is reused rather than a bare `db('users')` so that a soft-deleted login cannot be
     * offered a second factor it will never be asked for; the delete is the account's, not the secret's.
     */
    async findTotpSecret(userId) {
      const row = await live(db)
        .where({ id: userId })
        .first<{ totp_secret: string | null }>('totp_secret');
      return row?.totp_secret ?? null;
    },

    async bindTotp(userId, secret) {
      await db('users')
        .update({ totp_secret: secret, totp_enabled_at: db.fn.now() })
        .where({ id: userId });
    },

    async clearTotp(userId) {
      await db('users').update({ totp_secret: null, totp_enabled_at: null }).where({ id: userId });
    },
  };
}

/**
 * PostgreSQL surfaces every unique violation as 23505 and does not say which
 * constraint fired, so callers disambiguate by scraping the constraint name out of
 * the driver error before mapping it to an HTTP code.
 */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: string }).code;
  if (code !== '23505') return false;
  if (!constraint) return true;
  return (
    error.message.includes(constraint) ||
    String((error as { constraint?: unknown }).constraint) === constraint
  );
}
