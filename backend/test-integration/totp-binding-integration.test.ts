import { createHash } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { env } from '../src/config/env.js';
import { getKnex } from '../src/db/connection.js';
import { databaseNameFromConnectionUrl } from '../src/db/scripts/_setup.js';
import type { PromptIo } from '../src/db/scripts/_prompt.js';
import { runTotpReset } from '../src/db/scripts/clear-totp.js';
import { clearAdministratorTotp } from '../src/modules/users/totp-reset.js';
import { totpCodeAt } from '../src/modules/auth/totp.js';
import { sqlErrorCode, testKnex, uniqueEmail } from './support/db.js';
import { API, PASSWORD, makeLiveApp, registerStudent, seedAdmin } from './support/live-app.js';

/**
 * The administrator binding, against PostgreSQL.
 *
 * `test/totp-service.test.ts` decides who is challenged and what a spent code is worth, against a fake
 * that enforces the same rules the migration declares. This file asks the two questions a fake cannot
 * answer: whether the real columns hold what the write path puts in them, and whether the real database
 * refuses the three row states the CHECKs describe. The second one is the reason the constraints exist at
 * all - a service test passes against a fake that was written to agree with it, and only `INSERT`/`UPDATE`
 * against `users_totp_secret_base32` shows whether the SQL says what the docstring claims.
 *
 * The terminal half lives here too. `db:clear-totp` is the office's only escape from a lost phone, so the
 * proof that matters is that the binding is gone from the row, the sessions are closed in
 * `refresh_tokens`, and the key never reaches the printed transcript - the scrollback a support ticket is
 * pasted from is where a live second factor must not appear.
 *
 * No value from a bound device is ever asserted by equality: a failed `toBe` prints both sides, so the
 * stored secret is compared by digest and the transcript is checked with `includes()`, which reports only
 * the boolean.
 */

let app: Express;
let targetDatabase: string;

beforeAll(() => {
  app = makeLiveApp();

  const name = databaseNameFromConnectionUrl(env.DATABASE_URL);
  if (!name) throw new Error('The integration connection string named no database.');
  targetDatabase = name;
});

type BindingRow = { totp_secret: string | null; totp_enabled_at: Date | null };

async function bindingRow(email: string): Promise<BindingRow> {
  const row = await testKnex('users')
    .where({ email })
    .first<{ totp_secret: string | null; totp_enabled_at: Date | null }>(
      'totp_secret',
      'totp_enabled_at',
    );

  if (!row) throw new Error(`No login row for ${email} to read the binding from.`);
  return row;
}

function digestOf(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** The enrollment the office would do on screen, run against the real routes. Returns the key. */
async function bindThroughApi(accessToken: string): Promise<string> {
  const setup = await request(app)
    .post(`${API}/auth/totp/setup`)
    .set('Authorization', `Bearer ${accessToken}`)
    .send({});

  if (setup.status !== 200 || typeof setup.body.secret !== 'string') {
    throw new Error(`Enrollment was refused: ${setup.status} ${JSON.stringify(setup.body)}`);
  }

  const secret: string = setup.body.secret;
  const enable = await request(app)
    .post(`${API}/auth/totp/enable`)
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ secret, code: totpCodeAt(secret) });

  if (enable.status !== 200) {
    throw new Error(`Confirmation was refused: ${enable.status} ${JSON.stringify(enable.body)}`);
  }

  return secret;
}

/** Every session row the account has, revoked or not, oldest first. */
async function sessionsFor(email: string): Promise<{ id: string; revoked_at: Date | null }[]> {
  return testKnex('refresh_tokens')
    .join('users', 'users.id', 'refresh_tokens.user_id')
    .where('users.email', email)
    .orderBy('refresh_tokens.created_at', 'asc')
    .orderBy('refresh_tokens.id', 'asc')
    .select<{ id: string; revoked_at: Date | null }[]>(
      'refresh_tokens.id',
      'refresh_tokens.revoked_at',
    );
}

async function liveSessionsFor(email: string): Promise<{ id: string; revoked_at: Date | null }[]> {
  const rows = await sessionsFor(email);
  return rows.filter((row) => row.revoked_at === null);
}

/** The rows a call added, so a test can name one session without counting the fixture's own. */
function sessionsAdded(
  before: readonly { id: string }[],
  after: readonly { id: string; revoked_at: Date | null }[],
) {
  const prior = new Set(before.map((row) => row.id));
  return after.filter((row) => !prior.has(row.id));
}

/** A terminal that answers in order, and keeps the transcript the operator would have read. */
function scriptedIo(answers: readonly string[]) {
  const said: string[] = [];
  let next = 0;

  const take = (label: string): Promise<string> => {
    const answer = answers[next];
    next += 1;
    if (answer === undefined) throw new Error(`The CLI asked "${label}" with no answer scripted.`);
    return Promise.resolve(answer);
  };

  const io: PromptIo = {
    say: (line) => {
      said.push(line);
    },
    ask: take,
    askHidden: take,
    close: () => {},
  };

  return { io, transcript: () => said.join('\n') };
}

async function runCli(answers: readonly string[]) {
  const { io, transcript } = scriptedIo(answers);
  const exitCode = await runTotpReset(getKnex(), io, targetDatabase);
  return { exitCode, transcript };
}

describe('what the binding columns hold on a real database', () => {
  it('leaves every account that never enrolled signing in exactly as before', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    const student = await registerStudent(app);

    for (const email of [admin.email, student.email]) {
      const login = await request(app)
        .post(`${API}/auth/login`)
        .send({ email, password: PASSWORD });

      expect(login.status).toBe(200);
      expect(login.body.mfaRequired).toBeUndefined();
      expect(typeof login.body.accessToken).toBe('string');
    }

    // The migration's whole no-lockout property, read from the rows it leaves behind.
    expect(await bindingRow(admin.email)).toEqual({ totp_secret: null, totp_enabled_at: null });
    expect(await bindingRow(student.email)).toEqual({ totp_secret: null, totp_enabled_at: null });
  });

  it('stores the key the office scanned, and the moment it was confirmed', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    const secret = await bindThroughApi(admin.token);

    const stored = await bindingRow(admin.email);
    expect(digestOf(String(stored.totp_secret))).toBe(digestOf(secret));
    expect(stored.totp_enabled_at).toBeInstanceOf(Date);

    // The boolean the API is allowed to show, and nothing that resembles the key: this is the response a
    // laptop is left open with, and it is the only read surface the column has.
    const signedIn = await request(app).post(`${API}/auth/login`).send({
      email: admin.email,
      password: PASSWORD,
    });
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.mfaRequired).toBe(true);
    expect(signedIn.body.challenge).toEqual(expect.any(String));
    expect(JSON.stringify(signedIn.body)).not.toContain(secret);
  });
});

describe('the second step over HTTP', () => {
  it('opens nothing on a password alone, and refuses the ticket as a bearer token', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    await bindThroughApi(admin.token);

    const before = await sessionsFor(admin.email);

    const login = await request(app).post(`${API}/auth/login`).send({
      email: admin.email,
      password: PASSWORD,
    });

    expect(login.status).toBe(200);
    expect(login.body.accessToken).toBeUndefined();
    expect(login.headers['set-cookie']).toBeUndefined();
    // The challenge is a door that has not opened: no session row written, and none of the ones the
    // account already held closed.
    expect(await sessionsFor(admin.email)).toEqual(before);

    // Signed with the same key, well-formed, and named for the wrong audience: the middleware's refusal is
    // the difference between a five-minute ticket and a session.
    const asBearer = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${String(login.body.challenge)}`);
    expect(asBearer.status).toBe(401);
  });

  it('opens the session on a live code, and writes the login the session implies', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    const secret = await bindThroughApi(admin.token);

    const before = await sessionsFor(admin.email);

    const login = await request(app).post(`${API}/auth/login`).send({
      email: admin.email,
      password: PASSWORD,
    });
    const verify = await request(app)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: login.body.challenge, code: totpCodeAt(secret) });

    expect(verify.status).toBe(200);
    expect(verify.body.user).toMatchObject({ role: 'admin', totpEnabled: true });
    expect(verify.headers['set-cookie']).toBeDefined();

    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${String(verify.body.accessToken)}`);
    expect(me.status).toBe(200);

    // One session row for the whole challenge - the password step added nothing and the code added
    // exactly one, open. The fixture's own enrollment session is counted out by the snapshot above.
    const added = sessionsAdded(before, await sessionsFor(admin.email));
    expect(added).toHaveLength(1);
    expect(added[0]?.revoked_at).toBeNull();
    const row = await testKnex('users').where({ email: admin.email }).first('last_login_at');
    expect(row?.last_login_at).toBeInstanceOf(Date);
  });

  it('answers a wrong code the same way it answers a stranger, and writes no session', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    await bindThroughApi(admin.token);

    const login = await request(app).post(`${API}/auth/login`).send({
      email: admin.email,
      password: PASSWORD,
    });
    const before = await sessionsFor(admin.email);

    const refused = await request(app)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: login.body.challenge, code: '000000' });

    expect(refused.status).toBe(401);
    expect(refused.body.error.code).toBe('INVALID_TOTP_CODE');
    expect(await sessionsFor(admin.email)).toEqual(before);
  });

  it('answers a ticket it never signed by sending the office back to the password', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    const secret = await bindThroughApi(admin.token);

    const login = await request(app).post(`${API}/auth/login`).send({
      email: admin.email,
      password: PASSWORD,
    });
    const before = await sessionsFor(admin.email);

    // The code is the one the bound device is showing, and only the signature has been replaced, so the
    // single fact under test is that the ticket will not spend. It must not be reported as a bad code:
    // that sentence sends an office back to the authenticator, which was never the broken half.
    const [header, payload, signature] = String(login.body.challenge).split('.');
    const spent = [header, payload, 'A'.repeat(signature?.length ?? 0)].join('.');

    const refused = await request(app)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: spent, code: totpCodeAt(secret) });

    expect(refused.status).toBe(401);
    expect(refused.body.error.code).toBe('MFA_CHALLENGE_EXPIRED');
    expect(String(refused.body.error.message).toLowerCase()).toContain('password');
    expect(await sessionsFor(admin.email)).toEqual(before);
  });
});

describe('what only PostgreSQL can refuse', () => {
  /** An UPDATE that must fail, and the constraint that had to fail it. */
  async function expectRefusal(email: string, patch: Record<string, unknown>, constraint: string) {
    const error = await testKnex('users')
      .where({ email })
      .update(patch)
      .then(
        () => {
          throw new Error(`PostgreSQL accepted a row that "${constraint}" exists to refuse.`);
        },
        (caught: unknown) => caught,
      );

    expect(sqlErrorCode(error)).toBe('23514');
    expect(String(error)).toContain(constraint);
  }

  it('refuses a secret that is not canonical base32', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));

    // Lower case and a stray padding character are what a paste brings; thirteen and twenty characters
    // are base32 strings whose last bytes were silently thrown away.
    for (const secret of [
      'jrpyeffcvvwexqvk',
      'JRPyEffcvvwexqvk=',
      'A'.repeat(13),
      'A'.repeat(20),
    ]) {
      await expectRefusal(
        admin.email,
        { totp_secret: secret, totp_enabled_at: new Date() },
        'users_totp_secret_base32',
      );
    }

    // The row never moved, so the account is still one the office can sign into.
    expect(await bindingRow(admin.email)).toEqual({ totp_secret: null, totp_enabled_at: null });
  });

  it('refuses a binding that is only half there, in either direction', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));

    // A key with no moment is an account nobody can sign into and no screen can explain; a moment with
    // no key is a challenge nothing could ever answer.
    await expectRefusal(
      admin.email,
      { totp_secret: 'A'.repeat(16) },
      'users_totp_binding_coherent',
    );
    await expectRefusal(
      admin.email,
      { totp_secret: 'A'.repeat(16), totp_enabled_at: null },
      'users_totp_binding_coherent',
    );
    await expectRefusal(
      admin.email,
      { totp_enabled_at: new Date() },
      'users_totp_binding_coherent',
    );

    expect(await bindingRow(admin.email)).toEqual({ totp_secret: null, totp_enabled_at: null });
  });

  it('refuses a device on a student row, which no route can write', async () => {
    const student = await registerStudent(app);

    // The role gate is the first defence and this is the second one: a migration with a missing WHERE, a
    // hand-run UPDATE, or a future endpoint that forgot the middleware all land here instead of in a
    // student account with an authenticator.
    await expectRefusal(
      student.email,
      { totp_secret: 'A'.repeat(16), totp_enabled_at: new Date() },
      'users_totp_admin_only',
    );

    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: student.email, password: PASSWORD });
    expect(login.body.user).toMatchObject({ role: 'student' });
    expect(login.body.mfaRequired).toBeUndefined();
  });
});

describe('the terminal that clears a lost device', () => {
  it('removes the binding, closes the sessions, and prints neither the key nor the connection', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    const secret = await bindThroughApi(admin.token);

    const login = await request(app).post(`${API}/auth/login`).send({
      email: admin.email,
      password: PASSWORD,
    });
    const verify = await request(app)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: login.body.challenge, code: totpCodeAt(secret) });
    expect(verify.status).toBe(200);

    // Two sessions are open on this account: the enrollment the fixture walked through and the sign-in
    // the second step just completed. The command is expected to close both, and to say so in the plural.
    const openBefore = await liveSessionsFor(admin.email);
    expect(openBefore).toHaveLength(2);

    const { exitCode, transcript } = await runCli([
      targetDatabase,
      `  ${admin.email.toUpperCase()}  `,
    ]);
    const said = transcript();

    expect(exitCode).toBe(0);
    expect(said).toContain('device bound');
    expect(said).toContain('The authenticator binding for ' + admin.email + ' was removed.');
    expect(said).toContain(`${openBefore.length} open sessions were revoked`);
    expect(said).not.toContain('Nothing was written.');

    // The typed address was upper case with spaces, and the report quotes the address the row holds - the
    // normalisation is the login path's, so a copied address works here too.
    expect(await bindingRow(admin.email)).toEqual({ totp_secret: null, totp_enabled_at: null });
    expect(await sessionsFor(admin.email)).toHaveLength(openBefore.length);
    expect(await liveSessionsFor(admin.email)).toHaveLength(0);

    // What a screenshot of this terminal would carry.
    expect(said.includes(secret)).toBe(false);
    expect(said.includes('A'.repeat(16))).toBe(false);
    expect(said).not.toContain('postgres://');
    if (env.DATABASE_URL) expect(said).not.toContain(env.DATABASE_URL);

    // And the account is back where the deployment was the day before: the password alone opens it.
    const again = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: admin.email, password: PASSWORD });
    expect(again.status).toBe(200);
    expect(again.body.mfaRequired).toBeUndefined();
  });

  it('refuses the three states it was not sent to fix, and writes nothing for any of them', async () => {
    const bound = await seedAdmin(app, uniqueEmail('registrar'));
    await bindThroughApi(bound.token);
    const student = await registerStudent(app);

    const notBound = await seedAdmin(app, uniqueEmail('nobody'));

    const unknown = await runCli([targetDatabase, uniqueEmail('ghost')]);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.transcript()).toContain(
      'No account on this database signs in with that address.',
    );
    expect(unknown.transcript()).toContain('Nothing was written.');

    const aimedAtAStudent = await runCli([targetDatabase, student.email]);
    expect(aimedAtAStudent.exitCode).toBe(1);
    expect(aimedAtAStudent.transcript()).toContain('belongs to a student account');
    expect(aimedAtAStudent.transcript()).toContain('Nothing was written.');

    const alreadyOpen = await runCli([targetDatabase, notBound.email]);
    expect(alreadyOpen.exitCode).toBe(1);
    expect(alreadyOpen.transcript()).toContain('has no authenticator device bound');

    // Each refusal left the only binding on the table exactly where it was, so the operator who typed the
    // wrong address did not quietly unlock the office.
    expect(await clearAdministratorTotp(getKnex(), bound.email)).toMatchObject({ kind: 'cleared' });
  });

  it('stops before a prompt when the database has no administrator at all', async () => {
    const { exitCode, transcript } = await runCli([]);

    expect(exitCode).toBe(1);
    expect(transcript()).toContain('This database has no administrator account.');
    expect(transcript()).toContain('Nothing was written.');
  });

  it('writes nothing when the name typed is not the database it is connected to', async () => {
    const admin = await seedAdmin(app, uniqueEmail('registrar'));
    await bindThroughApi(admin.token);

    const { exitCode, transcript } = await runCli(['rh_sti_id']);

    expect(exitCode).toBe(1);
    expect(transcript()).toContain(
      'That is not the name of the database this command is connected to.',
    );
    expect(await bindingRow(admin.email)).toMatchObject({ totp_enabled_at: expect.any(Date) });
  });
});
