import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { DEFAULT_CAMPUS_DEDUPE_SECONDS } from '@rh-sti/shared';

import {
  deviceSecretMatches,
  hashDeviceSecret,
  isDeviceIdShape,
  issueDeviceCredential,
} from '../src/modules/campus/credentials.js';
import {
  describeProvisionedDevice,
  parseDeviceRequest,
  ROTATE_WORD,
} from '../src/db/scripts/provision-campus-device.js';

/**
 * The credential a gate reader carries, and the command that hands it out.
 *
 * Two properties dominate these tests. The first is that a stored digest cannot be turned back into
 * the key, and that the key a reader presents is compared to the digest and not to anything else - so
 * the digests are checked against an independent SHA-256 rather than against this module's own
 * function, which would pass for any deterministic hash. The second is that a mistake in a terminal
 * prompt becomes a row in a production table, so every refusal of `parseDeviceRequest` is asserted by
 * name: a blank door, a direction nobody typed, a debounce of half a second, a name of a thousand
 * characters.
 */

const HEX64 = /^[0-9a-f]{64}$/u;

describe('what a device credential is', () => {
  it('is a SHA-256 of the key, not a function only this module can reproduce', () => {
    // Published vector: the digest of the three characters a-b-c. Anyone can recompute it with a
    // different tool, which is the point - a gate that accepts a key is verified against a rule,
    // not against whatever this code happened to do.
    expect(hashDeviceSecret('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(hashDeviceSecret('')).toBe(createHash('sha256').update('').digest('hex'));
    expect(hashDeviceSecret('abc')).toMatch(HEX64);
  });

  it('issues a key long enough to have no dictionary to guess through', () => {
    const issued = issueDeviceCredential();

    expect(issued.secretDigest).toMatch(HEX64);
    expect(issued.secretDigest).toBe(hashDeviceSecret(issued.secret));
    // 32 bytes rendered as base64url: no padding, no `+` or `/`, because both values are pasted
    // into a firmware header and a shell.
    expect(issued.secret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Buffer.from(issued.secret, 'base64url')).toHaveLength(32);
  });

  it('never issues the same key twice', () => {
    const a = issueDeviceCredential();
    const b = issueDeviceCredential();

    expect(a.secret).not.toBe(b.secret);
    expect(a.secretDigest).not.toBe(b.secretDigest);
  });

  it('accepts the key and rejects every other value', () => {
    const { secret, secretDigest } = issueDeviceCredential();

    expect(deviceSecretMatches(secret, secretDigest)).toBe(true);
    expect(deviceSecretMatches(`${secret}x`, secretDigest)).toBe(false);
    expect(deviceSecretMatches('', secretDigest)).toBe(false);
    expect(deviceSecretMatches(secret.toLowerCase(), secretDigest)).toBe(false);
  });

  it('answers a missing row with a refusal rather than a crash', () => {
    const { secret } = issueDeviceCredential();

    expect(deviceSecretMatches(secret, null)).toBe(false);
    // A column somebody edited by hand is not a key that failed: a length mismatch throws inside
    // timingSafeEqual, so the guard has to be the answer, not an exception at the door.
    expect(deviceSecretMatches(secret, 'deadbeef')).toBe(false);
    expect(deviceSecretMatches(secret, '0'.repeat(64))).toBe(false);
  });
});

describe('naming a device from a header', () => {
  const UUID = '6f1d2c3b-4a59-4b0c-9d8e-7f6a5b4c3d2e';

  it('accepts a uuid and nothing else', () => {
    expect(isDeviceIdShape(UUID)).toBe(true);
    expect(isDeviceIdShape(UUID.toUpperCase())).toBe(true);
  });

  it('refuses the shapes a mis-edited firmware config produces', () => {
    for (const value of [
      undefined,
      '',
      'entrance',
      'null',
      UUID.slice(0, -1),
      `${UUID} `,
      ` ${UUID}`,
      UUID.replace(/-/gu, ''),
    ]) {
      expect(isDeviceIdShape(value)).toBe(false);
    }
  });
});

describe('what the operator types into the command', () => {
  const typed = (
    over: Partial<{ name: string; direction: string; location: string; dedupeSeconds: string }>,
  ) => ({
    name: 'entrance',
    direction: 'in',
    location: 'Main gate',
    dedupeSeconds: '',
    ...over,
  });

  it('accepts a door and applies the default window when the enter key is pressed alone', () => {
    const parsed = parseDeviceRequest(typed({}));

    expect(parsed).toEqual({
      ok: true,
      request: { name: 'entrance', direction: 'in', location: 'Main gate', dedupeSeconds: 60 },
    });
  });

  it('reads a direction the way the column holds it, however it was capitalised', () => {
    expect(parseDeviceRequest(typed({ direction: '  OUT ' }))).toMatchObject({
      ok: true,
      request: { direction: 'out' },
    });
  });

  it('trims a name and treats a blank location as no location', () => {
    expect(parseDeviceRequest(typed({ name: '  Exit door  ', location: '   ' }))).toMatchObject({
      ok: true,
      request: { name: 'Exit door', location: null },
    });
  });

  it('refuses a door with no name', () => {
    expect(parseDeviceRequest(typed({ name: '   ' }))).toMatchObject({
      ok: false,
      errors: [{ path: 'name' }],
    });
  });

  it('refuses a name longer than the column will hold', () => {
    const parsed = parseDeviceRequest(typed({ name: 'x'.repeat(65) }));

    expect(parsed).toMatchObject({ ok: false, errors: [{ path: 'name' }] });
    expect(parseDeviceRequest(typed({ name: 'x'.repeat(64) }))).toMatchObject({ ok: true });
  });

  it('refuses a direction that is not one of the two doors', () => {
    for (const direction of ['', 'both', 'inside', 'inbound', 'exit']) {
      expect(parseDeviceRequest(typed({ direction }))).toMatchObject({
        ok: false,
        errors: [{ path: 'direction' }],
      });
    }
  });

  it('refuses a location longer than the column will hold', () => {
    expect(parseDeviceRequest(typed({ location: 'g'.repeat(121) }))).toMatchObject({
      ok: false,
      errors: [{ path: 'location' }],
    });
    expect(parseDeviceRequest(typed({ location: 'g'.repeat(120) }))).toMatchObject({ ok: true });
  });

  it('refuses a debounce window the schema would reject', () => {
    const refused = ['0', '-5', '3601', '99999', '0.5', '60.4', 'abc', 'ten', 'Infinity'];

    for (const dedupeSeconds of refused) {
      expect(parseDeviceRequest(typed({ dedupeSeconds }))).toMatchObject({
        ok: false,
        errors: [{ path: 'dedupeSeconds' }],
      });
    }
  });

  it('accepts the ends of the window it documents', () => {
    expect(parseDeviceRequest(typed({ dedupeSeconds: '1' }))).toMatchObject({
      ok: true,
      request: { dedupeSeconds: 1 },
    });
    expect(parseDeviceRequest(typed({ dedupeSeconds: '3600' }))).toMatchObject({
      ok: true,
      request: { dedupeSeconds: 3600 },
    });
  });

  it('offers the same default in its own prompt as the schema carries', () => {
    expect(DEFAULT_CAMPUS_DEDUPE_SECONDS).toBe(60);
    expect(
      parseDeviceRequest(typed({ dedupeSeconds: String(DEFAULT_CAMPUS_DEDUPE_SECONDS) })),
    ).toMatchObject({
      ok: true,
      request: { dedupeSeconds: DEFAULT_CAMPUS_DEDUPE_SECONDS },
    });
  });

  it('names every problem in one answer', () => {
    const parsed = parseDeviceRequest(
      typed({ name: '', direction: 'sideways', dedupeSeconds: '0' }),
    );

    if (parsed.ok) throw new Error('a blank name, a third door and a zero window must all refuse');
    expect(parsed.errors.map((issue) => issue.path)).toEqual([
      'name',
      'direction',
      'dedupeSeconds',
    ]);
  });
});

describe('what the command prints when it writes', () => {
  const device = {
    id: '6f1d2c3b-4a59-4b0c-9d8e-7f6a5b4c3d2e',
    name: 'entrance',
    direction: 'in' as const,
    secret: 'Zm9vYmFyLXRoaXMtaXMtdGhlLW9uZS10aW1lLWtleQ',
    rotated: false,
  };

  it('hands over the two values the reader needs', () => {
    const printed = describeProvisionedDevice(device).join('\n');

    expect(printed).toContain(device.id);
    expect(printed).toContain(device.secret);
    expect(printed).toContain('CAMPUS_DEVICE_ID');
    expect(printed).toContain('CAMPUS_DEVICE_KEY');
  });

  it('says out loud that the key is unrecoverable', () => {
    const printed = describeProvisionedDevice(device).join('\n');

    expect(printed).toMatch(/only time the key is shown/iu);
    expect(printed).toMatch(/rotat/iu);
  });

  it('does not describe a rotation as a registration', () => {
    const rotated = describeProvisionedDevice({ ...device, rotated: true }).join('\n');

    expect(rotated).toContain('Rotated the key of "entrance"');
    expect(rotated).not.toContain('Registered');
    expect(describeProvisionedDevice(device).join('\n')).toContain('Registered the in door');
  });
});

/**
 * The wiring, read off the source.
 *
 * Same reasoning as the schema contract tests: "a device secret never reaches the API" is not a
 * behaviour any one request can demonstrate, because the property is that no code path produces it.
 * A route that returns a key, or a column that stores one, is a diff away rather than a test away,
 * so the source is what gets checked.
 */
describe('the command as written', () => {
  const source = (from: string) =>
    readFileSync(fileURLToPath(new URL(from, import.meta.url)), 'utf8');

  const cli = source('../src/db/scripts/provision-campus-device.ts');
  const mechanism = source('../src/modules/campus/credentials.ts');
  const manifest = source('../package.json');

  it('stores the digest and never the key', () => {
    expect([...cli.matchAll(/secret_digest/gu)]).toHaveLength(2);

    // The two write statements are the whole surface: neither may carry a `secret` column, only
    // the `secret_digest` one, because a row that holds a key is a row that hands out keys.
    const writes = [...cli.matchAll(/\.(?:insert|update)\(\{[\s\S]*?\}\)/gu)].map(
      (match) => match[0],
    );
    expect(writes).toHaveLength(2);
    for (const block of writes) {
      expect(block).not.toMatch(/(^|[{,\s])secret\s*:/u);
    }

    // The issuing module holds crypto and no query surface: it cannot write a row it should not write.
    expect(mechanism).not.toMatch(/knex|\.insert\(|\.where\(|\.returning\(|\.update\(\s*\{/u);
  });

  it('prints the key in exactly one place', () => {
    expect([...cli.matchAll(/credential\.secret\b/gu)]).toHaveLength(1);
    expect(cli).toContain('secret: credential.secret');
    expect(mechanism).not.toMatch(/logger|console|io\.say/u);
  });

  it('asks for the exact word before it overwrites a working key', () => {
    expect(ROTATE_WORD).toBe('ROTATE');

    // The words on the screen name the same value the guard compares against, so a prompt and a
    // check cannot drift apart and leave an operator typing something the command refuses.
    expect(cli).toContain(`Type ${ROTATE_WORD} to replace its key`);

    const asks = cli.indexOf('ROTATE to replace its key');
    const writes = cli.indexOf('.update(');

    expect(asks).toBeGreaterThan(-1);
    expect(writes).toBeGreaterThan(asks);
    expect(cli).toContain('export const ROTATE_WORD');
    expect(cli).toMatch(/confirmed !== ROTATE_WORD/u);
  });

  it('confirms the database before it writes, the way provisioning an admin does', () => {
    const confirms = cli.indexOf('confirmsTargetDatabase(typed, targetDatabase)');
    const writes = Math.min(cli.indexOf('.update('), cli.indexOf('.insert('));

    expect(confirms).toBeGreaterThan(-1);
    expect(confirms).toBeLessThan(writes);
    expect([...cli.matchAll(/env\.DATABASE_URL/gu)]).toHaveLength(1);
    expect(cli).not.toMatch(/process\.env|readFileSync|createReadStream/u);
    expect(cli).not.toMatch(/console\.(log|info|warn|error)/u);
  });

  it('is reachable by name and never by a route', () => {
    expect(JSON.parse(manifest).scripts['db:provision-device']).toBe(
      'tsx src/db/scripts/provision-campus-device.ts',
    );
    expect(cli).not.toMatch(/express|Router|app\.(get|post)/u);
  });
});
