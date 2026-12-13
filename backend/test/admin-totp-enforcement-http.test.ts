import express, { type Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { authenticate } from '../src/middleware/authenticate.js';
import { requireLiveAdministrator } from '../src/middleware/administrator-live.js';
import { requireRole } from '../src/middleware/require-role.js';
import { requireTotpEnrollment } from '../src/middleware/require-totp-enrollment.js';
import { errorHandler, notFoundHandler } from '../src/http/errors.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { createAuthRouter } from '../src/modules/auth/routes.js';
import { createAuthService } from '../src/modules/auth/service.js';
import { totpCodeAt } from '../src/modules/auth/totp.js';
import { FakeAuthRepository, userRow } from './support/fake-auth-repository.js';

/**
 * What `ADMIN_TOTP_REQUIRED` does to the API, measured at the door rather than in the service.
 *
 * The office's second factor already existed as a *choice per account*: bind a device and sign-in asks for
 * it, bind nothing and the password is the whole key. On the hosted admin portal that is not a rule the
 * school can accept, because the account most likely to be left unbound is the one an attacker is hoping
 * for. So the deployment itself can demand the binding, and these tests pin the four properties that make
 * the demand real rather than advisory:
 *
 * - **the refusal is about the deployment, not the route**: one gate above every router, so the review queue
 *   and the card register and other protected work are covered without a list somebody extends;
 * - **the way in stays open**: the caller can read the rule, bind a device and sign out, and nothing else;
 * - **an enrollment that was not proven buys nothing**: the binding is written only by the call that matched
 *   a code, so a half-completed enrollment leaves the refusal exactly where it was;
 * - **the other two surfaces do not feel it**: a student's requests and an unenforced deployment answer as
 *   they did before the flag existed.
 *
 * Every binding below is earned by driving `/auth/totp/setup` and `/auth/totp/enable` the way the screen
 * does. The dashboard is the protected-work probe; additional administrator state is seeded directly in the
 * in-memory auth repository so these tests do not depend on Admin-account routes or services.
 */

const COLLEAGUE = {
  email: 'colleague@rh-sti.edu.ph',
  fullName: 'C. Colleague',
};

const API = '/api/v1';
const TEST_PASSWORD = 'correct horse battery staple';
const ADMIN_PROBE = `${API}/dashboard/badges`;
const COLLEAGUE_ID = 'e4e6f31a-964f-4dca-9c2a-0e91f57a4c24';
const people = {
  admin: { id: '9a8b7c6d-5e4f-4a3b-8c7d-6e5f4a3b2c1d', email: 'registrar@rh-sti.edu.ph' },
  juan: { id: '0f8fad5b-d9cb-469f-a165-70867728950e', email: 'juan@rh-sti.edu.ph' },
  maria: { id: '5d1f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', email: 'maria@rh-sti.edu.ph' },
};

type TestFixture = { readonly app: Express; readonly auth: FakeAuthRepository };

function makeTotpTestApp(passwordHash: string, adminTotpRequired: boolean): TestFixture {
  const auth = new FakeAuthRepository();
  auth.addUser(
    userRow({
      id: people.admin.id,
      email: people.admin.email,
      passwordHash,
      role: 'admin',
      fullName: 'R. Registrar',
    }),
  );
  auth.addUser(
    userRow({
      id: people.juan.id,
      email: people.juan.email,
      passwordHash,
      role: 'student',
      fullName: 'Juan Dela Cruz',
    }),
  );
  auth.addUser(
    userRow({
      id: people.maria.id,
      email: people.maria.email,
      passwordHash,
      role: 'student',
      fullName: 'Maria Santos',
    }),
  );

  const service = createAuthService({ repository: auth });
  const app = express();
  app.use(express.json());
  app.use(
    API,
    requireLiveAdministrator(service.administratorIsLive),
    requireTotpEnrollment({
      enabled: adminTotpRequired,
      enrolled: service.administratorHasAuthenticator,
    }),
  );
  app.use(
    `${API}/auth`,
    createAuthRouter({
      service,
      adminTotpRequired,
      loginAttemptsPerWindow: 100_000,
      totpVerifyAttemptsPerWindow: 100_000,
    }),
  );
  app.get(ADMIN_PROBE, authenticate, requireRole('admin'), (_request, response) =>
    response.json({}),
  );
  app.post(`${API}/applications`, authenticate, requireRole('student'), (_request, response) =>
    response.json({}),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);

  return { app, auth };
}

let fixture: TestFixture;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTotpTestApp(storedHash, true);
  app = fixture.app;
});

function codeOf(response: request.Response): string | undefined {
  return (response.body as { error?: { code?: string } })?.error?.code;
}

async function bearerToken(targetApp: Express, email: string): Promise<string> {
  const response = await request(targetApp).post(`${API}/auth/login`).send({
    email,
    password: TEST_PASSWORD,
  });
  if (response.status !== 200 || typeof response.body.accessToken !== 'string') {
    throw new Error(`Login for ${email} failed: ${response.status}`);
  }
  return response.body.accessToken;
}

async function token(email = people.admin.email): Promise<string> {
  return bearerToken(app, email);
}

function seedColleague(): void {
  fixture.auth.addUser(
    userRow({
      id: COLLEAGUE_ID,
      email: COLLEAGUE.email,
      fullName: COLLEAGUE.fullName,
      passwordHash: storedHash,
      role: 'admin',
    }),
  );
}

function disableColleague(): void {
  const index = fixture.auth.users.findIndex((user) => user.id === COLLEAGUE_ID);
  const user = fixture.auth.users[index];
  if (!user) throw new Error('The colleague fixture was not seeded.');
  fixture.auth.users[index] = { ...user, isActive: false };
}

function asBearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function codeOutsideWindow(secret: string): string {
  const currentStep = Math.floor(Date.now() / 30_000);
  const valid = new Set(
    [-1, 0, 1]
      .map((offset) => totpCodeAt(secret, (currentStep + offset) * 30_000 + 1))
      .filter((code): code is string => code !== null),
  );
  let candidate = 0;
  while (valid.has(String(candidate).padStart(6, '0'))) candidate += 1;
  return String(candidate).padStart(6, '0');
}

function codeInNextStep(secret: string): string {
  const timestamp = (Math.floor(Date.now() / 30_000) + 1) * 30_000 + 1;
  const code = totpCodeAt(secret, timestamp);
  if (code === null) throw new Error('The stored key does not decode.');
  return code;
}

/** The enrollment, over HTTP, ending with the write that binds the device. Returns the key. */
async function enroll(token: string): Promise<string> {
  const setup = await request(app).post(`${API}/auth/totp/setup`).set(asBearer(token)).send({});

  if (setup.status !== 200) {
    throw new Error(`Enrollment could not start: ${setup.status} ${JSON.stringify(setup.body)}`);
  }
  const secret = setup.body.secret as string;
  const code = totpCodeAt(secret);
  if (code === null) throw new Error('The issued key does not decode.');

  const enable = await request(app)
    .post(`${API}/auth/totp/enable`)
    .set(asBearer(token))
    .send({ secret, code });

  if (enable.status !== 200) {
    throw new Error(
      `Enrollment could not be confirmed: ${enable.status} ${JSON.stringify(enable.body)}`,
    );
  }
  return secret;
}

/** The two-factor sign-in a bound account has to walk, ending with a bearer token. */
async function signInTwice(email: string, password: string, secret: string): Promise<string> {
  const first = await request(app).post(`${API}/auth/login`).send({ email, password });
  const challenge = first.body.challenge as string;

  const code = codeInNextStep(secret);

  const second = await request(app).post(`${API}/auth/totp/verify`).send({ challenge, code });

  if (second.status !== 200) {
    throw new Error(`Second factor refused: ${second.status} ${JSON.stringify(second.body)}`);
  }
  return second.body.accessToken as string;
}

describe('the enforced portal refuses an unbound administrator', () => {
  it('refuses the office’s work, and says the missing device is why', async () => {
    const response = await request(app)
      .get(ADMIN_PROBE)
      .set(asBearer(await token()));

    expect(response.status).toBe(403);
    expect(codeOf(response)).toBe('TOTP_ENROLLMENT_REQUIRED');
  });

  it('refuses the destructive write beside the read', async () => {
    // The one endpoint that rewrites a credential without the old one: exempting it would have handed an
    // unbound account the act that locks the office out, which is the opposite of what the flag is for.
    const reset = await request(app)
      .post(`${API}/auth/admin/reset-password`)
      .set(asBearer(await token()))
      .send({ password: TEST_PASSWORD });

    expect(reset.status).toBe(403);
    expect(codeOf(reset)).toBe('TOTP_ENROLLMENT_REQUIRED');
  });

  it('refuses it on the card register as it does on other protected work', async () => {
    // The point of one gate above every router instead of a per-module check: a prefix added next year is
    // covered the day it is mounted, with nothing to remember.
    const cards = await request(app)
      .get(`${API}/id-records`)
      .set(asBearer(await token()));

    expect(cards.status).toBe(403);
    expect(codeOf(cards)).toBe('TOTP_ENROLLMENT_REQUIRED');
  });

  it('still answers the caller with their own account and the rule', async () => {
    // The interface learns here, and it has to work while nothing else does, or an enforced deployment
    // shows its office a menu of refusals with no explanation and no door to the fix.
    const response = await request(app)
      .get(`${API}/auth/me`)
      .set(asBearer(await token()));

    expect(response.status).toBe(200);
    expect(response.body.adminTotpRequired).toBe(true);
    expect(response.body.user.totpEnabled).toBe(false);
  });

  it('leaves the password change and the sign-out reachable', async () => {
    const password = await request(app)
      .post(`${API}/auth/change-password`)
      .set(asBearer(await token()))
      .send({
        currentPassword: TEST_PASSWORD,
        newPassword: 'a different long passphrase entirely',
        confirmPassword: 'a different long passphrase entirely',
      });

    expect(password.status).toBe(200);

    const out = await request(app).post(`${API}/auth/logout`).send({});
    expect(out.status).toBe(204);
  });

  it('does not invent a refusal for a token that never was one', async () => {
    // A garbage credential is the route's own 401, not this gate's 403: an unsigned string says nothing
    // about whether anybody has an authenticator, and a 403 would send the client to enroll against a
    // session that does not exist.
    const response = await request(app).get(ADMIN_PROBE).set(asBearer('not.a.jwt'));

    expect(response.status).toBe(401);
    expect(codeOf(response)).not.toBe('TOTP_ENROLLMENT_REQUIRED');
  });

  it('costs a request with no credential nothing at all', async () => {
    // The gate kiosks and the sign-in form arrive untokenised, and the refresh cookie is scoped to
    // /auth, so the door nobody is signing through must not become a place the gate can refuse at.
    const anonymous = await request(app).get(ADMIN_PROBE);
    expect(anonymous.status).toBe(401);

    const refreshed = await request(app).post(`${API}/auth/refresh`);
    expect(codeOf(refreshed)).toBe('UNAUTHORIZED');
  });
});

describe('enrollment on the enforced portal', () => {
  it('opens the work the moment a code proves the key', async () => {
    const holder = await token();
    const before = await request(app).get(ADMIN_PROBE).set(asBearer(holder));
    expect(before.status).toBe(403);

    await enroll(holder);
    expect(fixture.auth.users.find((row) => row.id === people.admin.id)?.totpEnabled).toBe(true);

    // The session that enrolled carries on, which is the asymmetry the enrollment was designed around:
    // the office proved the password *and* the device in this tab, so signing it out mid-task would trade
    // a protection gained for a session lost. The next sign-in is the two-factor one.
    const after = await request(app).get(ADMIN_PROBE).set(asBearer(holder));
    expect(after.status).toBe(200);
  });

  it('requires the same enrollment of a colleague added after the flag', async () => {
    // Requirement 4, aimed at the future: the rule is about the account a request arrives from, not about
    // who was in the office when the deployment switched it on - and adding a colleague is itself office
    // work, so the caller has to be bound to make one.
    const registrar = await token();
    await enroll(registrar);
    seedColleague();

    const colleague = await token(COLLEAGUE.email);
    const refused = await request(app).get(ADMIN_PROBE).set(asBearer(colleague));
    expect(refused.status).toBe(403);

    await enroll(colleague);
    expect((await request(app).get(ADMIN_PROBE).set(asBearer(colleague))).status).toBe(200);
  });

  it('brings the refusal back when the device is removed', async () => {
    // The gate reads the account on every request, so it is the binding that grants the work and not the
    // fact that it once did. Unbinding is the office's own act, asked for in the voice of the device, and
    // it revokes the sessions with it - which leaves the running bearer token still readable for its own
    // short life, and refused for a reason that is now true again.
    const holder = await token();
    const secret = await enroll(holder);

    const out = await request(app)
      .post(`${API}/auth/totp/disable`)
      .set(asBearer(holder))
      .send({ code: totpCodeAt(secret) });

    expect(out.status).toBe(200);

    const probe = await request(app).get(ADMIN_PROBE).set(asBearer(holder));
    expect(probe.status).toBe(403);
    expect(codeOf(probe)).toBe('TOTP_ENROLLMENT_REQUIRED');
  });
});

describe('an enrollment that was never proven changes nothing', () => {
  /** A key issued by the setup call and never confirmed, plus the token that holds it. */
  async function issue(): Promise<{ holder: string; secret: string }> {
    const holder = await token();
    const setup = await request(app).post(`${API}/auth/totp/setup`).set(asBearer(holder)).send({});
    return { holder, secret: setup.body.secret as string };
  }

  it('refuses a key whose code does not match, and binds nothing', async () => {
    const { holder, secret } = await issue();

    const wrong = await request(app)
      .post(`${API}/auth/totp/enable`)
      .set(asBearer(holder))
      .send({ secret, code: codeOutsideWindow(secret) });

    expect(wrong.status).toBe(401);
    expect(codeOf(wrong)).toBe('INVALID_TOTP_CODE');
    expect(fixture.auth.totpSecrets.has(people.admin.id)).toBe(false);
    expect(fixture.auth.users.find((row) => row.id === people.admin.id)?.totpEnabled).toBe(false);

    // Requirement 5 in one line: the half-enrollment is not a completed one.
    const probe = await request(app).get(ADMIN_PROBE).set(asBearer(holder));
    expect(probe.status).toBe(403);
    expect(codeOf(probe)).toBe('TOTP_ENROLLMENT_REQUIRED');
  });

  it('refuses a code from a window that has passed', async () => {
    const { holder, secret } = await issue();

    // Ten minutes old: twenty steps behind, outside the one-step tolerance, so the key is right and the
    // moment is not - which is a refusal, not a binding held open until somebody finds an old screenshot.
    const stale = await request(app)
      .post(`${API}/auth/totp/enable`)
      .set(asBearer(holder))
      .send({
        secret,
        code: totpCodeAt(secret, Date.now() - 10 * 60 * 1000),
      });

    expect(stale.status).toBe(401);
    expect(codeOf(stale)).toBe('INVALID_TOTP_CODE');
    expect(fixture.auth.users.find((row) => row.id === people.admin.id)?.totpEnabled).toBe(false);

    const probe = await request(app).get(ADMIN_PROBE).set(asBearer(holder));
    expect(probe.status).toBe(403);
  });

  it('refuses a code that was already spent at the second factor', async () => {
    // The other half of "expired": a step that has opened a door once does not open it again inside its own
    // window, so a screenshot of a working code is worth one sign-in and not a second one.
    const secret = await enroll(await token());
    const code = codeInNextStep(secret);

    const first = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: people.admin.email, password: TEST_PASSWORD });
    const granted = await request(app)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: first.body.challenge, code });

    expect(granted.status).toBe(200);
    expect(granted.body.accessToken).toBeTruthy();

    const second = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: people.admin.email, password: TEST_PASSWORD });
    const replay = await request(app)
      .post(`${API}/auth/totp/verify`)
      .send({ challenge: second.body.challenge, code });

    expect(replay.status).toBe(401);
    expect(codeOf(replay)).toBe('INVALID_TOTP_CODE');
    expect(replay.body.accessToken).toBeUndefined();
  });

  it('refuses to overwrite a binding with an unverified second key', async () => {
    const holder = await token();
    const first = await enroll(holder);

    const again = await request(app).post(`${API}/auth/totp/setup`).set(asBearer(holder)).send({});

    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe('TOTP_ALREADY_BOUND');
    expect(fixture.auth.totpSecrets.get(people.admin.id)).toBe(first);
  });

  it('refuses an enrollment that was only ever started', async () => {
    // There is no pending state to hold a half-key, which is the design rather than an omission: the setup
    // call writes nothing, so the account is exactly as protected - or unprotected - as it was before the
    // QR was shown, and the gate has no notion of "enrollment in progress" to be fooled by.
    const { holder, secret } = await issue();

    expect(fixture.auth.totpSecrets.has(people.admin.id)).toBe(false);
    expect(fixture.auth.users.find((row) => row.id === people.admin.id)?.totpEnabled).toBe(false);
    expect((await request(app).get(ADMIN_PROBE).set(asBearer(holder))).status).toBe(403);

    // And the key that was never confirmed cannot be confirmed from a different session than the one it
    // was issued to: the binding follows the administrator, not whoever holds the text.
    const colleague = await request(app)
      .post(`${API}/auth/totp/enable`)
      .set(asBearer(await token(people.maria.email)))
      .send({ secret, code: totpCodeAt(secret) });

    expect(colleague.status).toBe(403);
    expect(codeOf(colleague)).toBe('FORBIDDEN');
  });
});

describe('a bound administrator', () => {
  it('signs in with both factors and reaches the work with the token that comes back', async () => {
    const secret = await enroll(await token());

    const challenge = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: people.admin.email, password: TEST_PASSWORD });

    // The password half is no longer a session on its own, and the enforcement gate is not what says so:
    // the per-account rule already refused it, which is why an enforced portal does not have to change
    // sign-in at all.
    expect(challenge.status).toBe(200);
    expect(challenge.body.mfaRequired).toBe(true);
    expect(challenge.body.accessToken).toBeUndefined();

    const second = await signInTwice(people.admin.email, TEST_PASSWORD, secret);
    const response = await request(app).get(ADMIN_PROBE).set(asBearer(second));

    expect(response.status).toBe(200);
    expect(
      (await request(app).get(`${API}/auth/me`).set(asBearer(second))).body.user.totpEnabled,
    ).toBe(true);
  });
});

describe('what enforcement does not disturb', () => {
  it('keeps answering a disabled account with the shut-off, not the enrollment prompt', async () => {
    // The order of the two gates, which a caller depends on: `ACCOUNT_DISABLED` sends the office back to
    // sign-in, `TOTP_ENROLLMENT_REQUIRED` sends it to an enrollment screen. An account that no longer
    // exists as a login has to produce the first answer even though it never bound a device.
    seedColleague();
    const holder = await token(COLLEAGUE.email);
    disableColleague();

    const response = await request(app).get(ADMIN_PROBE).set(asBearer(holder));

    expect(response.status).toBe(401);
    expect(codeOf(response)).toBe('ACCOUNT_DISABLED');

    const signIn = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: COLLEAGUE.email, password: TEST_PASSWORD });
    expect(signIn.status).toBe(401);
  });

  it('leaves a student’s own work untouched', async () => {
    const student = await token(people.juan.email);

    const draft = await request(app).post(`${API}/applications`).set(asBearer(student)).send({});

    expect(draft.status).toBe(200);

    // What the flag reports is the deployment, not the caller: an enforced portal answers `true` to a
    // student too, because the value is one constant read off the environment on a route that serves
    // every role. Nothing depends on a student disbelieving it - the interface acts on the pair, and a
    // non-admin role means the enrollment prompt has no branch to enter.
    const me = await request(app).get(`${API}/auth/me`).set(asBearer(student));
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('student');
    expect(me.body.adminTotpRequired).toBe(true);
  });

  it('refuses a student the office with the role’s answer, not the enrollment’s', async () => {
    const response = await request(app)
      .get(ADMIN_PROBE)
      .set(asBearer(await token(people.juan.email)));

    expect(response.status).toBe(403);
    expect(codeOf(response)).toBe('FORBIDDEN');
  });

  it('asks for nothing at the gate, and says so on /auth/me, when the flag is off', async () => {
    const unenforced = makeTotpTestApp(storedHash, false);
    const registrar = await bearerToken(unenforced.app, people.admin.email);

    const list = await request(unenforced.app).get(ADMIN_PROBE).set(asBearer(registrar));
    expect(list.status).toBe(200);

    const me = await request(unenforced.app).get(`${API}/auth/me`).set(asBearer(registrar));
    expect(me.body.adminTotpRequired).toBe(false);
    expect(me.body.user.totpEnabled).toBe(false);
  });

  it('still opens the student portal’s own build of the app to an unbound administrator', async () => {
    // The deployment split, stated as a fact about the flag rather than the app: the public portal boots
    // the same code with enforcement off, so neither student work nor ordinary unbound Admin work changes.
    const portal = makeTotpTestApp(storedHash, false);
    const registrar = await bearerToken(portal.app, people.admin.email);
    const student = await bearerToken(portal.app, people.maria.email);

    expect((await request(portal.app).get(ADMIN_PROBE).set(asBearer(registrar))).status).toBe(200);
    expect(
      (await request(portal.app).post(`${API}/applications`).set(asBearer(student)).send({}))
        .status,
    ).toBe(200);
  });
});

describe('the key stays where the office can see it once', () => {
  it('is handed out by the enrollment call and by nothing else', async () => {
    const holder = await token();
    const setup = await request(app).post(`${API}/auth/totp/setup`).set(asBearer(holder)).send({});
    const secret = setup.body.secret as string;

    expect(setup.body.uri).toContain(secret);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);

    const enable = await request(app)
      .post(`${API}/auth/totp/enable`)
      .set(asBearer(holder))
      .send({ secret, code: totpCodeAt(secret) });

    const surfaces = await Promise.all([
      request(app).get(`${API}/auth/me`).set(asBearer(holder)),
      request(app).get(ADMIN_PROBE).set(asBearer(holder)),
      request(app).get(`${API}/dashboard/badges`).set(asBearer(holder)),
    ]);

    expect(enable.status).toBe(200);
    expect(JSON.stringify(enable.body)).not.toContain(secret);
    for (const surface of surfaces) {
      expect(surface.status).toBe(200);
      expect(JSON.stringify(surface.body)).not.toContain(secret);
    }
  });

  it('is not a column any login row carries', async () => {
    const secret = await enroll(await token());

    const row = fixture.auth.users.find((user) => user.id === people.admin.id);
    expect(row).toBeDefined();
    expect(Object.keys(row ?? {})).not.toContain('totpSecret');
    expect(Object.keys(row ?? {})).not.toContain('totp_secret');
    expect(JSON.stringify(row)).not.toContain(secret);

    // The binding lives where only `findTotpSecret` reaches it, which is the same shape the API reads:
    // `UserRow` has no field that could be serialised by accident.
    expect(fixture.auth.totpSecrets.get(people.admin.id)).toBe(secret);
  });
});
