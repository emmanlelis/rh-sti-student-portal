import type { Express } from 'express';
import type { Knex } from 'knex';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { env } from '../src/config/env.js';
import { getKnex } from '../src/db/connection.js';
import { databaseNameFromConnectionUrl, describeError } from '../src/db/scripts/_setup.js';
import { runProvisioning } from '../src/db/scripts/provision-admin.js';
import type { PromptIo } from '../src/db/scripts/_prompt.js';
import { hashPassword } from '../src/modules/auth/password.js';
import {
  PROVISIONING_ADVISORY_LOCK_KEY,
  countAdministratorAccounts,
  parseInitialAdminRequest,
  provisionInitialAdministrator,
  type InitialAdminOutcome,
} from '../src/modules/users/initial-admin.js';
import { createUsersRepository } from '../src/modules/users/repository.js';
import { sqlErrorCode, testKnex, uniqueEmail } from './support/db.js';
import { assertTestDatabaseForLocks, waitForBlockedBackends } from './support/lock-gate.js';
import {
  API,
  PASSWORD as FIXTURE_PASSWORD,
  makeLiveApp,
  registerStudent,
} from './support/live-app.js';

/**
 * Provisioning the first administrator, against PostgreSQL.
 *
 * The unit tier (`backend/test/initial-admin.test.ts`) covers everything that is decidable
 * without a server: the validation rules, the sentences, the masking of a typed character. What
 * lives here is the part a fake cannot answer, which happens to be the entire point of the
 * feature - that the door really closes. Whether two operators at two terminals get one
 * administrator or two is a fact about `READ COMMITTED` and `pg_advisory_xact_lock`, not about
 * this module's control flow, and whether a refused write leaves a row behind is a fact about
 * PostgreSQL aborting the transaction.
 *
 * So each test below asks the database, not the function: it provisions, then reads the `users`
 * table, then signs in through `POST /api/v1/auth/login`, which is the only judgement of
 * "that account works" that the school will eventually make anyway.
 *
 * Two properties of the harness make this file safe to write at all. `resetTestData` truncates
 * `users` before every test, which is the precondition the guard needs - each test starts from a
 * genuinely un-provisioned database - and `assertTestDatabaseForLocks` in `beforeAll` refuses to
 * run this suite against anything but the two named test databases, because a suite that holds
 * locks open on purpose and writes administrator rows has no business touching `rh_sti_id`.
 */

/**
 * The secret a test types into the fake terminal. It exists only inside this database, which the
 * harness empties before every test, and is never a credential for anything deployed - the
 * mechanism reads its password from a terminal, so there is no value here for a deployment to
 * reuse by accident.
 */
const TYPED_PASSWORD = 'the-password-typed-at-the-terminal';

/** What `support/live-app.ts` signs every other fixture in with, used here as a negative control. */
const TYPED_NAME = 'Ana R. Dela Cruz';

let app: Express;
let targetDatabase: string | null;

beforeAll(async () => {
  app = makeLiveApp();

  // The pool the mechanism writes through, checked rather than assumed.
  const name = await assertTestDatabaseForLocks(getKnex());

  // The same check from the other side: the name the CLI prints for the operator to confirm has
  // to be the name PostgreSQL reports for the connection the write goes down. If these two ever
  // disagree, the deliberate-friction prompt is confirming some database other than the one being
  // written to, which is the failure this whole feature is trying not to have.
  targetDatabase = databaseNameFromConnectionUrl(env.DATABASE_URL);
  if (targetDatabase !== name) {
    throw new Error(
      `The connection string says "${targetDatabase}" and the server says "${name}". Refusing to provision against either.`,
    );
  }
});

type UsersDbRow = {
  id: string;
  email: string;
  password_hash: string;
  role: string;
  full_name: string;
  is_active: boolean;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
};

function rowByEmail(email: string): Promise<UsersDbRow | undefined> {
  return testKnex('users').where({ email }).first<UsersDbRow>();
}

function signIn(email: string, password: string) {
  return request(app).post(`${API}/auth/login`).send({ email, password });
}

/** Signs in and carries the token to an administrator-only route. */
async function signInThen(email: string, password: string, path: string) {
  const session = await signIn(email, password);
  const get = await request(app)
    .get(path)
    .set('Authorization', `Bearer ${String(session.body.accessToken)}`);
  return { session, get };
}

/** A request the way the CLI would make it: answers in the order the prompts come. */
function scriptedIo(answers: readonly string[]): {
  io: PromptIo;
  said: string[];
  asked: { label: string; hidden: boolean; answer: string }[];
} {
  const said: string[] = [];
  const asked: { label: string; hidden: boolean; answer: string }[] = [];
  let next = 0;

  const take = (label: string, hidden: boolean): Promise<string> => {
    const answer = answers[next];
    next += 1;
    if (answer === undefined) {
      throw new Error(
        `The CLI asked "${label}" with no scripted answer left. It should have refused before reaching that prompt.`,
      );
    }
    asked.push({ label, hidden, answer });
    return Promise.resolve(answer);
  };

  const io: PromptIo = {
    say: (line) => {
      said.push(line);
    },
    ask: (label) => take(label, false),
    askHidden: (label) => take(label, true),
    close: () => {},
  };

  return { io, said, asked };
}

/** The operator's whole session, so a test can assert on both the exit code and the transcript. */
async function runCli(answers: readonly string[], db: Knex = getKnex()) {
  const { io, said, asked } = scriptedIo(answers);
  const exitCode = await runProvisioning(db, io, target());
  return { exitCode, said, asked, transcript: said.join('\n') };
}

/** `beforeAll` proved this is one of the two permitted test databases. */
function target(): string {
  if (!targetDatabase)
    throw new Error('DATABASE_URL did not name a database for the CLI to confirm.');
  return targetDatabase;
}

/**
 * A transaction on the harness's pool that holds the provisioning advisory lock, so a racing run
 * is measurably queued behind it rather than merely unlucky.
 *
 * `insertAdministrator` writes the rival row through `createUsersRepository`, which is what the
 * mechanism itself uses: the question this answers is what provisioning does about *another
 * provisioning run*, so the rival has to be a real one and not a shape guessed at in SQL.
 */
async function gateProvisioningLock() {
  const trx = await testKnex.transaction();
  const probe = await trx.raw<{ rows: { locked: null; pid: string | number }[] }>(
    'SELECT pg_advisory_xact_lock(?) AS locked, pg_backend_pid() AS pid',
    [PROVISIONING_ADVISORY_LOCK_KEY],
  );
  const pid = Number(probe.rows[0]?.pid);
  if (!Number.isFinite(pid)) {
    await trx.rollback();
    throw new Error(
      'PostgreSQL did not report the process id of the transaction that holds the lock.',
    );
  }
  let released = false;

  const finish = async (how: 'commit' | 'rollback') => {
    if (released) return;
    released = true;
    if (how === 'commit') await trx.commit();
    else await trx.rollback();
  };

  return {
    pid,
    async insertAdministrator(email: string) {
      await createUsersRepository(trx).insert({
        email,
        passwordHash: await hashPassword(FIXTURE_PASSWORD),
        role: 'admin',
        fullName: 'Rival Operator',
      });
    },
    commit: () => finish('commit'),
    rollback: () => finish('rollback'),
  };
}

async function userRowCount(): Promise<number> {
  const probe = await testKnex.raw<{ rows: { n: string }[] }>('SELECT count(*) AS n FROM users');
  return Number(probe.rows[0]?.n);
}

/** Every column of a login except its digest, so an unchanged row can be compared without a
 *  failure message printing a password hash into the test report. */
async function loginSurface(email: string): Promise<Record<string, unknown> | undefined> {
  const row = await testKnex('users')
    .where({ email })
    .select(
      'id',
      'email',
      'role',
      'full_name',
      'is_active',
      'last_login_at',
      'created_at',
      'updated_at',
      'deleted_at',
    )
    .first<Record<string, unknown>>();
  return row;
}

async function digestFingerprint(email: string): Promise<string | null> {
  const probe = await testKnex.raw<{ rows: { f: string | null }[] }>(
    'SELECT md5(password_hash) AS f FROM users WHERE email = ?',
    [email],
  );
  return probe.rows[0]?.f ?? null;
}

describe('what provisioning writes', () => {
  it('creates an administrator the real sign-in and the real role guard accept', async () => {
    const parsed = parseInitialAdminRequest({
      email: 'Registrar.Office@RH-STI.edu.ph',
      password: TYPED_PASSWORD,
      confirmPassword: TYPED_PASSWORD,
      fullName: `   ${TYPED_NAME}   `,
    });
    if (!parsed.ok) {
      throw new Error(`A good request was refused: ${JSON.stringify(parsed.errors)}`);
    }
    const email = parsed.request.email;
    expect(email).toBe('registrar.office@rh-sti.edu.ph');
    expect(await countAdministratorAccounts(getKnex())).toBe(0);

    const outcome = await provisionInitialAdministrator(getKnex(), parsed.request);
    if (outcome.kind !== 'provisioned') {
      throw new Error(
        `Provisioning answered "${outcome.kind}" to the first request of a clean database.`,
      );
    }
    expect(outcome.user.role).toBe('admin');
    expect(outcome.user.isActive).toBe(true);
    expect(outcome.user.fullName).toBe(TYPED_NAME);

    const row = await rowByEmail(email);
    expect(row?.role).toBe('admin');
    expect(row?.is_active).toBe(true);
    expect(row?.deleted_at).toBeNull();
    expect(row?.last_login_at).toBeNull();
    // The shared hashing module is the only thing that could have written this column.
    expect(row?.password_hash.startsWith('$argon2id$')).toBe(true);

    const session = await signIn(email, TYPED_PASSWORD);
    expect(session.status).toBe(200);
    expect(session.body.user).toMatchObject({
      role: 'admin',
      email,
      isActive: true,
      fullName: TYPED_NAME,
    });

    // The password every other fixture in this suite signs in with does not open this account,
    // which is what proves the digest came from the typed secret rather than from a seeded row.
    expect((await signIn(email, FIXTURE_PASSWORD)).status).toBe(401);

    // The role on the row is the role the middleware reads back out of the database.
    const roster = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${String(session.body.accessToken)}`);
    expect(roster.status).toBe(200);

    // And sign-in treated it as an ordinary account: the column the auth path writes is written.
    expect((await rowByEmail(email))?.last_login_at).toBeInstanceOf(Date);
  });

  it('writes, from the terminal, the row the operator answered with', async () => {
    const email = uniqueEmail('registrar');
    const { exitCode, asked, transcript } = await runCli([
      target(),
      TYPED_NAME,
      email,
      TYPED_PASSWORD,
      TYPED_PASSWORD,
    ]);

    expect(exitCode).toBe(0);
    // Five questions, and the two that carry a secret are the two asked with the screen masked.
    expect(asked.map((entry) => entry.hidden)).toEqual([false, false, false, true, true]);
    expect(asked[3]?.label).toContain('at least 10');
    expect(asked[4]?.label).toBe('Repeat it: ');

    expect(await loginSurface(email)).toMatchObject({
      email,
      full_name: TYPED_NAME,
      role: 'admin',
      is_active: true,
    });
    expect((await signIn(email, TYPED_PASSWORD)).status).toBe(200);

    // What is left on the operator's screen, and therefore in their scrollback and any capture of
    // it. The account is confirmed by what a colleague needs to sign in, and by nothing else.
    expect(transcript).toContain(`Database: ${target()}`);
    expect(transcript).toContain(email);
    expect(transcript).not.toContain(TYPED_PASSWORD);
    expect(transcript).not.toContain('$argon2');
    // The connection string is the one value in this process that carries the database password,
    // and only the name of the database ever reaches the terminal.
    expect(transcript).not.toContain('postgres://');
    if (env.DATABASE_URL) expect(transcript).not.toContain(env.DATABASE_URL);
  });

  it('writes nothing when the name typed is not the database it is connected to', async () => {
    // The mistake the confirmation exists for: the development connection string is in the
    // environment, the operator means the school's database, and they answer with the wrong name.
    const { exitCode, asked, transcript } = await runCli(['rh_sti_id']);

    expect(exitCode).toBe(1);
    // One question and no further: not a single credential was ever asked for, so none was ever
    // at risk of reaching a shell history or a terminal log.
    expect(asked).toHaveLength(1);
    expect(await userRowCount()).toBe(0);
    expect(await countAdministratorAccounts(getKnex())).toBe(0);
    expect(transcript).toContain('Nothing was written.');
  });

  it('refuses a password the shared rule refuses and quotes nothing that was typed', async () => {
    const email = uniqueEmail('registrar');
    const tooShort = 'abcd1234';
    const { exitCode, asked, transcript } = await runCli([
      target(),
      TYPED_NAME,
      email,
      tooShort,
      tooShort,
    ]);

    expect(exitCode).toBe(1);
    expect(asked).toHaveLength(5);
    expect(await userRowCount()).toBe(0);
    // The refusal names the field and the rule, and quotes nothing the operator typed - not the
    // password, and not even the address, which the field name already identifies well enough.
    expect(transcript).toContain('password: Use at least 10 characters.');
    expect(transcript).not.toContain(tooShort);
    expect(transcript).not.toContain(email);
    expect(transcript).toContain('Nothing was written.');
  });
});

describe('the door closes behind the first administrator', () => {
  it('refuses a second administrator and leaves the first row untouched', async () => {
    const first = {
      email: uniqueEmail('first'),
      password: TYPED_PASSWORD,
      fullName: 'First Registrar',
    };
    expect((await provisionInitialAdministrator(getKnex(), first)).kind).toBe('provisioned');

    const surface = await loginSurface(first.email);
    const digest = await digestFingerprint(first.email);
    expect(await countAdministratorAccounts(getKnex())).toBe(1);

    const second = {
      email: uniqueEmail('second'),
      password: 'another-long-passphrase-typed-twice',
      fullName: 'Second Registrar',
    };
    expect(await provisionInitialAdministrator(getKnex(), second)).toEqual({
      kind: 'already_provisioned',
      administratorCount: 1,
    });

    expect(await countAdministratorAccounts(getKnex())).toBe(1);
    expect(await userRowCount()).toBe(1);
    // Not renamed, not re-pointed at the second request, not written a second time.
    expect(await loginSurface(first.email)).toEqual(surface);
    expect(await digestFingerprint(first.email)).toBe(digest);
    expect(await loginSurface(second.email)).toBeUndefined();
  });

  it('refuses on the command line before it asks for a password', async () => {
    await provisionInitialAdministrator(getKnex(), {
      email: uniqueEmail('first'),
      password: TYPED_PASSWORD,
      fullName: 'First Registrar',
    });

    // Nothing scripted: the fake terminal throws the moment the CLI asks anything, so a clean run
    // of `runCli([])` is the proof that this database never got as far as a prompt.
    const { exitCode, asked, transcript } = await runCli([]);

    expect(exitCode).toBe(1);
    expect(asked).toEqual([]);
    expect(transcript).toContain('provisioning is closed');
    expect(transcript).toContain('Nothing was written.');
    expect(await userRowCount()).toBe(1);
  });

  it('counts an administrator every read surface no longer shows', async () => {
    const details = {
      email: uniqueEmail('retired'),
      password: TYPED_PASSWORD,
      fullName: 'Retired Registrar',
    };
    const outcome = await provisionInitialAdministrator(getKnex(), details);
    if (outcome.kind !== 'provisioned') throw new Error(`Provisioning refused: ${outcome.kind}`);

    // Written by hand because nothing in this system ever writes it: Account Management deletes
    // student accounts, and an administrator's row cannot be removed through the API at all. The
    // column and the unique constraint that covers such rows are real, and so is the question -
    // does a database whose administrator has been removed become un-provisioned again?
    await testKnex('users').where({ id: outcome.user.id }).update({ deleted_at: new Date() });

    // Every read surface agrees the account is gone...
    const users = createUsersRepository(getKnex());
    expect(await users.findByEmail(details.email)).toBeNull();
    expect(await users.findById(outcome.user.id)).toBeNull();
    expect((await signIn(details.email, TYPED_PASSWORD)).status).toBe(401);

    // ...and the guard disagrees, deliberately.
    expect(await countAdministratorAccounts(getKnex())).toBe(1);
    expect(
      await provisionInitialAdministrator(getKnex(), {
        email: uniqueEmail('opportunistic'),
        password: TYPED_PASSWORD,
        fullName: 'Whoever Types Next',
      }),
    ).toEqual({ kind: 'already_provisioned', administratorCount: 1 });

    const row = await loginSurface(details.email);
    expect(row?.deleted_at).toBeInstanceOf(Date);
    expect(row?.full_name).toBe(details.fullName);
    expect(await userRowCount()).toBe(1);
  });

  it('will not re-claim the address of an account the roster no longer shows', async () => {
    // A student's address, not an administrator's: with an administrator already on the table the
    // count guard answers first, and this test is about the refusal underneath it. The row is
    // soft-deleted by hand because nothing in this system ever sets `users.deleted_at` - Account
    // Management removes student accounts outright - while `users_email_unique` covers such rows
    // for exactly the reason tested here.
    const student = await registerStudent(app);
    await testKnex('users').where({ id: student.userId }).update({ deleted_at: new Date() });

    const surface = await loginSurface(student.email);
    const digest = await digestFingerprint(student.email);

    // The readable lookup finds nobody, so this refusal can only have come from the constraint.
    expect(await createUsersRepository(getKnex()).findByEmail(student.email)).toBeNull();

    expect(
      await provisionInitialAdministrator(getKnex(), {
        email: student.email,
        password: 'a-brand-new-secret-passphrase',
        fullName: 'The New Holder',
      }),
    ).toEqual({ kind: 'email_taken' });

    // PostgreSQL aborts the transaction, so the address stays claimed and its owner stays exactly
    // as they were: not promoted, not reactivated, and not written with the password just typed.
    expect(await userRowCount()).toBe(1);
    expect(await countAdministratorAccounts(getKnex())).toBe(0);
    expect(await loginSurface(student.email)).toEqual(surface);
    expect(await digestFingerprint(student.email)).toBe(digest);
  });
});

describe('provisioning beside a roster', () => {
  it('changes no student row, no account status and no password', async () => {
    const students = [await registerStudent(app), await registerStudent(app)];

    const surfaces = await Promise.all(students.map((s) => loginSurface(s.email)));
    const digests = await Promise.all(students.map((s) => digestFingerprint(s.email)));
    const accounts = await testKnex('student_accounts').select('*').orderBy('id');
    const people = await testKnex('students').select('*').orderBy('id');

    expect(
      (
        await provisionInitialAdministrator(getKnex(), {
          email: uniqueEmail('registrar'),
          password: TYPED_PASSWORD,
          fullName: TYPED_NAME,
        })
      ).kind,
    ).toBe('provisioned');

    // The three tables a registration writes, compared as a whole. Provisioning adds one row to
    // `users` and has no other effect on anything.
    expect(await Promise.all(students.map((s) => loginSurface(s.email)))).toEqual(surfaces);
    expect(await Promise.all(students.map((s) => digestFingerprint(s.email)))).toEqual(digests);
    expect(await testKnex('student_accounts').select('*').orderBy('id')).toEqual(accounts);
    expect(await testKnex('students').select('*').orderBy('id')).toEqual(people);

    expect(await userRowCount()).toBe(3);
    expect(await countAdministratorAccounts(getKnex())).toBe(1);

    // Two accounts the roster still describes the same way: same password, still students, still
    // shut out of the administrator's screen.
    for (const student of students) {
      const { session, get } = await signInThen(student.email, FIXTURE_PASSWORD, `${API}/students`);
      expect(session.status).toBe(200);
      expect(session.body.user).toMatchObject({ role: 'student' });
      expect(get.status).toBe(403);
    }
  });

  it('refuses a student address instead of promoting the student behind it', async () => {
    const student = await registerStudent(app);
    const surface = await loginSurface(student.email);
    const digest = await digestFingerprint(student.email);

    expect(
      await provisionInitialAdministrator(getKnex(), {
        email: student.email,
        password: TYPED_PASSWORD,
        fullName: 'Not A Promotion',
      }),
    ).toEqual({ kind: 'email_taken' });

    expect(await loginSurface(student.email)).toEqual(surface);
    expect(await digestFingerprint(student.email)).toBe(digest);
    expect(await countAdministratorAccounts(getKnex())).toBe(0);
    expect(await userRowCount()).toBe(1);

    // Still the student's own password, still the student's own role.
    const { session, get } = await signInThen(student.email, FIXTURE_PASSWORD, `${API}/students`);
    expect(session.status).toBe(200);
    expect(session.body.user).toMatchObject({ role: 'student' });
    expect(get.status).toBe(403);
  });
});

describe('what only PostgreSQL can answer', () => {
  it('gives two operators at once exactly one administrator', async () => {
    const [one, two] = await Promise.all([
      provisionInitialAdministrator(getKnex(), {
        email: uniqueEmail('operator.one'),
        password: TYPED_PASSWORD,
        fullName: 'Operator One',
      }),
      provisionInitialAdministrator(getKnex(), {
        email: uniqueEmail('operator.two'),
        password: TYPED_PASSWORD,
        fullName: 'Operator Two',
      }),
    ]);

    expect([one.kind, two.kind].sort()).toEqual(['already_provisioned', 'provisioned']);
    expect(await countAdministratorAccounts(getKnex())).toBe(1);
    expect(await userRowCount()).toBe(1);
  });

  it('closes the door on a rival that committed while this run waited for the lock', async () => {
    const gate = await gateProvisioningLock();
    const rivalEmail = uniqueEmail('rival');
    const mine = {
      email: uniqueEmail('mine'),
      password: TYPED_PASSWORD,
      fullName: 'This Operator',
    };

    let inflight: Promise<InitialAdminOutcome> | undefined;

    try {
      await gate.insertAdministrator(rivalEmail);
      inflight = provisionInitialAdministrator(getKnex(), mine);

      // The overlap is asserted, not hoped at. Without a backend measurably queued on the
      // advisory lock, this test would pass against a database that never saw two writers at all.
      await waitForBlockedBackends(gate.pid, 1, '%pg_advisory_xact_lock%');
      await gate.commit();

      expect(await inflight).toEqual({ kind: 'already_provisioned', administratorCount: 1 });
      expect(await userRowCount()).toBe(1);
      expect(await loginSurface(rivalEmail)).toBeDefined();
      expect(await loginSurface(mine.email)).toBeUndefined();
    } finally {
      await gate.rollback();
      // And let the waiting run finish before the harness truncates for the next test. A
      // provisioning transaction abandoned here wakes up a moment later and commits an
      // administrator into somebody else's clean database.
      await inflight;
    }
  });

  it('does not close the door on an administrator nobody committed', async () => {
    const gate = await gateProvisioningLock();
    const rivalEmail = uniqueEmail('aborted');
    const mine = {
      email: uniqueEmail('mine'),
      password: TYPED_PASSWORD,
      fullName: 'This Operator',
    };

    let inflight: Promise<InitialAdminOutcome> | undefined;

    try {
      await gate.insertAdministrator(rivalEmail);
      inflight = provisionInitialAdministrator(getKnex(), mine);
      await waitForBlockedBackends(gate.pid, 1, '%pg_advisory_xact_lock%');
      await gate.rollback();

      // The guard reads committed state, so a rival that went away leaves the door open - and the
      // run that waited for it goes on to write the only administrator there is.
      expect(await inflight).toMatchObject({ kind: 'provisioned' });
      expect(await countAdministratorAccounts(getKnex())).toBe(1);
      expect(await userRowCount()).toBe(1);
      expect(await loginSurface(rivalEmail)).toBeUndefined();
      expect(await loginSurface(mine.email)).toBeDefined();
    } finally {
      await gate.rollback();
      await inflight;
    }
  });

  it('leaves nothing behind when the database itself refuses the row', async () => {
    // A request that clears every check the CLI makes and meets the schema on the way in: the
    // whitespace-only name is refused by `users_full_name_present`, the constraint that stands
    // behind the application's rules rather than in front of them.
    const details = { email: uniqueEmail('blank'), password: TYPED_PASSWORD, fullName: '   ' };

    const error = await provisionInitialAdministrator(getKnex(), details).then(
      (outcome) => {
        throw new Error(
          `Expected the CHECK to refuse the row; provisioning said "${outcome.kind}".`,
        );
      },
      (caught: unknown) => caught,
    );

    expect(sqlErrorCode(error)).toBe('23514');
    expect(await userRowCount()).toBe(0);
    expect(await countAdministratorAccounts(getKnex())).toBe(0);

    // What the error is, and what the CLI's catch hands to pino. Neither carries anything about the
    // password: the statement reaches the error as `$1, $2, $3, $4` and the digest stays in the
    // driver's parameter list. That is a property of a parameterised insert rather than of care
    // taken here, so it is pinned - an author who built the SQL by hand would move the digest into
    // the message, and from the message into the log, and nothing else in this file would notice.
    const text = String(error);
    const logged = JSON.stringify(describeError(error));
    expect(text).toContain('users_full_name_present');
    for (const line of [text, logged]) {
      expect(line).not.toContain(TYPED_PASSWORD);
      expect(line).not.toContain('$argon2id$');
    }

    // A failed attempt does not wedge the deployment: the advisory lock went with the rollback,
    // and provisioning still has its one shot.
    expect(
      (await provisionInitialAdministrator(getKnex(), { ...details, fullName: 'A Real Name' }))
        .kind,
    ).toBe('provisioned');
    expect(await countAdministratorAccounts(getKnex())).toBe(1);
  });
});
