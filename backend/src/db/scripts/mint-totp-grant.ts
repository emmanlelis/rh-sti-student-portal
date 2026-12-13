import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Knex } from 'knex';

import { env, usingEphemeralAccessTokenSecret } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import {
  describeGrantMintOutcome,
  describeGrantTarget,
  enrollmentGrantTtlSeconds,
  findGrantTarget,
  judgeGrantMint,
  mintEnrollmentGrant,
  normalizeGrantEmail,
} from '../../modules/auth/enrollment-grant.js';
import {
  describeAdministratorBindings,
  listAdministratorBindings,
} from '../../modules/users/totp-reset.js';
import { confirmsTargetDatabase } from '../../modules/users/initial-admin.js';
import { connectForScript, databaseNameFromConnectionUrl, describeError } from './_setup.js';
import { createTerminalPrompt, NotInteractiveError, type PromptIo } from './_prompt.js';

/**
 * Authorise one administrator to enroll an authenticator, for ten minutes.
 *
 * ```
 * npm run db:grant-totp           # on the machine that runs the API
 * ```
 *
 * The command exists because `POST /auth/totp/enable` is the one place in this system where a credential is
 * created, and until now the only proof a caller needed was the administrator's password - which is the
 * fact an attacker is most likely to hold. Enrolling now takes two independent things: a signed-in
 * administrator session, and a grant minted here. Knowing the passphrase gets you the first and not the
 * second, so the account has to be reached from a terminal on the server before a device can be bound to it.
 *
 * Three properties of the string it prints are worth stating out loud, because each is a choice:
 *
 * - **It is signed with `JWT_SECRET`.** No new secret to protect, and the authority to mint is therefore
 *   exactly the authority the office already accepted for `db:clear-totp`: whoever holds the server. A
 *   grant cannot be minted over the network, from a backup, or by anybody who only knows an address.
 * - **It is shown once and stored nowhere.** Not in a row, not in a log line, not in a file - the same
 *   rule `db:provision-device` prints under. Re-running the command mints a *second* grant; it does not
 *   recover the first, which is why the expiry is printed beside the value.
 * - **Ten minutes, one enrollment.** The grant is spent by the binding itself: the write carries
 *   `WHERE totp_enabled_at IS NULL`, so the first enrollment to run is the only one that moves the row.
 *   That is a fact PostgreSQL upholds across processes and restarts, which is why no table of used grants
 *   is needed - and why a grant that is *never* used simply expires.
 *
 * The friction is the same as every other write here, for the same reason: the database is named and typed
 * back, the administrator list is printed before anything is asked, and the target account is displayed and
 * its address typed back before a grant is signed. None of it is authorisation - anyone who can run this
 * already has the server - it is the two chances to notice the operator is unlocking the wrong deployment.
 */

export async function runTotpGrantMint(
  db: Knex,
  io: PromptIo,
  targetDatabase: string | null,
): Promise<number> {
  io.say(`Database: ${targetDatabase ?? '(not readable from the connection string)'}`);

  // Before any prompting, and before the list is read: a grant minted by a process with no JWT_SECRET
  // verifies nowhere, so the operator would walk back to the browser carrying a useless string.
  if (usingEphemeralAccessTokenSecret) {
    for (const line of describeGrantMintOutcome({ kind: 'key_not_configured' }).lines) io.say(line);
    return 1;
  }

  io.say(
    `A grant is valid for ${Math.round(enrollmentGrantTtlSeconds / 60)} minutes and one enrollment.`,
  );

  const bindings = await listAdministratorBindings(db);
  for (const line of describeAdministratorBindings(bindings)) io.say(line);

  if (bindings.length === 0) {
    io.say('Nothing was minted.');
    return 1;
  }

  if (!targetDatabase) {
    io.say('Cannot confirm the target database, so nothing was minted.');
    return 1;
  }

  const typedDatabase = await io.ask('Type that database name to mint for it: ');
  if (!confirmsTargetDatabase(typedDatabase, targetDatabase)) {
    io.say(
      'That is not the name of the database this command is connected to. Nothing was minted.',
    );
    return 1;
  }

  const email = await io.ask('Administrator email to authorize: ');

  // Read once to show who the address belongs to, and refuse here if it belongs to somebody who cannot be
  // enrolled; `mintEnrollmentGrant` judges the row again at the moment it signs, so an account bound or
  // disabled while the operator was typing cannot receive a grant it can no longer spend.
  const row = await findGrantTarget(db, email);
  const judged = judgeGrantMint({ row, signingKeyIsConfigured: true });

  if (judged.kind !== 'eligible') {
    const report = describeGrantMintOutcome(judged);
    for (const line of report.lines) io.say(line);
    return report.exitCode;
  }

  for (const line of describeGrantTarget(judged.target)) io.say(line);

  const typedEmail = await io.ask('Type that address to mint a grant for it: ');
  if (!confirmsTargetDatabase(typedEmail, judged.target.email)) {
    io.say('That is not the address of the account shown above. Nothing was minted.');
    return 1;
  }

  const outcome = await mintEnrollmentGrant(db, normalizeGrantEmail(typedEmail));
  const report = describeGrantMintOutcome(outcome);
  for (const line of report.lines) io.say(line);

  return report.exitCode;
}

/** True only when this file is the program being run, so the suite can import it without minting. */
const invokedAsScript =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedAsScript) {
  let io: PromptIo | null = null;
  let db: Knex | null = null;
  try {
    io = createTerminalPrompt();
    db = connectForScript();
    if (!db) {
      io.say('Could not connect to the database named by DATABASE_URL. Nothing was minted.');
      process.exitCode = 1;
    } else {
      process.exitCode = await runTotpGrantMint(
        db,
        io,
        databaseNameFromConnectionUrl(env.DATABASE_URL),
      );
    }
  } catch (error) {
    if (error instanceof NotInteractiveError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      logger.error(describeError(error), 'Could not mint the enrollment grant.');
    }
    process.exitCode = 1;
  } finally {
    io?.close();
    await db?.destroy();
  }
}
