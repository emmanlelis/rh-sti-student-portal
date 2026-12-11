import { Router } from 'express';
import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';

import { ERROR_CODES } from '../../http/errors.js';
import { requirePrincipal } from '../../http/request-context.js';
import { parseBody } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import {
  REFRESH_COOKIE_NAME,
  clearedRefreshCookieOptions,
  refreshCookieOptions,
} from './refresh-token.js';
import { readCookie } from '../../http/cookies.js';
import {
  adminPasswordResetSchema,
  changePasswordSchema,
  loginSchema,
  registerStudentSchema,
  totpDisableSchema,
  totpEnableSchema,
  totpVerifySchema,
} from './schemas.js';
import type { AuthService, SessionClient } from './service.js';

/**
 * Sign-in, sign-out and the session around them.
 *
 * The access token is returned in the body for the client to send as a bearer header;
 * only the refresh token is a cookie, scoped to this router's path so no other
 * endpoint ever receives it. Every response that mints or burns a session goes through
 * `writeRefreshCookie`, so there is one place that decides cookie attributes.
 */

const fifteenMinutesMs = 15 * 60 * 1000;

function clientOf(request: Request): SessionClient {
  return {
    userAgent:
      typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
    // `req.ip` honours the app's trust-proxy setting, which is why the raw socket
    // address is never used here.
    ipAddress: request.ip ?? null,
  };
}

function writeRefreshCookie(
  response: Response,
  token: string | null,
  expiresAt: Date | null,
): void {
  if (token && expiresAt) {
    response.cookie(REFRESH_COOKIE_NAME, token, refreshCookieOptions(expiresAt));
    return;
  }
  response.clearCookie(REFRESH_COOKIE_NAME, clearedRefreshCookieOptions());
}

export type AuthRouterOptions = {
  readonly service: AuthService;
  /** Set high in tests; the default throttles credential guessing per client address. */
  readonly loginAttemptsPerWindow?: number;
  /** Set high in tests; the default throttles code guessing per client address, on its own budget. */
  readonly totpVerifyAttemptsPerWindow?: number;
};

export function createAuthRouter(options: AuthRouterOptions): Router {
  const { service } = options;
  const router = Router();

  // Only credential endpoints are throttled. Applying this to /refresh too would lock
  // a normal user out of their own session whenever the tab was left open.
  const tooManyAttempts = {
    error: {
      code: ERROR_CODES.tooManyRequests,
      message: 'Too many attempts. Wait before trying again.',
    },
  };

  const credentialsLimiter = rateLimit({
    windowMs: fifteenMinutesMs,
    limit: options.loginAttemptsPerWindow ?? 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: tooManyAttempts,
  });

  /**
   * The second factor's counter, kept separate from the password's.
   *
   * Two things made sharing the first counter wrong. An honest administrator pays for both halves of a
   * sign-in out of one allowance, so the account with a device - the more secure one - was the first to be
   * locked out of the building; and the two doors bound different guesses, a password against the whole
   * lifetime of a hash versus six digits against a thirty-second window. Each door now spends its own
   * budget, and neither is unthrottled: a client address still meets `TOO_MANY_REQUESTS` at both.
   */
  const totpLimiter = rateLimit({
    windowMs: fifteenMinutesMs,
    limit: options.totpVerifyAttemptsPerWindow ?? 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: tooManyAttempts,
  });

  router.post('/register', credentialsLimiter, async (request, response) => {
    const form = parseBody(request, registerStudentSchema);
    const { session, refreshToken } = await service.registerStudent(form, clientOf(request));

    writeRefreshCookie(response, refreshToken.token, refreshToken.expiresAt);
    response.status(201).json(session);
  });

  router.post('/login', credentialsLimiter, async (request, response) => {
    const form = parseBody(request, loginSchema);
    const outcome = await service.login(form, clientOf(request));

    // The two-step administrator sign-in. Nothing is set on the response but the ticket: no cookie, no
    // access token, so this branch is a door that has not opened rather than a room that is partly entered.
    if (outcome.kind === 'mfa') {
      response.json({
        mfaRequired: true,
        challenge: outcome.challenge,
        expiresInSeconds: outcome.expiresInSeconds,
      });
      return;
    }

    const { session, refreshToken } = outcome;
    writeRefreshCookie(response, refreshToken.token, refreshToken.expiresAt);
    response.json(session);
  });

  /**
   * The second half of an administrator sign-in.
   *
   * Throttled on its own counter, not the password's: it is a different secret with a different guessing
   * problem, and an administrator who has to type both should not spend one allowance twice. A stale ticket
   * and a wrong code arrive as two different answers - one sends the office back to the password, the other
   * to the next code - and the rate limit is what stops either from being asked a thousand times.
   */
  router.post('/totp/verify', totpLimiter, async (request, response) => {
    const form = parseBody(request, totpVerifySchema);
    const { session, refreshToken } = await service.completeMfaLogin(form, clientOf(request));

    writeRefreshCookie(response, refreshToken.token, refreshToken.expiresAt);
    response.json(session);
  });

  /**
   * Enrollment, in three calls the office makes in order.
   *
   * `/setup` answers with a key and an `otpauth://` URI and writes nothing, so closing the tab costs the
   * enrollment and not the account's protection; `/enable` binds the key after a code has matched it; and
   * `/disable` takes it back, signed by a live code, and ends every session the account has. All three sit
   * behind the administrator's own token and can only ever name their caller - the subject of the verified
   * token, never an id from the body - for the same reason `/admin/reset-password` does.
   *
   * No student can hold a binding, and the service refuses one before the database gets the chance to.
   */
  router.post('/totp/setup', authenticate, requireRole('admin'), async (request, response) => {
    response.json(await service.beginTotpSetup(requirePrincipal(request).subject));
  });

  router.post('/totp/enable', authenticate, requireRole('admin'), async (request, response) => {
    const form = parseBody(request, totpEnableSchema);
    response.json(await service.confirmTotpSetup(requirePrincipal(request).subject, form));
  });

  router.post('/totp/disable', authenticate, requireRole('admin'), async (request, response) => {
    const form = parseBody(request, totpDisableSchema);
    const result = await service.disableTotp(requirePrincipal(request).subject, form);

    // The caller's session is among the ones that just died, exactly as it is for a password reset: the
    // account is no longer protected the way it was when the session was opened.
    writeRefreshCookie(response, null, null);
    response.json({ revokedSessions: result.revokedSessions, reauthRequired: true });
  });

  router.post('/refresh', async (request, response) => {
    const raw = readCookie(request, REFRESH_COOKIE_NAME);

    try {
      const { session, refreshToken } = await service.refresh(raw, clientOf(request));
      writeRefreshCookie(response, refreshToken.token, refreshToken.expiresAt);
      response.json(session);
    } catch (error) {
      // A rejected refresh means the lineage is dead: clear the cookie so the browser
      // stops replaying the value that just failed.
      writeRefreshCookie(response, null, null);
      throw error;
    }
  });

  router.post('/logout', async (request, response) => {
    await service.logout(readCookie(request, REFRESH_COOKIE_NAME));
    writeRefreshCookie(response, null, null);
    response.status(204).end();
  });

  router.get('/me', authenticate, async (request, response) => {
    response.json(await service.currentUser(requirePrincipal(request).subject));
  });

  router.post('/change-password', authenticate, async (request, response) => {
    const form = parseBody(request, changePasswordSchema);
    const result = await service.changePassword(requirePrincipal(request).subject, form);

    // The old password no longer opens anything, including this request's own cookie,
    // so the client is told plainly how many sessions were revoked and must sign in.
    writeRefreshCookie(response, null, null);
    response.json({ revokedSessions: result.revokedSessions, reauthRequired: true });
  });

  /**
   * The administrator's own credential, without the current one.
   *
   * This is the one write in the API that replaces a secret it was never given the old value of, and
   * two things keep that narrow: the role gate below, and the fact that the target is the subject of
   * the caller's verified token rather than anything the body or the path can name. Built for the Admin
   * accounts section on 2026-11-24, where the office keeps its single administrator.
   */
  router.post(
    '/admin/reset-password',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const form = parseBody(request, adminPasswordResetSchema);
      const result = await service.resetAdminPassword(
        requirePrincipal(request).subject,
        form.password,
      );

      // The caller's session is among the ones that just died, so the cookie goes with it and the
      // answer says so: this client is signed out and has to come back through the sign-in screen.
      writeRefreshCookie(response, null, null);
      response.json({ revokedSessions: result.revokedSessions, reauthRequired: true });
    },
  );

  return router;
}
