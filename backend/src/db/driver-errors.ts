/**
 * The two PostgreSQL failure codes that mean "the database refused because somebody else was
 * there", and nothing else.
 *
 * `40P01` is a deadlock: the detector picked this transaction to break a wait cycle. `55P03` is a
 * lock wait that outlived `lock_timeout`. Both say the same thing about the world - another
 * transaction held what this one needed, and this one was stopped rather than allowed to wait
 * forever - and both are transient in a way a constraint violation is not: re-issued later against
 * the same rows, the very same statement can succeed.
 *
 * That is why exactly these two get an answer of their own and no other SQLSTATE does. `23505` (a
 * unique clash), `23514` (a CHECK) and `22007` (a bad timestamp) describe the *data*, and a client
 * that retries them gets the same refusal with more latency. Those stay mapped where they are
 * understood, by the callers that know which constraint fired - see `isUniqueViolation` and the
 * 23505 branch in the replacement service.
 *
 * This file deliberately imports nothing from the HTTP layer: the terminal error handler reads the
 * predicate here, and the direction of the dependency stays one way.
 */

export const DEADLOCK_DETECTED = '40P01';
export const LOCK_TIMEOUT = '55P03';

const CONTENTION_SQLSTATES: readonly string[] = [DEADLOCK_DETECTED, LOCK_TIMEOUT];

/** The contended SQLSTATE of a driver error, or null when it is not one. */
export function contentionSqlstate(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && CONTENTION_SQLSTATES.includes(code) ? code : null;
}

/**
 * True for a deadlock or a lock timeout only.
 *
 * Reads the driver's `code` property, the same field `probeDatabase` reports and
 * `isUniqueViolation` matches against - never the message, which is server text and differs by
 * locale.
 */
export function isLockContention(error: unknown): boolean {
  return contentionSqlstate(error) !== null;
}
