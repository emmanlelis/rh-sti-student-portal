import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Knex } from 'knex';

import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { provisionMasterAdministrator } from '../../modules/users/master-admin-provisioning.js';
import type { MasterAdminProvisioningOutcome } from '../../modules/users/master-admin-provisioning.js';
import { connectForScript, databaseNameFromConnectionUrl, describeError } from './_setup.js';
import { createTerminalPrompt, NotInteractiveError, type PromptIo } from './_prompt.js';

export async function runMasterProvisioning(
  io: PromptIo,
  targetDatabase: string | null,
  provision: () => Promise<MasterAdminProvisioningOutcome>,
): Promise<number> {
  io.say(`Database: ${targetDatabase ?? '(not readable from the connection string)'}`);

  if (!targetDatabase) {
    io.say('Cannot confirm the target database, so nothing was written.');
    return 1;
  }

  const typedDatabase = await io.ask('Type that database name to continue: ');
  if (typedDatabase.trim() !== targetDatabase) {
    io.say(
      'That is not the name of the database this command is connected to. Nothing was written.',
    );
    return 1;
  }

  const confirmation = await io.ask('Type MASTER to authorize the one-time privilege assignment: ');
  if (confirmation !== 'MASTER') {
    io.say('Confirmation did not match. Nothing was written.');
    return 1;
  }

  const outcome = await provision();
  switch (outcome.kind) {
    case 'provisioned':
      io.say('Master Administrator privilege was assigned to the designated active Admin account.');
      return 0;
    case 'already_provisioned':
      io.say('A Master Administrator already exists. Nothing was changed.');
      return 1;
    case 'target_not_found':
      io.say('The designated account was not found. Nothing was changed.');
      return 1;
    case 'target_not_eligible':
      io.say('The designated account is not an active, undeleted Admin. Nothing was changed.');
      return 1;
  }
}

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
      const connectedDb = db;
      process.exitCode = await runMasterProvisioning(
        io,
        databaseNameFromConnectionUrl(env.DATABASE_URL),
        () => provisionMasterAdministrator(connectedDb),
      );
    }
  } catch (error) {
    if (error instanceof NotInteractiveError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      logger.error(describeError(error), 'Could not provision Master Administrator privilege.');
    }
    process.exitCode = 1;
  } finally {
    io?.close();
    await db?.destroy();
  }
}
