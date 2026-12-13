import { describe, expect, it } from 'vitest';

import pino from 'pino';

import { LOG_REDACT_PATHS, REDACTED_SENTINEL } from '../src/config/logger.js';

/**
 * Requirement 17 says credentials must never be exposed; a log file is one of the
 * places they leak most easily, because request logging is added for convenience and
 * nobody re-reads it later. The redaction list lives in config/logger.ts; these tests
 * pin the list against the object shapes that are actually logged, so a future edit
 * that renames a path (or a pino-http upgrade that changes its serializer) fails here
 * instead of quietly writing secrets to disk.
 *
 * The `req`/`res` objects below mirror what pino-http serialises: the request under
 * `req` with its `headers`, and the response under `res` with `getHeaders()`.
 */
function logThroughRedaction(fields: Record<string, unknown>): string {
  const lines: string[] = [];
  const capture = pino(
    {
      level: 'trace',
      base: undefined,
      redact: { paths: [...LOG_REDACT_PATHS], censor: REDACTED_SENTINEL },
    },
    // A plain sink: pino uses any destination exposing `write`, so the serialised
    // line can be asserted as text rather than as a parsed-but-already-redacted object.
    { write: (chunk: string) => lines.push(chunk) },
  );

  capture.info(fields, 'request completed');
  return lines.join('');
}

const PASSWORD = 'Sup3rSecretPassphrase!';
const REFRESH_TOKEN = 'rft_1a2b3c4d5e6f';
const ACCESS_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJqd3QifQ.signature';
const AUTH_HEADER = `Bearer ${ACCESS_TOKEN}`;
/**
 * Shaped like a provisioned key - base64url of 32 random bytes, per campus/credentials.ts - and
 * written out here rather than read from anywhere, so the assertion is about the header path and
 * not about a reader that exists.
 */
const DEVICE_KEY = 'qT7Z2xk4mQ9vLb1Hn6Ws3Yd8Fh0Cp5Rt2Kv7Nx4Mq1E';
/**
 * The shape of an AWS access key id and its secret (both invented). The bucket provider is the
 * first code in this backend that carries a long-lived cloud credential, and the debugging move
 * that follows a rejected upload is to log the configuration that was handed to the client.
 */
const ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
const SECRET_ACCESS_KEY = 'wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY';
/**
 * The shape `/auth/totp/setup` issues - 32 unpadded upper-case base32 characters, per
 * `modules/auth/totp.ts` - invented here for the same reason as the key pair above: the test is about
 * the path firing, not about a binding that exists.
 */
const TOTP_SECRET = 'JBSWY3DPEHPK3PXPTA4B7S7J6H5ABQZE';

describe('log redaction (requirement 17)', () => {
  it('redacts credentials in a pino-http request/response line', () => {
    const line = logThroughRedaction({
      req: {
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: {
          authorization: AUTH_HEADER,
          cookie: `rh_sti_refresh=${REFRESH_TOKEN}`,
          'user-agent': 'Mozilla/5.0',
        },
      },
      res: {
        statusCode: 200,
        headers: { 'set-cookie': [`rh_sti_refresh=${REFRESH_TOKEN}; HttpOnly`], vary: 'Origin' },
      },
    });

    expect(line).not.toContain(PASSWORD);
    expect(line).not.toContain(REFRESH_TOKEN);
    expect(line).not.toContain(ACCESS_TOKEN);
    expect(line).toContain(REDACTED_SENTINEL);

    const parsed = JSON.parse(line) as {
      req: { headers: Record<string, string> };
      res: { headers: Record<string, string> };
    };
    expect(parsed.req.headers.authorization).toBe(REDACTED_SENTINEL);
    expect(parsed.req.headers.cookie).toBe(REDACTED_SENTINEL);
    expect(parsed.res.headers['set-cookie']).toBe(REDACTED_SENTINEL);

    // Non-secret context survives: a log that redacts everything is a log nobody reads.
    expect(parsed.req.headers['user-agent']).toBe('Mozilla/5.0');
    expect(parsed.res.headers.vary).toBe('Origin');
  });

  it('redacts a gate reader credential on the tap request line', () => {
    const line = logThroughRedaction({
      req: {
        method: 'POST',
        url: '/api/v1/campus/scans',
        headers: {
          'x-device-id': 'gate-entrance-01',
          'x-device-key': DEVICE_KEY,
          'content-length': '26',
        },
      },
    });

    expect(line).not.toContain(DEVICE_KEY);

    const parsed = JSON.parse(line) as { req: { headers: Record<string, string> } };
    expect(parsed.req.headers['x-device-key']).toBe(REDACTED_SENTINEL);
    // Node lowercases incoming header names, so this is the spelling that reaches the
    // serialiser - and the device id stays readable, because a refusal log that cannot say
    // which reader knocked is a log nobody can act on.
    expect(parsed.req.headers['x-device-id']).toBe('gate-entrance-01');
    expect(parsed.req.headers['content-length']).toBe('26');
  });

  it('redacts a request body that was logged directly', () => {
    const parsed = JSON.parse(
      logThroughRedaction({
        body: { email: 'juan@rh-sti.edu', password: PASSWORD },
      }),
    ) as { body: Record<string, string> };

    expect(parsed.body.password).toBe(REDACTED_SENTINEL);
    expect(parsed.body.email).toBe('juan@rh-sti.edu');
  });

  it('redacts the password beside a student-number credential all the same', () => {
    const parsed = JSON.parse(
      logThroughRedaction({ body: { identifier: '2026-00001', password: PASSWORD } }),
    ) as { body: Record<string, string> };

    expect(parsed.body.password).toBe(REDACTED_SENTINEL);
    // A roster number is an identifier, not a secret, so it is deliberately not on the
    // redaction list - which is exactly why the half beside it has to stay on it.
    expect(parsed.body.identifier).toBe('2026-00001');
  });

  it('redacts password fields at the top level of a logged object', () => {
    const line = logThroughRedaction({
      password: PASSWORD,
      newPassword: PASSWORD,
      currentPassword: PASSWORD,
      confirmPassword: PASSWORD,
    });

    expect(line).not.toContain(PASSWORD);
    expect(JSON.parse(line)).toEqual(
      expect.objectContaining({
        password: REDACTED_SENTINEL,
        newPassword: REDACTED_SENTINEL,
        currentPassword: REDACTED_SENTINEL,
        confirmPassword: REDACTED_SENTINEL,
        msg: 'request completed',
      }),
    );
  });

  it('redacts tokens one level down, where a session object is usually logged', () => {
    const line = logThroughRedaction({
      userId: '8f14e45f-ceea-467a-9c1f-2f4b0d5a1e77',
      session: { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN },
      user: { password: PASSWORD },
    });

    expect(line).not.toContain(ACCESS_TOKEN);
    expect(line).not.toContain(REFRESH_TOKEN);
    expect(line).not.toContain(PASSWORD);
    // The id stays visible - this is what makes the reuse-detection trail usable.
    expect(line).toContain('8f14e45f-ceea-467a-9c1f-2f4b0d5a1e77');
  });

  it('redacts an object-storage credential pair, beside or under the object logged', () => {
    const line = logThroughRedaction({
      bucket: 'rh-sti-documents',
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      request: { secretAccessKey: SECRET_ACCESS_KEY, bucket: 'rh-sti-documents' },
    });

    expect(line).not.toContain(SECRET_ACCESS_KEY);
    expect(line).not.toContain(ACCESS_KEY_ID);

    const parsed = JSON.parse(line) as {
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      request: Record<string, string>;
    };
    expect(parsed.accessKeyId).toBe(REDACTED_SENTINEL);
    expect(parsed.secretAccessKey).toBe(REDACTED_SENTINEL);
    expect(parsed.request.secretAccessKey).toBe(REDACTED_SENTINEL);
    // A bucket name is not a secret, and a log that cannot say which bucket refused an
    // upload is a log that makes the incident harder to close.
    expect(parsed.bucket).toBe('rh-sti-documents');
    expect(parsed.request.bucket).toBe('rh-sti-documents');
  });

  it('redacts an authenticator key logged directly and one level down', () => {
    // The key an administrator enrolls with is handed back by `/auth/totp/setup` so the office can scan
    // it once, which makes it the one secret in this system that a handler is *given* rather than typed -
    // and "log the result I just got" is the reflex after an enrollment that will not confirm. Nothing
    // logs it today; this pins the wall.
    const line = logThroughRedaction({
      userId: '8f14e45f-ceea-467a-9c1f-2f4b0d5a1e77',
      secret: TOTP_SECRET,
      totpSecret: TOTP_SECRET,
      enrollment: { secret: TOTP_SECRET, algorithm: 'SHA1', digits: 6 },
      device: { totpSecret: TOTP_SECRET, boundAt: '2026-12-12T00:00:00Z' },
    });

    expect(line).not.toContain(TOTP_SECRET);

    const parsed = JSON.parse(line) as {
      userId: string;
      secret: string;
      totpSecret: string;
      enrollment: Record<string, unknown>;
      device: Record<string, unknown>;
    };

    expect(parsed.secret).toBe(REDACTED_SENTINEL);
    expect(parsed.totpSecret).toBe(REDACTED_SENTINEL);
    expect(parsed.enrollment.secret).toBe(REDACTED_SENTINEL);
    // Both spellings, because the API calls it `secret` and the column calls it `totp_secret`: whichever
    // name a future handler reaches for, the value under it is the key.
    expect(parsed.device.totpSecret).toBe(REDACTED_SENTINEL);
    expect(parsed.device.boundAt).toBe('2026-12-12T00:00:00Z');
    // What an enrollment log needs in order to be actionable survives: whose key it was, and the
    // parameters that describe the binding rather than open it.
    expect(parsed.userId).toBe('8f14e45f-ceea-467a-9c1f-2f4b0d5a1e77');
    expect(parsed.enrollment.algorithm).toBe('SHA1');
    expect(parsed.enrollment.digits).toBe(6);
  });

  it('documents the one-level wildcard limit rather than pretending it is deep', () => {
    // fast-redact wildcards do not recurse, so a token two levels down is NOT covered.
    // Handlers therefore log ids, not whole objects; this test exists so that
    // limitation is stated somewhere a future reader will hit it.
    const line = logThroughRedaction({ session: { nested: { accessToken: ACCESS_TOKEN } } });

    expect(line).toContain(ACCESS_TOKEN);
  });
});
