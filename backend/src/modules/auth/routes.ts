import { Router } from 'express';
import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';

import { ERROR_CODES } from '../../http/errors.js';
import { requirePrincipal } from '../../http/request-context.js';
import { parseBody } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import {
  REFRESH_COOKIE_NAME,
  clearedRefreshCookieOptions,
  refreshCookieOptions,
} from './refresh-token.js';
import { readCookie } from '../../http/cookies.js';
import { changePasswordSchema, loginSchema, registerStudentSchema } from './schemas.js';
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
};

export function createAuthRouter(options: AuthRouterOptions): Router {
  const { service } = options;
  const router = Router();

  // Only credential endpoints are throttled. Applying this to /refresh too would lock
  // a normal user out of their own session whenever the tab was left open.
  const credentialsLimiter = rateLimit({
    windowMs: fifteenMinutesMs,
    limit: options.loginAttemptsPerWindow ?? 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: {
        code: ERROR_CODES.tooManyRequests,
        message: 'Too many attempts. Wait before trying again.',
      },
    },
  });

  router.post('/register', credentialsLimiter, async (request, response) => {
    const form = parseBody(request, registerStudentSchema);
    const { session, refreshToken } = await service.registerStudent(form, clientOf(request));

    writeRefreshCookie(response, refreshToken.token, refreshToken.expiresAt);
    response.status(201).json(session);
  });

  router.post('/login', credentialsLimiter, async (request, response) => {
    const form = parseBody(request, loginSchema);
    const { session, refreshToken } = await service.login(form, clientOf(request));

    writeRefreshCookie(response, refreshToken.token, refreshToken.expiresAt);
    response.json(session);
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

  return router;
}
