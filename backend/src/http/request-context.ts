import type { Request } from 'express';
import type { UserRole } from '@rh-sti/shared';

import type { Principal } from '../modules/auth/access-token.js';
import { ERROR_CODES, forbidden, unauthorized } from './errors.js';

/**
 * Per-request state that must not live on the Express object.
 *
 * The authenticated principal is carried in a WeakMap keyed by the request instance
 * instead of being hung off `req`. That keeps the Express request type untouched - no
 * global module augmentation whose behaviour changes between Express versions - while
 * still being impossible to forge from handler input, because the key is the request
 * object itself and only middleware running inside this process can set it.
 *
 * The same store also holds the validated query string, because Express 5 exposes
 * `req.query` as a getter with no setter, so a schema-parsed replacement for it has
 * nowhere else to go.
 */
export type RequestContext = {
  principal: Principal | null;
  /** Non-null only after ownership middleware has resolved the caller's student row. */
  studentId: string | null;
  /** Parsed query strings, memoised per schema so one request can validate twice. */
  validatedQueries: Map<object, unknown>;
};

const contexts = new WeakMap<object, RequestContext>();

function emptyContext(): RequestContext {
  return { principal: null, studentId: null, validatedQueries: new Map() };
}

/** Idempotent: middleware installs it, and anything running outside still gets a record. */
export function requestContextOf(request: Request): RequestContext {
  const existing = contexts.get(request);
  if (existing) return existing;

  const created = emptyContext();
  contexts.set(request, created);
  return created;
}

export function setPrincipal(request: Request, principal: Principal): void {
  requestContextOf(request).principal = principal;
}

export function getPrincipal(request: Request): Principal | null {
  return contexts.get(request)?.principal ?? null;
}

/** For routes behind `authenticate`; the middleware contract means this cannot be null. */
export function requirePrincipal(request: Request): Principal {
  const principal = getPrincipal(request);
  if (!principal) {
    throw unauthorized(ERROR_CODES.unauthorized, 'Sign in is required.');
  }
  return principal;
}

/**
 * Who is acting, and which student row they act on behalf of.
 *
 * Ownership checks need both halves: the role comes from the verified token, and the
 * student id comes from the account link. A bare user id is not enough to decide "is this
 * your photograph", and a role alone is not enough either - two students are both
 * `role: student`.
 */
export type Actor = {
  readonly userId: string;
  readonly role: UserRole;
  /** Null for an administrator; set for a student by `resolveStudentScope`. */
  readonly studentId: string | null;
};

export function requireActor(request: Request): Actor {
  const principal = requirePrincipal(request);
  const context = requestContextOf(request);

  if (principal.role === 'student' && !context.studentId) {
    // Only reachable if a route forgot the middleware. Failing closed is the point: a
    // student with no resolved record must never fall through to an unscoped query.
    throw forbidden('This login is not linked to a student record yet.');
  }

  return {
    userId: principal.subject,
    role: principal.role,
    studentId: principal.role === 'admin' ? null : context.studentId,
  };
}
