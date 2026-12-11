import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Knex } from 'knex';

import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import {
  clearAdministratorTotp,
  describeAdministratorBindings,
  describeTotpResetOutcome,
  listAdministratorBindings,
} from '../../modules/users/totp-reset.js';
import { confirmsTargetDatabase } from '../../modules/users/initial-admin.js';
import { connectForScript, databaseNameFromConnectionUrl, describeError } from './_setup.js';
import { createTerminalPrompt, NotInteractiveError, type PromptIo } from './_prompt.js';

/**
 * Free an administrator whose authenticator device is gone.
 *
 * ```
 * npm run db:clear-totp           # on the machine that runs the API
 * ```
 *
 * The binding is removed from the login row and every open session of that account is revoked, which is
 * what the application's own unbind does from inside the session - so the effect is the same whether the
 * operator still has the device or not. A code is never asked for, because the case this exists for is
 * the one where nobody can produce one.
 *
 * The command writes, so it follows the same friction as provisioning: the target database is named
 * before anything is asked and must be typed back, and the administrator list is printed first so the
 * address is copied from the screen rather than from memory. Neither is authorisation - anyone who can
 * run this already has the server and the connection string - they are the two chances to notice the
 * operator is about to unlock the wrong deployment.
 */

export async function runTotpReset(
  db: Knex,
  io: PromptIo,
  targetDatabase: string | null,
): Promise<number> {
  io.say(`Database: ${targetDatabase ?? '(not readable from the connection string)'}`);

  const bindings = await listAdministratorBindings(db);
  for (const line of describeAdministratorBindings(bindings)) io.say(line);

  if (bindings.length === 0) {
    io.say('Nothing was written.');
    return 1;
  }

  if (!targetDatabase) {
    io.say('Cannot confirm the target database, so nothing was written.');
    return 1;
  }

  const typed = await io.ask('Type that database name to write to it: ');
  if (!confirmsTargetDatabase(typed, targetDatabase)) {
    io.say(
      'That is not the name of the database this command is connected to. Nothing was written.',
    );
    return 1;
  }

  const email = await io.ask('Administrator email whose device should be removed: ');
  const report = describeTotpResetOutcome(await clearAdministratorTotp(db, email));
  for (const line of report.lines) io.say(line);
  return report.exitCode;
}

/** True only when this file is the program being run, so the suite can import it without writing. */
const invokedAsScript =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedAsScript) {
  let io: PromptIo | null = null;
  let db: Knex | null = null;
  try {
    io = createTerminalPrompt();
    db = connectForScript();
    if (!db) {
      io.say('Could not connect to the database named by DATABASE_URL. Nothing was written.');
      process.exitCode = 1;
    } else {
      process.exitCode = await runTotpReset(
        db,
        io,
        databaseNameFromConnectionUrl(env.DATABASE_URL),
      );
    }
  } catch (error) {
    if (error instanceof NotInteractiveError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      logger.error(describeError(error), 'Could not clear the authenticator binding.');
    }
    process.exitCode = 1;
  } finally {
    io?.close();
    await db?.destroy();
  }
}
