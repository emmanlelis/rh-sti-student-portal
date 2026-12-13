import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword } from '../src/modules/auth/password.js';
import { generateTotpSecret, totpCodeAt } from '../src/modules/auth/totp.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  type TestApp,
} from './support/make-test-app.js';

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
});

function asBearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function adminToken(): Promise<string> {
  return bearerToken(app, people.admin.email);
}

async function issueKey(token: string): Promise<string> {
  const response = await request(app)
    .post(`${API}/auth/totp/setup`)
    .set(asBearer(token))
    .send({});

  expect(response.status).toBe(200);
  expect(response.body.uri).toContain('otpauth://totp/');
  expect(response.body.secret).toEqual(expect.any(String));
  return response.body.secret as string;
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

async function enable(token: string, secret: string, code: string) {
  return request(app)
    .post(`${API}/auth/totp/enable`)
    .set(asBearer(token))
    .send({ secret, code });
}

describe('direct Admin authenticator enrollment', () => {
  it('lets an authenticated Admin bind a verified key without a grant and requires TOTP afterward', async () => {
    const token = await adminToken();
    const secret = await issueKey(token);

    expect(fixture.auth.totpSecrets.has(people.admin.id)).toBe(false);
    const enrolled = await enable(token, secret, totpCodeAt(secret)!);

    expect(enrolled.status).toBe(200);
    expect(enrolled.body.totpEnabled).toBe(true);
    expect(fixture.auth.totpSecrets.get(people.admin.id)).toBe(secret);

    const nextLogin = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: people.admin.email, password: TEST_PASSWORD });

    expect(nextLogin.status).toBe(200);
    expect(nextLogin.body.mfaRequired).toBe(true);
    expect(nextLogin.body.accessToken).toBeUndefined();
  });

  it('refuses an invalid six-digit code without binding or revoking the session', async () => {
    const token = await adminToken();
    const secret = await issueKey(token);

    const response = await enable(token, secret, codeOutsideWindow(secret));

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('INVALID_TOTP_CODE');
    expect(fixture.auth.totpSecrets.has(people.admin.id)).toBe(false);
    expect(fixture.auth.liveSessionCount(people.admin.id)).toBe(1);
  });

  it('requires an Admin bearer token; a refresh cookie alone and a student token cannot enroll', async () => {
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: people.admin.email, password: TEST_PASSWORD });
    const cookieHeader = login.headers['set-cookie'];
    const refreshCookie = Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader;

    const unauthenticatedEnable = await request(app)
      .post(`${API}/auth/totp/enable`)
      .send({ secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', code: '123456' });
    const cookieOnly = await request(app)
      .post(`${API}/auth/totp/setup`)
      .set('Cookie', refreshCookie ?? '')
      .send({});
    expect(unauthenticatedEnable.status).toBe(401);
    expect(cookieOnly.status).toBe(401);

    const student = await bearerToken(app, people.juan.email);
    const setup = await request(app)
      .post(`${API}/auth/totp/setup`)
      .set(asBearer(student))
      .send({});
    const enableResponse = await request(app)
      .post(`${API}/auth/totp/enable`)
      .set(asBearer(student))
      .send({ secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', code: '123456' });

    expect(setup.status).toBe(403);
    expect(enableResponse.status).toBe(403);
    expect(fixture.auth.totpSecrets.size).toBe(0);
  });

  it('does not replace an already-bound authenticator through enrollment', async () => {
    const token = await adminToken();
    const firstSecret = await issueKey(token);
    const first = await enable(token, firstSecret, totpCodeAt(firstSecret)!);
    expect(first.status).toBe(200);

    const setupAgain = await request(app)
      .post(`${API}/auth/totp/setup`)
      .set(asBearer(token))
      .send({});
    const replacementSecret = generateTotpSecret();
    const replacement = await enable(token, replacementSecret, totpCodeAt(replacementSecret)!);

    expect(setupAgain.status).toBe(409);
    expect(replacement.status).toBe(409);
    expect(fixture.auth.totpSecrets.get(people.admin.id)).toBe(firstSecret);
  });

  it('allows only one concurrent confirmation for the same code', async () => {
    const token = await adminToken();
    const secret = await issueKey(token);
    const code = totpCodeAt(secret)!;

    const results = await Promise.all([
      enable(token, secret, code),
      enable(token, secret, code),
    ]);

    const statuses = results.map((result) => result.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    const rejected = statuses.find((status) => status !== 200);
    expect([401, 409]).toContain(rejected);
    expect(fixture.auth.totpSecrets.get(people.admin.id)).toBe(secret);
  });
});
