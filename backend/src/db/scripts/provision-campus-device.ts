import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Knex } from 'knex';
import {
  CAMPUS_DIRECTIONS,
  DEFAULT_CAMPUS_DEDUPE_SECONDS,
  type CampusDirection,
} from '@rh-sti/shared';

import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { issueDeviceCredential } from '../../modules/campus/credentials.js';
import { confirmsTargetDatabase } from '../../modules/users/initial-admin.js';
import { connectForScript, databaseNameFromConnectionUrl, describeError } from './_setup.js';
import { createTerminalPrompt, NotInteractiveError, type PromptIo } from './_prompt.js';

/**
 * Register a gate reader, or hand an existing one a new key.
 *
 * The only way a device comes to exist. It runs on the server, prints the key once, and stores nothing
 * that can reproduce it - so a reader lost in the corridor is answered by running this again for the
 * same name, which replaces the digest and stops the old key on the next tap. There is no route in the
 * API that does either thing: an HTTP endpoint that hands out device credentials is a door that opens
 * the other door, and a monitoring screen that could read a key back would be a screen that must never
 * be screenshared in the office.
 *
 * ```
 * npm run db:provision-device
 * ```
 *
 * The name of the target database is printed and then asked for, as `db:provision-admin` does it. Two
 * databases look identical to this script and only one of them is the gate the readers will call.
 */

const MAX_NAME_LENGTH = 64;
const MAX_LOCATION_LENGTH = 120;

/** The exact word that lets this command overwrite a credential a working reader is using. */
export const ROTATE_WORD = 'ROTATE';

export type DeviceRequest = {
  readonly name: string;
  readonly direction: CampusDirection;
  readonly location: string | null;
  readonly dedupeSeconds: number;
};

export type ParsedDeviceRequest =
  | { readonly ok: true; readonly request: DeviceRequest }
  | { readonly ok: false; readonly errors: readonly { path: string; message: string }[] };

/** What the operator typed, read the way the schema will hold it. */
export function parseDeviceRequest(input: {
  name: string;
  direction: string;
  location: string;
  dedupeSeconds: string;
}): ParsedDeviceRequest {
  const errors: { path: string; message: string }[] = [];

  const name = input.name.trim();
  if (name.length === 0) errors.push({ path: 'name', message: 'A door needs a name.' });
  else if (name.length > MAX_NAME_LENGTH) {
    errors.push({ path: 'name', message: `At most ${MAX_NAME_LENGTH} characters.` });
  }

  const direction = input.direction.trim().toLowerCase();
  if (!(CAMPUS_DIRECTIONS as readonly string[]).includes(direction)) {
    errors.push({ path: 'direction', message: `Type one of: ${CAMPUS_DIRECTIONS.join(', ')}.` });
  }

  const location = input.location.trim();
  if (location.length > MAX_LOCATION_LENGTH) {
    errors.push({ path: 'location', message: `At most ${MAX_LOCATION_LENGTH} characters.` });
  }

  const typed = input.dedupeSeconds.trim();
  const dedupeSeconds = typed.length === 0 ? DEFAULT_CAMPUS_DEDUPE_SECONDS : Number(typed);

  if (!Number.isInteger(dedupeSeconds)) {
    errors.push({ path: 'dedupeSeconds', message: 'Whole seconds, or nothing for the default.' });
  } else if (dedupeSeconds < 1 || dedupeSeconds > 3600) {
    errors.push({ path: 'dedupeSeconds', message: 'Between 1 and 3600 seconds.' });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    request: {
      name,
      direction: direction as CampusDirection,
      location: location.length > 0 ? location : null,
      dedupeSeconds,
    },
  };
}

export type ProvisionedDevice = {
  readonly id: string;
  readonly name: string;
  readonly direction: CampusDirection;
  readonly secret: string;
  readonly rotated: boolean;
};

/** The lines the operator reads off the screen, and the reason the command has no log of its own. */
export function describeProvisionedDevice(device: ProvisionedDevice): readonly string[] {
  return [
    device.rotated
      ? `Rotated the key of "${device.name}". The previous key stops working on the next tap.`
      : `Registered the ${device.direction} door "${device.name}".`,
    '',
    'Configure the reader with these two values. This is the only time the key is shown:',
    '',
    `  CAMPUS_DEVICE_ID  = ${device.id}`,
    `  CAMPUS_DEVICE_KEY = ${device.secret}`,
    '',
    'Nothing in the system can print it again; a reader lost, copied or compromised is rotated by',
    'running this command for the same name.',
  ];
}

async function existingDevice(db: Knex, name: string): Promise<{ id: string } | null> {
  const row = await db('campus_devices').where({ name }).select('id').first();
  return row ? { id: String(row.id) } : null;
}

export async function runDeviceProvisioning(
  db: Knex,
  io: PromptIo,
  targetDatabase: string | null,
): Promise<number> {
  io.say(`Database: ${targetDatabase ?? '(not readable from the connection string)'}`);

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

  const name = (await io.ask('Door name (e.g. entrance): ')).trim();
  const already = name.length > 0 ? await existingDevice(db, name) : null;
  const rotated = Boolean(already);

  let directionAnswer: string;
  let locationAnswer = '';
  let dedupeAnswer = '';

  if (already) {
    // Overwriting a credential is the one act here a reader at the gate cannot recover from on its own,
    // so it takes the exact word rather than a yes.
    const confirmed = (
      await io.ask(`"${name}" is registered. Type ROTATE to replace its key: `)
    ).trim();

    if (confirmed !== ROTATE_WORD) {
      io.say('That is not the word the command asked for. Nothing was written.');
      return 1;
    }

    const row = await db('campus_devices').where({ id: already.id }).select('direction').first();
    directionAnswer = String(row?.direction ?? '');
  } else {
    directionAnswer = await io.ask(`Direction (${CAMPUS_DIRECTIONS.join(' / ')}): `);
    locationAnswer = await io.ask('Where is it? (optional, e.g. Main gate): ');
    dedupeAnswer = await io.ask(
      `Seconds one tap counts as a passage (Enter for ${DEFAULT_CAMPUS_DEDUPE_SECONDS}): `,
    );
  }

  const parsed = parseDeviceRequest({
    name,
    direction: directionAnswer,
    location: locationAnswer,
    dedupeSeconds: dedupeAnswer,
  });

  if (!parsed.ok) {
    io.say('The device was not registered. The command says:');
    for (const issue of parsed.errors) io.say(`  ${issue.path}: ${issue.message}`);
    io.say('Nothing was written.');
    return 1;
  }

  const credential = issueDeviceCredential();

  const written = rotated
    ? await db('campus_devices')
        .where({ id: (already as { id: string }).id })
        .update({ secret_digest: credential.secretDigest, updated_at: db.fn.now() })
        .returning(['id', 'name', 'direction'])
    : await db('campus_devices')
        .insert({
          name: parsed.request.name,
          direction: parsed.request.direction,
          location: parsed.request.location,
          secret_digest: credential.secretDigest,
          dedupe_seconds: parsed.request.dedupeSeconds,
        })
        .returning(['id', 'name', 'direction']);

  const row = Array.isArray(written) ? written[0] : written;
  if (!row) {
    io.say('The database accepted nothing. Nothing was written.');
    return 1;
  }

  for (const line of describeProvisionedDevice({
    id: String(row.id),
    name: String(row.name),
    direction: String(row.direction) as CampusDirection,
    secret: credential.secret,
    rotated,
  })) {
    io.say(line);
  }

  return 0;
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
      process.exitCode = await runDeviceProvisioning(
        db,
        io,
        databaseNameFromConnectionUrl(env.DATABASE_URL),
      );
    }
  } catch (error) {
    if (error instanceof NotInteractiveError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      logger.error(describeError(error), 'Could not register the campus device.');
    }
    io?.say('The device was not registered, and nothing was written.');
    process.exitCode = 1;
  } finally {
    io?.close();
    await db?.destroy();
  }
}
