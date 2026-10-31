import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { cookieIsSecure, refreshTokenTtlMs } from '../../config/env.js';

/**
 * Refresh tokens are opaque, high-entropy random values. Only their SHA-256 digest
 * is stored, so a database leak cannot be replayed against the API, and no signing
 * key is involved - unlike the access token these values are never trusted without a
 * lookup.
 */
export const REFRESH_COOKIE_NAME = 'rh_sti_rt';

/** Path-scoped to the auth endpoints: other routes never receive this cookie. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

const TOKEN_BYTES = 32;

export type IssuedRefreshToken = {
  readonly token: string;
  readonly tokenHash: string;
  readonly familyId: string;
  readonly expiresAt: Date;
};

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function issueRefreshToken(now: Date = new Date()): IssuedRefreshToken {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');

  return {
    token,
    tokenHash: hashRefreshToken(token),
    familyId: randomUUID(),
    expiresAt: new Date(now.getTime() + refreshTokenTtlMs),
  };
}

/** Continues an existing rotation lineage instead of starting a new one. */
export function issueRefreshTokenInFamily(
  familyId: string,
  now: Date = new Date(),
): Omit<IssuedRefreshToken, 'familyId'> & { familyId: string } {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');

  return {
    token,
    tokenHash: hashRefreshToken(token),
    familyId,
    expiresAt: new Date(now.getTime() + refreshTokenTtlMs),
  };
}

export function refreshCookieOptions(expiresAt: Date) {
  return {
    httpOnly: true,
    secure: cookieIsSecure,
    sameSite: 'strict' as const,
    path: REFRESH_COOKIE_PATH,
    maxAge: Math.max(0, expiresAt.getTime() - Date.now()),
  };
}

export function clearedRefreshCookieOptions() {
  return {
    httpOnly: true,
    secure: cookieIsSecure,
    sameSite: 'strict' as const,
    path: REFRESH_COOKIE_PATH,
    maxAge: 0,
  };
}
