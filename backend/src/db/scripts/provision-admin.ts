import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Knex } from 'knex';

import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import {
  PASSWORD_RULE_HINT,
  confirmsTargetDatabase,
  countAdministratorAccounts,
  describeInitialAdminOutcome,
  describeProvisioningState,
  parseInitialAdminRequest,
  provisionInitialAdministrator,
} from '../../modules/users/initial-admin.js';
import { connectForScript, databaseNameFromConnectionUrl, describeError } from './_setup.js';
import { createTerminalPrompt, NotInteractiveError, type PromptIo } from './_prompt.js';

/**
 * Provision the first administrator of a deployment.
 *
 * The only way an administrator comes to exist. It runs on the server, asks the operator for
 * three things by name, and closes itself: once a database holds an administrator, this command
 * refuses to write to it again, and there is no route in the API that creates one either.
 *
 * ```
 * npm run db:provision-admin          # on the machine that runs the API
 * docker exec -it api npm run db:provision-admin
 * ```
 *
 * Nothing about the account is taken from the environment, from a file or from an argument.
 * A password in `backend/.env` outlives the provisioning it was written for - the file stays on
 * the server, gets copied into bug reports, and ends up in a backup nobody enumerated - and an
 * argument lands in shell history and in the process table, where anyone on the machine can read
 * it. Typing it once, into a terminal that shows bullets, is the reason this command will refuse
 * to run without one.
 *
 * The name of the target database is printed and then asked for, because the credentials for a
 * production database and the connection string of a laptop look identical to `tsx`, and only
 * one of them is allowed to hold the school's first administrator.
 */

export async function runProvisioning(
  db: Knex,
  io: PromptIo,
  targetDatabase: string | null,
): Promise<number> {
  io.say(`Database: ${targetDatabase ?? '(not readable from the connection string)'}`);

  const existing = await countAdministratorAccounts(db);
  io.say(describeProvisioningState(existing));
  if (existing > 0) {
    for (const line of describeInitialAdminOutcome({
      kind: 'already_provisioned',
      administratorCount: existing,
    }).lines) {
      io.say(line);
    }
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

  const fullName = await io.ask('Administrator name: ');
  const email = await io.ask('Administrator email: ');
  const password = await io.askHidden(`Password (${PASSWORD_RULE_HINT}) `);
  const confirmPassword = await io.askHidden('Repeat it: ');

  const parsed = parseInitialAdminRequest({ email, password, confirmPassword, fullName });
  if (!parsed.ok) {
    io.say('That account was not created. The command says:');
    for (const issue of parsed.errors) io.say(`  ${issue.path}: ${issue.message}`);
    io.say('Nothing was written.');
    return 1;
  }

  const outcome = await provisionInitialAdministrator(db, parsed.request);
  const report = describeInitialAdminOutcome(outcome);
  for (const line of report.lines) io.say(line);
  return report.exitCode;
}

/** True only when this file is the program being run, so the suite can import it without provisioning. */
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
      process.exitCode = await runProvisioning(
        db,
        io,
        databaseNameFromConnectionUrl(env.DATABASE_URL),
      );
    }
  } catch (error) {
    if (error instanceof NotInteractiveError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      logger.error(describeError(error), 'Could not provision the initial administrator.');
    }
    process.exitCode = 1;
  } finally {
    io?.close();
    await db?.destroy();
  }
}
