import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * The gate reader's config template holds no live credential.
 *
 * `firmware/campus-reader/include/config.example.h` is the file a new door is built from: it is copied to
 * `config.h`, which the unanchored `config.h` entry in `.gitignore` hides, and it is the one firmware file
 * that is *not* ignored - so it is a template that git is always one `add` away from keeping forever. Until
 * 2026-12-10 it carried the school's real Wi-Fi passphrase, the same literal the two flashed boards carry,
 * which meant every copy of the repo held the credential that gates the entry ledger.
 *
 * Nothing here names a secret value. The cross-checks parse the live credentials out of the two gitignored
 * `config.h` files in memory and assert only that the template does not contain them, so a failure reports
 * the macro that leaked and never the literal - which matters because a printed expected-value is a
 * disclosure, and a test suite is read out loud at demos.
 *
 * The placeholder rules are what makes the check survive on a machine without either board: they need no
 * live file, and they are the property that actually has to hold in a clean clone.
 */

const TEMPLATE = readFileSync(
  fileURLToPath(new URL('../../firmware/campus-reader/include/config.example.h', import.meta.url)),
  'utf8',
);

/** The two doors a developer may have configured locally. Both are gitignored, so both may be absent. */
const ACTIVE = ['campus-reader', 'campus-reader-exit']
  .map((door) => ({
    door,
    path: fileURLToPath(new URL(`../../firmware/${door}/include/config.h`, import.meta.url)),
  }))
  .filter(({ path }) => existsSync(path))
  .map(({ door, path }) => ({ door, source: readFileSync(path, 'utf8') }));

/** The string value of a `#define NAME "value"` line, or undefined when the template has no such macro. */
function defineValue(source: string, name: string): string | undefined {
  return new RegExp(`^\\s*#\\s*define\\s+${name}\\s+"([^"]*)"`, 'mu').exec(source)?.[1];
}

/**
 * Assert a literal is absent without letting the assertion carry it.
 *
 * `expect(text).not.toContain(secret)` prints the secret on failure; this reports only which credential the
 * template would have leaked.
 */
function expectNotLeaking(source: string, secret: string | undefined, label: string): void {
  expect(secret === undefined ? false : source.includes(secret), `${label} leaked`).toBe(false);
}

describe('the reader config template is a template', () => {
  it('still hands out every macro a door needs', () => {
    // The structure is the point of the file: a sanitisation that dropped a define would flash a board
    // that fails to compile, and the person at the gate would have no idea why.
    for (const name of [
      'WIFI_SSID',
      'WIFI_PASS',
      'API_BASE',
      'DEVICE_ID',
      'DEVICE_KEY',
      'PIN_MFRC522_RST',
      'PIN_MFRC522_SDA',
      'PIN_LED_GREEN',
      'PIN_LED_AMBER',
      'PIN_LED_RED',
      'PIN_BUZZER',
    ]) {
      expect(TEMPLATE, `no ${name} define in the template`).toContain(name);
    }
  });

  it('asks for the network instead of naming one', () => {
    expect(defineValue(TEMPLATE, 'WIFI_SSID')).toMatch(/^<[^<>]+>$/u);
    expect(defineValue(TEMPLATE, 'WIFI_PASS'), 'the passphrase is a real value').toMatch(
      /^<[^<>]+>$/u,
    );
  });

  it('points at a host the school has not been handed', () => {
    const apiBase = defineValue(TEMPLATE, 'API_BASE');

    expect(apiBase, 'API_BASE is missing').toBeDefined();
    expect(apiBase, 'API_BASE names a machine rather than a placeholder').toContain('<');
    // A bare IPv4 in the template reads as a working address to whoever copies it, and this project has
    // already shipped a board flashed against a DHCP lease that has since moved.
    expect(apiBase ?? '').not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/u);
  });

  it('leaves the device credential pair obviously unfilled', () => {
    expect(defineValue(TEMPLATE, 'DEVICE_ID')).toBe('00000000-0000-4000-8000-000000000000');
    // A key-shaped value here would mean somebody pasted a provisioned secret into the template, which is
    // the same failure as the passphrase that was in it until 2026-12-10.
    expect(defineValue(TEMPLATE, 'DEVICE_KEY') ?? '').not.toMatch(/^[0-9a-f]{32,}$/iu);
  });
});

// On a machine with neither board configured there is nothing to compare against, and the rules above are
// the ones that must hold anyway. Skipping is honest here: this suite guards a checkout, not a server.
describe('the template reproduces no credential a flashed door carries', () => {
  it.skipIf(ACTIVE.length === 0)("names neither door's network, key nor device id", () => {
    for (const { door, source } of ACTIVE) {
      expectNotLeaking(TEMPLATE, defineValue(source, 'WIFI_PASS'), `${door} WIFI_PASS`);
      expectNotLeaking(TEMPLATE, defineValue(source, 'WIFI_SSID'), `${door} WIFI_SSID`);
      expectNotLeaking(TEMPLATE, defineValue(source, 'DEVICE_KEY'), `${door} DEVICE_KEY`);
      expectNotLeaking(TEMPLATE, defineValue(source, 'DEVICE_ID'), `${door} DEVICE_ID`);
    }
  });
});
