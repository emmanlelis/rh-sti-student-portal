import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { createUsersRepository } from '../../modules/users/repository.js';
import { hashPassword } from '../../modules/auth/password.js';
import { connectForScript, describeError } from './_setup.js';

/**
 * Creates the first administrator. Idempotent by design: running it twice, or after a
 * half-finished setup, must not fail, duplicate a row, or quietly promote anything.
 *
 * There is no self-service path to the admin role anywhere in the API. The only way an
 * administrator exists is this script, which is why it reads its credentials from the
 * environment and never from a command-line argument - arguments land in shell history
 * and in the process table, where a shared machine exposes them.
 *
 * Usage (see database/SETUP.md):
 *   ADMIN_EMAIL=... ADMIN_PASSWORD=... ADMIN_FULL_NAME=... npm run db:create-admin
 */

const { ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_FULL_NAME } = env;

if (!ADMIN_EMAIL || !ADMIN_PASSWORD || !ADMIN_FULL_NAME) {
  logger.error(
    'Set ADMIN_EMAIL, ADMIN_PASSWORD and ADMIN_FULL_NAME (or put them in backend/.env) before running db:create-admin.',
  );
  process.exitCode = 1;
} else {
  const knx = connectForScript();
  if (!knx) process.exitCode = 1;
  else {
    try {
      const users = createUsersRepository(knx);
      const existing = await users.findByEmail(ADMIN_EMAIL);

      if (existing) {
        if (existing.role === 'admin') {
          logger.info({ userId: existing.id }, 'Administrator already exists; nothing changed.');
        } else {
          // Changing a student's role here would silently hand out the record of every
          // other student to somebody who already knows that account's password.
          logger.error(
            { userId: existing.id, role: existing.role },
            'That email already belongs to a non-administrator account. Promote it deliberately, not from this script.',
          );
          process.exitCode = 1;
        }
      } else {
        const created = await users.insert({
          email: ADMIN_EMAIL,
          passwordHash: await hashPassword(ADMIN_PASSWORD),
          role: 'admin',
          fullName: ADMIN_FULL_NAME,
        });
        logger.info({ userId: created.id, email: created.email }, 'Administrator created.');
      }
    } catch (error) {
      logger.error(describeError(error), 'Could not create the administrator.');
      process.exitCode = 1;
    } finally {
      await knx.destroy();
    }
  }
}
