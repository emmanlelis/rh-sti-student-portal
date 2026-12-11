import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  describeAdministratorBindings,
  describeTotpResetOutcome,
  normalizeAdminEmail,
  type TotpResetOutcome,
} from '../src/modules/users/totp-reset.js';

/**
 * What the lost-device command tells the operator, and what it is forbidden to touch.
 *
 * `test-integration/totp-binding-integration.test.ts` runs this command against PostgreSQL and reads the
 * rows back: the binding is gone, the sessions are closed, the refusals write nothing. What lives here is
 * the other half of what an operator has to work with, which is the text. Somebody standing at a server at
 * the end of a locked-out afternoon decides what to do next from these sentences, so each one is pinned for
 * the two facts it owes them - whether the row changed, and what the account can do now - and for the one
 * thing it must never carry, which is the key.
 *
 * The last group reads both source files as text. Two of those properties (the list never selects the
 * secret; there is no route that reaches this write) are invisible from any behaviour test, because nothing
 * in the system ever returns a value that would show them missing.
 */

const read = (from: string) => readFileSync(fileURLToPath(new URL(from, import.meta.url)), 'utf8');

/** The body of one exported function, from its signature to the next top-level export. */
function bodyOf(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start < 0)
    throw new Error(`No "${signature}" in the file - the contract moved, not the code.`);
  const rest = source.slice(start);
  const next = rest.indexOf('\nexport ', signature.length);
  return next < 0 ? rest : rest.slice(0, next);
}

const KEY = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

const cli = read('../src/db/scripts/clear-totp.ts');
const mechanism = read('../src/modules/users/totp-reset.ts');
const routes = read('../src/modules/auth/routes.ts');

describe('the address the operator types', () => {
  it('reads the way the login path reads it: trimmed and lower case', () => {
    expect(normalizeAdminEmail('  Registrar.Office@RH-STI.edu.ph  ')).toBe(
      'registrar.office@rh-sti.edu.ph',
    );
  });

  it('leaves an address copied off the printed list alone', () => {
    expect(normalizeAdminEmail('registrar.office@rh-sti.edu.ph')).toBe(
      'registrar.office@rh-sti.edu.ph',
    );
  });

  it('turns a blank answer into an address that matches no row', () => {
    // The empty string is what the unknown-email report then explains; a blank answer must not be
    // read as "every administrator", which is what an untrimmed `where({ email: '' })` never is.
    expect(normalizeAdminEmail('   ')).toBe('');
  });
});

describe('what the command prints when it writes', () => {
  const report = describeTotpResetOutcome({
    kind: 'cleared',
    email: 'registrar.office@rh-sti.edu.ph',
    revokedSessions: 2,
  });

  it('succeeds, and names both halves of what changed', () => {
    expect(report.exitCode).toBe(0);
    expect(report.lines.join('\n')).toContain(
      'The authenticator binding for registrar.office@rh-sti.edu.ph was removed.',
    );
    // The operator's next action is a sign-in, so the text has to say what it will ask for.
    expect(report.lines.join('\n')).toContain('signs in with its password alone');
    expect(report.lines.join('\n')).toContain('2 open sessions were revoked');
  });

  it('says the rest of the account is untouched', () => {
    // Without this line a cleared administrator who finds the role unchanged has to wonder whether the
    // command quietly did something else to the row.
    expect(report.lines.join('\n')).toContain(
      'the password, the role and the status are as they were',
    );
  });

  it('counts one session in the singular it reads back', () => {
    const one = describeTotpResetOutcome({
      kind: 'cleared',
      email: 'a@rh-sti.edu.ph',
      revokedSessions: 1,
    });
    expect(one.lines.join('\n')).toContain('1 open session was revoked');
    expect(one.lines.join('\n')).not.toContain('1 open sessions');
  });

  it('prints no key material for an account it just unbound', () => {
    const lines = describeTotpResetOutcome({
      kind: 'cleared',
      email: 'a@rh-sti.edu.ph',
      revokedSessions: 0,
    }).lines.join('\n');

    expect(lines).not.toContain(KEY);
    expect(lines.toLowerCase()).not.toContain('secret');
  });
});

describe('what the command prints when it refuses', () => {
  const cases: { outcome: TotpResetOutcome; says: string }[] = [
    {
      outcome: { kind: 'not_bound', email: 'a@rh-sti.edu.ph' },
      says: 'has no authenticator device bound',
    },
    { outcome: { kind: 'unknown_email' }, says: 'No account on this database signs in' },
    {
      outcome: { kind: 'not_an_administrator' },
      says: 'belongs to a student account',
    },
  ];

  it('exits non-zero on every refusal and says nothing was written on every one', () => {
    for (const { outcome, says } of cases) {
      const report = describeTotpResetOutcome(outcome);
      expect(report.exitCode, JSON.stringify(outcome)).toBe(1);
      expect(report.lines.join('\n')).toContain(says);
      expect(report.lines.join('\n')).toContain('Nothing was written.');
    }
  });

  it('is the only place success is stated, so the sentence cannot lie', () => {
    const cleared = describeTotpResetOutcome({
      kind: 'cleared',
      email: 'a@rh-sti.edu.ph',
      revokedSessions: 3,
    }).lines.join('\n');

    expect(cleared).not.toContain('Nothing was written.');
  });

  it('points the unbound case at the password rather than at itself', () => {
    // An office that is locked out and turns out never to have bound a device is in a different
    // incident, and a report that ends at "nothing to remove" sends them looking for this command again.
    expect(
      describeTotpResetOutcome({ kind: 'not_bound', email: 'a@rh-sti.edu.ph' }).lines.join('\n'),
    ).toContain('the password is the thing to check');
  });

  it('tells the operator to copy the address from the list it just printed', () => {
    expect(describeTotpResetOutcome({ kind: 'unknown_email' }).lines.join('\n')).toContain(
      'The list above shows every administrator account',
    );
  });

  it('keeps a student account out of this command and says where that student is helped', () => {
    const text = describeTotpResetOutcome({ kind: 'not_an_administrator' }).lines.join('\n');
    expect(text).toContain('Account Management');
    expect(text).toContain('applications and its card are untouched');
  });
});

describe('the list printed before anything is asked', () => {
  it('says so when the database has no administrator at all', () => {
    expect(describeAdministratorBindings([])).toEqual([
      'This database has no administrator account.',
    ]);
  });

  it('counts the accounts and agrees with itself on one', () => {
    const one = describeAdministratorBindings([
      {
        id: 'u-1',
        email: 'a@rh-sti.edu.ph',
        fullName: 'A Registrar',
        bound: true,
        boundAt: new Date('2026-11-24T08:30:00.000Z'),
      },
    ]);

    expect(one[0]).toBe('1 administrator account:');
    expect(one).toHaveLength(2);
  });

  it('shows which accounts hold a device and which do not', () => {
    const lines = describeAdministratorBindings([
      {
        id: 'u-1',
        email: 'a@rh-sti.edu.ph',
        fullName: 'A Registrar',
        bound: true,
        boundAt: new Date('2026-11-24T08:30:00.000Z'),
      },
      {
        id: 'u-2',
        email: 'b@rh-sti.edu.ph',
        fullName: 'B Registrar',
        bound: false,
        boundAt: null,
      },
    ]);

    expect(lines.join('\n')).toContain('a@rh-sti.edu.ph · A Registrar · device bound 2026-11-24');
    expect(lines.join('\n')).toContain('b@rh-sti.edu.ph · B Registrar · no device');
  });

  it('reads a date the driver hands back as text', () => {
    // pg returns a Date; a pool configured differently, or an older row read through a raw query,
    // brings a string. The operator is being asked to compare this against their own screen.
    const lines = describeAdministratorBindings([
      {
        id: 'u-1',
        email: 'a@rh-sti.edu.ph',
        fullName: 'A Registrar',
        bound: true,
        boundAt: '2026-11-24T08:30:00.000Z',
      },
    ]);
    expect(lines[1]).toContain('device bound 2026-11-24');
  });

  it('admits it cannot read a value instead of printing NaN', () => {
    const lines = describeAdministratorBindings([
      {
        id: 'u-1',
        email: 'a@rh-sti.edu.ph',
        fullName: 'A Registrar',
        bound: true,
        boundAt: 'not a date',
      },
    ]);
    expect(lines.join('\n')).toContain('(date unreadable)');
    expect(lines.join('\n')).not.toContain('NaN');
  });

  it('has no field a key could be carried in', () => {
    // Not a behaviour test: this shape is the reason the terminal cannot print a secret. A future
    // `totpSecret` on it would put a live second factor into the scrollback of a support call.
    const start = mechanism.indexOf('export type AdministratorBinding');
    const shape = mechanism.slice(start, mechanism.indexOf('};', start));

    expect(start).toBeGreaterThan(0);
    expect(shape).toContain('boundAt');
    expect(shape.toLowerCase()).not.toContain('secret');
  });
});

describe('the command as written', () => {
  it('reads the list without the column that holds the key', () => {
    const listing = bodyOf(mechanism, 'export async function listAdministratorBindings');
    expect(listing).toContain("'totp_enabled_at'");
    expect(listing).not.toContain('totp_secret');
  });

  it('clears both columns together, which is the state the database accepts', () => {
    // `users_totp_binding_coherent` refuses half a binding, so an update that nulled one column would
    // fail at write time and leave the office locked out with a stack trace instead of a sentence.
    expect(mechanism).toContain('totp_secret: null, totp_enabled_at: null');
  });

  it('closes the sessions in the same transaction that removes the binding', () => {
    const clear = bodyOf(mechanism, 'export async function clearAdministratorTotp');
    expect(clear).toContain('db.transaction(');
    expect(clear.indexOf('totp_secret: null')).toBeLessThan(clear.indexOf("trx('refresh_tokens')"));
    expect(clear.indexOf('db.transaction(')).toBeLessThan(clear.indexOf('totp_secret: null'));
  });

  it('names the target and prints the list before it asks for the address', () => {
    const run = bodyOf(cli, 'export async function runTotpReset');
    const asked = [...run.matchAll(/await io\.ask\(([^)]*)\)/g)].map((m) => String(m[1]));

    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain('database name');
    expect(asked[1]).toContain('email');
    expect(run.indexOf('describeAdministratorBindings')).toBeLessThan(run.indexOf('io.ask'));
  });

  it('refuses a database it cannot name, and asks nothing of a database with no administrator', () => {
    const run = bodyOf(cli, 'export async function runTotpReset');
    expect(run).toContain('Cannot confirm the target database');
    expect(run.indexOf('bindings.length === 0')).toBeLessThan(run.indexOf('!targetDatabase'));
    expect(run.indexOf('!targetDatabase')).toBeLessThan(run.indexOf('io.ask'));
  });

  it('shares the provisioning command’s rule for confirming the database', () => {
    expect(cli).toContain("from '../../modules/users/initial-admin.js'");
    expect(cli).toContain('confirmsTargetDatabase(typed, targetDatabase)');
  });

  it('asks for no code, because the case it exists for is one where nobody has one', () => {
    expect(cli).not.toContain('askHidden');
    expect(mechanism).not.toContain('verifyTotpCode');
  });

  it('stays out of the API: the second factor is not turned off by whoever holds the first', () => {
    const paths = [...routes.matchAll(/router\.(?:get|post|patch|put|delete)\('([^']+)'/g)].map(
      (m) => String(m[1]),
    );

    expect(paths.filter((p) => p.startsWith('/totp/')).sort()).toEqual([
      '/totp/disable',
      '/totp/enable',
      '/totp/setup',
      '/totp/verify',
    ]);
  });

  it('is reachable only as a named command on the server', () => {
    const pkg = JSON.parse(read('../package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['db:clear-totp']).toContain('clear-totp');
  });

  it('refuses a machine it cannot prompt, with no switch that skips the prompt', () => {
    expect(cli).toContain('NotInteractiveError');
    expect(cli).not.toContain('--yes');
    expect(cli).not.toContain('--force');
    expect(cli).not.toContain('argv.slice');
  });
});
