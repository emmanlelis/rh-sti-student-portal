import { randomBytes } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

/**
 * Configuration is validated once, at boot, and never read from `process.env`
 * anywhere else. A typo in `.env` therefore fails fast with a readable message
 * instead of surfacing as an undefined deep inside a request handler.
 */

const envPath = fileURLToPath(new URL('../../.env', import.meta.url));

function loadLocalEnvFile(): void {
  try {
    // Node's built-in loader; existing process environment always wins, so real
    // env vars (CI, container) are never shadowed by a stale .env file.
    process.loadEnvFile(envPath);
  } catch {
    // Optional: CI and the pre-database scaffold run without one.
  }
}

loadLocalEnvFile();

const DATABASE_URL_PATTERN = /^postgres(ql)?:\/\//;

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  HOST: z.string().min(1).default('127.0.0.1'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  /**
   * Optional at this stage on purpose: the Phase 0 scaffold must boot before a
   * database exists. /health/ready reports the unconfigured state explicitly
   * rather than pretending the service is healthy.
   *
   * A blank value means the same thing as an absent one. `DATABASE_URL=` is how an operator
   * switches the database off in a checked-out `.env`, and the regex would otherwise refuse to
   * boot the whole API over an empty line - or leave the no-database tests dependent on
   * whatever a developer happens to have in their file.
   */
  DATABASE_URL: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z
      .string()
      .trim()
      .regex(DATABASE_URL_PATTERN, 'DATABASE_URL must start with postgres:// or postgresql://')
      .optional(),
  ),

  /** Comma-separated browser origins allowed to call the API. */
  CORS_ORIGIN: z.string().trim().default('http://localhost:5173'),

  /**
   * Signing key for access tokens. Optional in development only: accessTokenSecret
   * below refuses to start a production process without one.
   */
  JWT_SECRET: z.string().trim().min(32, 'JWT_SECRET must be at least 32 characters.').optional(),

  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(60).default(7),

  /** Overrides the cookie Secure flag, for a plain-http LAN demo. */
  COOKIE_SECURE: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .pipe(z.union([z.literal('true'), z.literal('false')]))
    .optional(),

  /**
   * Sign-in and registration attempts allowed per client address before the throttle
   * bites. 10 per 15 minutes is generous for someone who mistypes twice and far too
   * few for a guessing run; a test suite raises it rather than special-casing the code.
   */
  LOGIN_ATTEMPTS_PER_WINDOW: z.coerce.number().int().min(1).max(100_000).default(10),

  /**
   * Credentials consumed only by `npm run db:create-admin`. They stay in this schema so
   * a mistyped email or a weak password fails at boot of that script instead of
   * surfacing as a database CHECK violation.
   */
  ADMIN_EMAIL: z.email().toLowerCase().optional(),
  ADMIN_PASSWORD: z
    .string()
    .min(12, 'ADMIN_PASSWORD must be at least 12 characters.')
    .max(200, 'ADMIN_PASSWORD is too long.')
    .optional(),
  ADMIN_FULL_NAME: z
    .string()
    .trim()
    .min(1, 'ADMIN_FULL_NAME must not be blank.')
    .max(80)
    .optional(),

  /**
   * Private directory for student photos and signatures. A relative value resolves
   * against the backend package root rather than the process working directory, so
   * `npm run dev` from the repository root and a service unit with its own
   * WorkingDirectory both point at the same files.
   */
  STORAGE_DIR: z.string().trim().min(1).default('storage/uploads'),
});

export type Env = z.infer<typeof EnvSchema>;

function parseEnv(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (parsed.success) return parsed.data;

  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || 'environment'}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${details}`);
}

export const env: Env = parseEnv();

export const isProduction = env.NODE_ENV === 'production';
export const isDevelopment = env.NODE_ENV === 'development';

export const corsOrigins: readonly string[] = env.CORS_ORIGIN.split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);

/**
 * A missing JWT_SECRET in development is replaced by a random per-process key, so
 * tokens are genuinely unverifiable after a restart instead of silently accepted
 * under a guessable default. Production must never start without a configured key.
 */
export const usingEphemeralAccessTokenSecret = !env.JWT_SECRET;

if (isProduction && usingEphemeralAccessTokenSecret) {
  throw new Error(
    'JWT_SECRET must be set in production. Refusing to start with an ephemeral signing key.',
  );
}

export const accessTokenSecret: string = env.JWT_SECRET ?? randomBytes(32).toString('base64url');

export const cookieIsSecure: boolean =
  env.COOKIE_SECURE === undefined ? isProduction : env.COOKIE_SECURE === 'true';

export const accessTokenTtlSeconds: number = env.ACCESS_TOKEN_TTL_SECONDS;
export const refreshTokenTtlMs: number = env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

/** Package root of the backend; defaults that must not depend on the process cwd hang off this. */
export const backendRoot = fileURLToPath(new URL('../../', import.meta.url));

function isWithin(candidate: string, directory: string): boolean {
  const normalizedDirectory = resolve(directory);
  return (
    candidate === normalizedDirectory ||
    candidate.startsWith(normalizedDirectory + sep) ||
    candidate.startsWith(normalizedDirectory + '/')
  );
}

export const storageRoot: string = resolve(backendRoot, env.STORAGE_DIR);

/**
 * The storage directory must not sit inside `frontend/`, because that tree is what gets
 * copied to the web server: `frontend/dist` is served and `frontend/public` is copied
 * verbatim, so a photo stored there is a public URL with a student's face on it. The
 * check runs at boot rather than in review - a single mis-typed STORAGE_DIR is otherwise
 * silent until somebody finds the album on the intranet.
 */
if (isWithin(storageRoot, resolve(backendRoot, '..', 'frontend'))) {
  throw new Error(`STORAGE_DIR must not be inside the frontend tree (resolved to ${storageRoot}).`);
}
