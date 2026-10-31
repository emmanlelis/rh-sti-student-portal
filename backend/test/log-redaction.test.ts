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

  it('redacts a request body that was logged directly', () => {
    const parsed = JSON.parse(
      logThroughRedaction({
        body: { email: 'juan@rh-sti.edu', password: PASSWORD },
      }),
    ) as { body: Record<string, string> };

    expect(parsed.body.password).toBe(REDACTED_SENTINEL);
    expect(parsed.body.email).toBe('juan@rh-sti.edu');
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

  it('documents the one-level wildcard limit rather than pretending it is deep', () => {
    // fast-redact wildcards do not recurse, so a token two levels down is NOT covered.
    // Handlers therefore log ids, not whole objects; this test exists so that
    // limitation is stated somewhere a future reader will hit it.
    const line = logThroughRedaction({ session: { nested: { accessToken: ACCESS_TOKEN } } });

    expect(line).toContain(ACCESS_TOKEN);
  });
});
