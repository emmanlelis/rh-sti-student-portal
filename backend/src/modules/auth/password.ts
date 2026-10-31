import { argon2id, hash, verify, type HashOptions } from 'argon2';

/**
 * argon2id at the OWASP-recommended memory/time/parallelism profile. The parameters
 * are stated explicitly rather than inherited from the library default so that a
 * future dependency upgrade cannot silently weaken stored hashes.
 *
 * The cast is load-bearing. argon2 0.45 types `type` as the algorithm *name*
 * ('argon2id'), but its implementation serialises the digest by indexing
 * `names[type]` with the numeric constant, so passing the documented string throws
 * `id must be a string`. Verified against the installed binding rather than assumed.
 */
export const ARGON2_OPTIONS: HashOptions = {
  type: argon2id as unknown as HashOptions['type'],
  memoryCost: 64 * 1024,
  timeCost: 3,
  parallelism: 4,
};

export async function hashPassword(plainText: string): Promise<string> {
  return hash(plainText, ARGON2_OPTIONS);
}

/** Malformed or non-argon2 hashes return false instead of throwing. */
export async function verifyPassword(hashText: string, plainText: string): Promise<boolean> {
  try {
    return await verify(hashText, plainText);
  } catch {
    return false;
  }
}

/**
 * Computed once at import with the real parameters.
 *
 * When no account matches the submitted email, login still performs a verification
 * against this hash. Without it, "email not found" returns measurably faster than
 * "wrong password", which turns the login form into an account enumeration oracle.
 */
const timingEqualiserHash: Promise<string> = hash(
  'rh-sti-timing-equaliser-not-a-real-password',
  ARGON2_OPTIONS,
);

export async function burnPasswordVerificationTime(plainText: string): Promise<void> {
  try {
    await verify(await timingEqualiserHash, plainText);
  } catch {
    // The result is discarded by design; only the elapsed time matters here.
  }
}
