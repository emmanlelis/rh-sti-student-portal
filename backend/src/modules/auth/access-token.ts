import { SignJWT, jwtVerify } from 'jose';
import type { UserRole } from '@rh-sti/shared';

import { accessTokenSecret, accessTokenTtlSeconds } from '../../config/env.js';

const ISSUER = 'rh-sti-id-api';
const AUDIENCE = 'rh-sti-id-client';

const signingKey = new TextEncoder().encode(accessTokenSecret);

export type Principal = {
  readonly subject: string;
  readonly role: UserRole;
  readonly email: string;
  readonly fullName: string;
};

export class AccessTokenError extends Error {
  constructor(readonly reason: 'expired' | 'invalid') {
    super(reason === 'expired' ? 'Access token has expired.' : 'Access token is not valid.');
    this.name = 'AccessTokenError';
  }
}

/** Short-lived bearer token. Everything in it is information the client may see. */
export async function signAccessToken(
  principal: Principal,
  ttlSeconds = accessTokenTtlSeconds,
): Promise<string> {
  return new SignJWT({ role: principal.role, email: principal.email, name: principal.fullName })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(principal.subject)
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(signingKey);
}

export async function verifyAccessToken(token: string): Promise<Principal> {
  try {
    const { payload } = await jwtVerify(token, signingKey, { issuer: ISSUER, audience: AUDIENCE });

    const subject = typeof payload.sub === 'string' ? payload.sub : null;
    const role = payload.role;
    const email = payload.email;
    const fullName = payload.name;

    if (
      !subject ||
      (role !== 'student' && role !== 'admin') ||
      typeof email !== 'string' ||
      typeof fullName !== 'string'
    ) {
      throw new AccessTokenError('invalid');
    }

    return { subject, role, email, fullName };
  } catch (error) {
    if (error instanceof AccessTokenError) throw error;
    // jose identifies the failure with a stable `code`; `error.name` is derived from
    // the class name and is not safe to switch on once the bundle is minified.
    const code = (error as { code?: string } | null)?.code;
    throw new AccessTokenError(code === 'ERR_JWT_EXPIRED' ? 'expired' : 'invalid');
  }
}
