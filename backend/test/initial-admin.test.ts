import { readFileSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { PASSWORD_MIN_LENGTH, PASSWORD_MIN_MESSAGE } from '@rh-sti/shared';

import { databaseNameFromConnectionUrl } from '../src/db/scripts/_setup.js';
import { createPromptIo, maskTypedEcho } from '../src/db/scripts/_prompt.js';
import {
  PASSWORD_RULE_HINT,
  confirmsTargetDatabase,
  describeInitialAdminOutcome,
  describeProvisioningState,
  parseInitialAdminRequest,
} from '../src/modules/users/initial-admin.js';

/**
 * The parts of provisioning that decide something without touching a database: what counts as a
 * valid request, what the operator is told, what the screen shows while a password is typed, and
 * what the printed lines are allowed to contain.
 *
 * The refusals that need PostgreSQL - an administrator already exists, the email is taken, two
 * operators at once - live in `backend/test-integration/initial-admin-integration.test.ts`,
 * because on a fake those assertions would only be testing the fake.
 */

const PASSWORD = 'a-long-only-passphrase';

const VALID = {
  email: 'Registrar@RH-STI.edu.ph',
  password: PASSWORD,
  confirmPassword: PASSWORD,
  fullName: '  Rosa M. Clavano  ',
};

const USER = {
  id: '3f2a1b04-0000-4000-8000-000000000001',
  email: 'registrar@rh-sti.edu.ph',
  passwordHash:
    '$argon2id$v=19$m=65536,t=3,p=4$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  role: 'admin' as const,
  isMasterAdmin: false,
  fullName: 'Rosa M. Clavano',
  isActive: true,
  lastLoginAt: null,
  createdAt: new Date('2026-11-19T01:00:00Z'),
  // A freshly provisioned account has no device: enrollment happens from inside the first sign-in.
  totpEnabled: false,
};

const issuesOf = (raw: typeof VALID): string => {
  const parsed = parseInitialAdminRequest(raw);
  return parsed.ok
    ? ''
    : parsed.errors.map((issue) => `${issue.path}: ${issue.message}`).join(' | ');
};

describe('the request the operator types', () => {
  it('accepts a valid request and normalises it', () => {
    const parsed = parseInitialAdminRequest(VALID);
    if (!parsed.ok) throw new Error(issuesOf(VALID));

    // Lowercased because `users_email_normalized` says so, and trimmed because a name with
    // padding would be printed with it on every screen that shows who provisioned what.
    expect(parsed.request).toEqual({
      email: 'registrar@rh-sti.edu.ph',
      password: PASSWORD,
      fullName: 'Rosa M. Clavano',
    });
  });

  it('carries no role, so the caller cannot aim the command at another one', () => {
    const parsed = parseInitialAdminRequest(VALID);
    if (!parsed.ok) throw new Error(issuesOf(VALID));
    expect(Object.keys(parsed.request).sort()).toEqual(['email', 'fullName', 'password']);
  });

  it('does not trim the password', () => {
    const withSpaces = { ...VALID, password: ` ${PASSWORD} `, confirmPassword: ` ${PASSWORD} ` };
    const parsed = parseInitialAdminRequest(withSpaces);
    if (!parsed.ok) throw new Error(issuesOf(withSpaces));
    expect(parsed.request.password).toBe(` ${PASSWORD} `);
  });

  it('refuses a password shorter than the sign-up rule', () => {
    expect(issuesOf({ ...VALID, password: 'short', confirmPassword: 'short' })).toContain(
      PASSWORD_MIN_MESSAGE,
    );
    expect(PASSWORD_MIN_LENGTH).toBe(10);
  });

  it('refuses the two typed passwords that do not agree, on the confirming field', () => {
    expect(issuesOf({ ...VALID, confirmPassword: 'another-long-passphrase' })).toContain(
      'confirmPassword: The two passwords do not match.',
    );
  });

  it('refuses an address that is not an address', () => {
    expect(issuesOf({ ...VALID, email: 'registrar at rh-sti' })).toContain('email:');
  });

  it('refuses a name that is blank or longer than the column allows', () => {
    expect(issuesOf({ ...VALID, fullName: '   ' })).toContain('fullName:');
    expect(issuesOf({ ...VALID, fullName: 'x'.repeat(81) })).toContain('fullName:');
  });

  it('quotes nothing the operator typed back at them', () => {
    // The field that usually fails is the password, and an issue message that repeats it is a
    // secret in the scrollback, in the log and in whatever the operator pastes to a colleague.
    const failures = [
      issuesOf({
        ...VALID,
        password: 'Sup3rSecretPassphrase!',
        confirmPassword: 'no-match-at-all-x',
      }),
      issuesOf({ ...VALID, email: 'not-an-address-at-all.example' }),
      issuesOf({ ...VALID, fullName: 'x'.repeat(200) }),
    ];

    for (const line of failures) {
      expect(line).not.toContain('Sup3rSecretPassphrase!');
      expect(line).not.toContain('not-an-address-at-all.example');
      expect(line).not.toContain('x'.repeat(50));
    }
    expect(PASSWORD_RULE_HINT).toBe(PASSWORD_MIN_MESSAGE);
  });
});

describe('what the command prints', () => {
  it('confirms a provisioned administrator by id, email and name', () => {
    const report = describeInitialAdminOutcome({ kind: 'provisioned', user: USER });
    expect(report.exitCode).toBe(0);
    const printed = report.lines.join('\n');
    expect(printed).toContain(USER.id);
    expect(printed).toContain(USER.email);
    expect(printed).toContain(USER.fullName);
  });

  it('prints neither the password nor its digest', () => {
    const printed = describeInitialAdminOutcome({ kind: 'provisioned', user: USER }).lines.join(
      '\n',
    );
    expect(printed).not.toContain(PASSWORD);
    expect(printed).not.toContain(USER.passwordHash);
    expect(printed).not.toContain('argon2');
  });

  it('closes provisioning once an administrator exists, and says the door is closed', () => {
    const one = describeInitialAdminOutcome({ kind: 'already_provisioned', administratorCount: 1 });
    const three = describeInitialAdminOutcome({
      kind: 'already_provisioned',
      administratorCount: 3,
    });

    expect(one.exitCode).toBe(1);
    expect(one.lines.join('\n')).toContain('already has 1 administrator account.');
    expect(three.lines.join('\n')).toContain('already has 3 administrator accounts.');
    for (const report of [one, three]) {
      expect(report.lines.join('\n')).toContain(
        'No account was created, promoted, reset, reactivated or renamed.',
      );
    }
  });

  it('refuses a taken email without touching the account that holds it', () => {
    const report = describeInitialAdminOutcome({ kind: 'email_taken' });
    expect(report.exitCode).toBe(1);
    expect(report.lines.join('\n')).toContain(
      'The existing account was not promoted, reset or reactivated.',
    );
  });

  it('states, on every outcome, whether the database was written to', () => {
    const outcomes = [
      { kind: 'provisioned' as const, user: USER },
      { kind: 'already_provisioned' as const, administratorCount: 2 },
      { kind: 'email_taken' as const },
    ];
    for (const outcome of outcomes) {
      const printed = describeInitialAdminOutcome(outcome).lines.join('\n');
      const admits = printed.includes('was provisioned') || printed.includes('Nothing was written');
      expect(admits).toBe(true);
    }
  });

  it('names the state before it asks for anything', () => {
    expect(describeProvisioningState(0)).toContain('provisioning is open');
    expect(describeProvisioningState(1)).toContain('provisioning is closed');
    expect(describeProvisioningState(2)).toContain('2 administrator accounts');
  });
});

describe('the database the command is pointed at', () => {
  it('reads the name out of the connection string and leaves the rest of it there', () => {
    expect(
      databaseNameFromConnectionUrl('postgres://rh_sti:DUMMY-PASSWORD@127.0.0.1:5432/rh_sti_id_test'),
    ).toBe('rh_sti_id_test');
  });

  it('returns nothing that could carry a credential when the string is unusable', () => {
    for (const url of [undefined, '', '   ', 'not a url', 'postgres://127.0.0.1:5432']) {
      expect(databaseNameFromConnectionUrl(url)).toBeNull();
    }
  });

  it('accepts the typed confirmation only for the database it is connected to', () => {
    expect(confirmsTargetDatabase('  RH_STI_ID_Test ', 'rh_sti_id_test')).toBe(true);
    expect(confirmsTargetDatabase('rh_sti_id', 'rh_sti_id_test')).toBe(false);
    expect(confirmsTargetDatabase('rh_sti_id_test', '')).toBe(false);
    expect(confirmsTargetDatabase('rh_sti_id_test', null)).toBe(false);
  });
});

describe('what a hidden field shows while it is being typed', () => {
  it('replaces every printable character with a bullet', () => {
    expect(maskTypedEcho('hunter2')).toBe('•••••••');
    expect(maskTypedEcho('a b!c')).toBe('•••••');
    expect(maskTypedEcho('')).toBe('');
  });

  it('leaves the terminal its own traffic', () => {
    expect(maskTypedEcho('\r\n')).toBe('\r\n');
    expect(maskTypedEcho('\x1b[1D\x1b[K')).toBe('\x1b[1D\x1b[K');
    expect(maskTypedEcho('\b \b')).toBe('\b \b');
    expect(maskTypedEcho('\t')).toBe('\t');
  });
});

/**
 * A terminal the test can type into: a readable the keystrokes go in through, and a writable
 * that records every byte the prompt put on the screen. `setRawMode` and `isTTY` are what make
 * readline treat the pair as a real terminal, which is the only way to see what the operator
 * would actually have read off their own screen.
 */
function fakeTerminal(): {
  input: PassThrough;
  output: Writable;
  onScreen: () => string;
} {
  const written: string[] = [];

  const output = new Writable({
    decodeStrings: false,
    write(chunk: string | Buffer, _encoding, callback) {
      written.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      callback();
    },
  }) as Writable & { isTTY: boolean; columns: number };
  output.isTTY = true;
  output.columns = 80;

  const input = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode(mode: boolean): unknown;
  };
  input.isTTY = true;
  input.setRawMode = (mode: boolean) => mode;

  return { input, output, onScreen: () => written.join('') };
}

describe('the prompt pair, typed into a fake terminal', () => {
  it('hands back the password whole while the screen shows dots', async () => {
    const term = fakeTerminal();
    const io = createPromptIo(term.input, term.output);

    const answer = io.askHidden(`Password (${PASSWORD_RULE_HINT}) `);
    term.input.write(`${PASSWORD}\n`);

    expect(await answer).toBe(PASSWORD);

    const screen = term.onScreen();
    expect(screen).toContain(`Password (${PASSWORD_RULE_HINT})`);
    expect(screen).toContain('•'.repeat(PASSWORD.length));
    expect(screen).not.toContain(PASSWORD);
    expect(screen).not.toContain(PASSWORD.slice(0, 8));
    io.close();
  });

  it('echoes a visible field as it is typed', async () => {
    const term = fakeTerminal();
    const io = createPromptIo(term.input, term.output);

    const answer = io.ask('Administrator email: ');
    term.input.write('registrar@rh-sti.edu.ph\n');

    expect(await answer).toBe('registrar@rh-sti.edu.ph');
    expect(term.onScreen()).toContain('registrar@rh-sti.edu.ph');
    expect(term.onScreen()).not.toContain('•');
    io.close();
  });

  it('keeps two hidden answers apart when the operator edits the first', async () => {
    const term = fakeTerminal();
    const io = createPromptIo(term.input, term.output);

    const first = io.askHidden('Password: ');
    term.input.write('wrong-passphrase-here\b\b\b\b\b\n');
    const typed = await first;

    const second = io.askHidden('Repeat it: ');
    term.input.write(`${PASSWORD}\n`);
    expect(await second).toBe(PASSWORD);

    // One backspace removes one character of the answer, and none of it was ever readable on
    // the screen - which is the property that matters: a mistyped password leaves no trace to
    // read back out of the terminal's scrollback.
    expect(typed).toBe('wrong-passphrase');
    expect(term.onScreen()).not.toContain('wrong-passphrase');
    expect(term.onScreen()).not.toContain(PASSWORD);
    io.close();
  });
});

/**
 * The wiring, read off the source.
 *
 * The behaviour tests above cover what the code does when it runs. These four cover what it must
 * never do at all - read a credential from somewhere else, print one it has - and those are
 * properties of the program text rather than of any one execution: a path that exists is a path
 * somebody will take at 2am during a deployment. Same reasoning as the schema contract tests,
 * applied to a command instead of a migration.
 */
describe('the command as written', () => {
  const source = (from: string) =>
    readFileSync(fileURLToPath(new URL(from, import.meta.url)), 'utf8');

  const cli = source('../src/db/scripts/provision-admin.ts');
  const terminal = source('../src/db/scripts/_prompt.ts');
  const mechanism = source('../src/modules/users/initial-admin.ts');
  const environment = source('../src/config/env.ts');

  it('reads the password from nowhere but the masked prompt', () => {
    // The two secrets come from `askHidden` and from nothing else. `ask` is the plain prompt, so
    // a field that drifted onto it would appear on the screen and stay in the scrollback.
    expect([...cli.matchAll(/io\.askHidden\(/g)]).toHaveLength(2);
    expect(cli).not.toMatch(/(password|confirmPassword)\s*=\s*await io\.ask\(/u);

    // No argument, no environment variable, no file. `process.argv[1]` is the entry-point test
    // that decides whether this file is the program being run, and is the only index it reads.
    expect(cli.match(/process\.argv\[\d+\]/gu)).toEqual(['process.argv[1]', 'process.argv[1]']);
    expect(cli).not.toMatch(/process\.env/u);
    expect(cli).not.toMatch(/readFileSync|loadEnvFile|createReadStream/u);
  });

  it('prints a database name and never a connection string', () => {
    expect(cli).not.toMatch(/console\.(log|info|warn|error)/u);
    expect(mechanism).not.toContain('DATABASE_URL');
    // The one place the CLI reads the connection string is to name the target for the operator to
    // confirm, and it hands it to the function that returns the name and throws the rest away.
    expect([...cli.matchAll(/env\.DATABASE_URL/gu)]).toHaveLength(1);
    expect(cli).toMatch(/databaseNameFromConnectionUrl\(env\.DATABASE_URL\)/u);
  });

  it('has no statement that could change an account it did not create', () => {
    // Provisioning writes one row or none. An `UPDATE` anywhere in this module would be "never
    // overwrite, reset, promote or reactivate an existing account" broken, and it is cheaper to
    // forbid in the source than to spot in a diff three years from now.
    expect(mechanism).not.toMatch(/\.(update|delete|del|increment)\(/u);
    expect(mechanism).toContain("role: 'admin'");
  });

  it('keeps the credentials out of the environment', () => {
    // The script this replaced read these three out of `backend/.env`, which is how a password
    // comes to live on a server long after the provisioning it was written for. If one returns,
    // the runbook in database/SETUP.md is describing a command that no longer exists.
    for (const key of ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'ADMIN_FULL_NAME']) {
      expect(environment).not.toContain(key);
    }
  });

  it('refuses a machine it cannot prompt, without a fallback for that refusal', () => {
    expect(terminal).toContain('NotInteractiveError');
    expect(terminal).toMatch(
      /if \(!process\.stdin\.isTTY \|\| !process\.stdout\.isTTY\) throw new NotInteractiveError\(\)/u,
    );
    // The convenience this deliberately does not have: a path that reads the password from the
    // environment, a pipe or a file when no terminal is attached. Those are how a masked prompt
    // quietly stops being masked.
    expect(terminal).not.toMatch(/process\.env|readFileSync|createReadStream|spawnSync/u);
  });
});
