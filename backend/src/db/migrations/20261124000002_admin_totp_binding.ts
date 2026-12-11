import type { Knex } from 'knex';

/**
 * The administrator's second factor: two columns on the login row.
 *
 * The office ruled on 2026-11-24 that its own sign-in should be secured by an authenticator app, and
 * ruled three things about the shape at the same time: a code arrives as a **second step** rather than
 * beside the password; an account is challenged only if it has actually bound a device, so nobody is
 * locked out by a migration; and a lost phone is settled on the server by a command, not by an escape
 * hatch in the API. This file is the storage those three rulings presuppose, and nothing else.
 *
 * **`totp_secret`** is the shared secret, in the base32 text form RFC 6226 hands to an authenticator
 * app - which is also the form the `otpauth://` provisioning URI carries, so the value the office scans
 * and the value the row holds are the same string, with no encoding step in between that a bug could
 * live inside. Its CHECK does three jobs at once:
 *
 * - `^[A-Z2-7]+$` is RFC 4648's base32 alphabet, upper case, unpadded. A secret typed by hand comes
 *   back with spaces, lower case or a stray `=`; refusing it here means the normaliser in
 *   `modules/auth/totp.ts` is not the only thing standing between a paste and a login that never works.
 * - `length % 8 = 0` rejects every base32 string that cannot be decoded whole. Eight characters is
 *   five bytes, and 16 of the 40 allowed characters carry no bit of the key, so a 13-character secret
 *   is not merely untidy - it is a key whose last bytes were silently thrown away.
 * - `length >= 16` is a floor of 10 bytes. RFC 4226 wants a 160-bit key and this system generates one
 *   (32 characters, 20 bytes); the floor is not the requirement, it is the thing that catches a caller
 *   that generated a short secret by accident and would otherwise hand an attacker a 40-bit keyspace.
 *
 * The secret is stored in the open. That was the owner's ruling, and it is the honest one for a system
 * with no key-management story to tell: an encrypted column needs a master key, which needs either an
 * environment variable next to the connection string that reads the column anyway or a second factor
 * protecting the first. Sealed that way it stops an attacker who has a database dump and nothing else;
 * unsealed it stops nobody they would otherwise have stopped. The protection the design does rely on is
 * that the value has no path out of the API: `UserRow` carries a boolean, never the secret, and no
 * response body, log line or error message in this repository has ever named the column.
 *
 * **`totp_enabled_at`** is the moment the binding was confirmed - not the moment a secret was
 * generated, because generating one proves nothing about a phone. It is the column the login path
 * reads to decide whether to challenge at all, which is what makes `users_totp_binding_coherent`
 * load-bearing rather than decorative: a row with a secret and no timestamp is an account whose
 * office cannot sign in and whose screen cannot explain why, and a row with a timestamp and no
 * secret is a challenge nobody could ever answer. The CHECK is written as two implications instead of
 * the shorter `NOT NULL = NOT NULL` form so that it reads the same way the service rule does.
 *
 * **`users_totp_admin_only`** is the same ruling the routes enforce with `requireRole('admin')`,
 * written where a bug cannot reach it. The API has no path that binds a student - `POST
 * /auth/totp/enable` reads the caller's own row behind the role gate - so a `student` row carrying a
 * secret can only arrive from a migration that forgot a WHERE clause, a hand-run `UPDATE`, or a future
 * endpoint that forgot the gate. All three are worth a database refusing them, and it costs one line.
 *
 * **What is deliberately NOT here:**
 *
 * - No recovery codes. The office ruled that a lost phone is settled by `db:clear-totp` on the server,
 *   because it keeps one administrator and eight printable secrets hanging on a lanyard are a weaker
 *   factor than the phone they back up. If a second office is ever opened, this is the column group
 *   that grows.
 * - No `totp_verified_at`, no per-login counter, no last-seen code. The replay guard on a code lives in
 *   memory in the auth module, because a step is 30 seconds and a process restart is rarer than that;
 *   a durable column would be written on every sign-in to buy nothing.
 * - No index. Nothing searches by these columns; every read is by the user's own id, which is already
 *   the primary key.
 * - No data rewrite. Existing accounts - the office's and every student's - keep NULL in both columns
 *   and sign in exactly as they did before this file existed.
 *
 * `down()` drops the constraints and then the columns. It does not refuse: a binding is a credential
 * arrangement, not evidence about a card, and an office rolling this feature back is expected to lose
 * the device enrolments along with it. The password still opens every account afterwards, which is
 * the state the deployment was in the day before.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE users
      ADD COLUMN totp_secret     text,
      ADD COLUMN totp_enabled_at timestamptz;
  `);

  await knex.raw(`
    ALTER TABLE users
      ADD CONSTRAINT users_totp_secret_base32 CHECK (
        totp_secret IS NULL
        OR (
          totp_secret ~ '^[A-Z2-7]+$'
          AND length(totp_secret) >= 16
          AND length(totp_secret) % 8 = 0
        )
      ),
      ADD CONSTRAINT users_totp_binding_coherent CHECK (
        (totp_secret IS NULL OR totp_enabled_at IS NOT NULL)
        AND (totp_enabled_at IS NULL OR totp_secret IS NOT NULL)
      ),
      ADD CONSTRAINT users_totp_admin_only CHECK (
        totp_secret IS NULL OR role IS NOT DISTINCT FROM 'admin'
      );
  `);

  await knex.raw(`
    COMMENT ON COLUMN users.totp_secret IS
      'RFC 6238 shared secret, unpadded upper-case base32, written when the office confirms a device. Plain text by ruling: it has no path out of the API - UserRow carries totpEnabled, never this - and encrypting it would hang a second secret on the same database.';
    COMMENT ON COLUMN users.totp_enabled_at IS
      'When a device was confirmed against the secret. The login path challenges exactly the accounts where this is not null, so it is never set without a secret and never cleared while one remains.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE users
      DROP CONSTRAINT IF EXISTS users_totp_admin_only,
      DROP CONSTRAINT IF EXISTS users_totp_binding_coherent,
      DROP CONSTRAINT IF EXISTS users_totp_secret_base32;

    ALTER TABLE users
      DROP COLUMN IF EXISTS totp_enabled_at,
      DROP COLUMN IF EXISTS totp_secret;
  `);
}
