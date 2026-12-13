import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { parseTrustProxySetting, type TrustProxySetting } from './trust-proxy.js';
import { resolveStorageSettings, type StorageSettings } from './storage-settings.js';

/**
 * Configuration is validated once, at boot, and never read from `process.env`
 * anywhere else. A typo in `.env` therefore fails fast with a readable message
 * instead of surfacing as an undefined deep inside a request handler.
 */

/**
 * The backend package root, found by walking up until the manifest says so.
 *
 * This file is imported from two places at two different depths. Under `tsx` it is
 * `backend/src/config/env.ts`, where `../../` is `backend/`. tsup then emits a single flat
 * `backend/dist/server.js` with these same expressions inlined, and from there `../../` is the
 * repository root - so the built process reads the wrong `.env` and, worse, puts a relative
 * `STORAGE_DIR` outside the backend tree. Measured in the shipped bundle: `new URL("../../", …)`
 * resolves to the repository root while the sources resolve the same text to `backend/`.
 *
 * Asking the filesystem which directory declares itself to be `@rh-sti/backend` is correct from
 * either depth, and stays correct if the bundler's output layout changes under us.
 */
function findPackageRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url));

  for (;;) {
    const manifest = join(directory, 'package.json');
    if (existsSync(manifest) && manifestNamesBackend(manifest)) return directory;

    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  // No guess. Every value hung off this path is a place student files are written or a config file
  // is read from, so an answer that is merely plausible is the failure mode this whole function
  // exists to avoid.
  throw new Error(
    'Cannot locate the backend package root: no ancestor package.json names @rh-sti/backend.',
  );
}

function manifestNamesBackend(manifestPath: string): boolean {
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8')).name === '@rh-sti/backend';
  } catch {
    return false;
  }
}

/**
 * Package root of the backend. Defaults that must not depend on the process working directory - and
 * the development `.env` below - hang off this.
 */
export const backendRoot = findPackageRoot();

const envPath = join(backendRoot, '.env');

/**
 * Reads `backend/.env`, which is the developer's file, and skips it entirely in production.
 *
 * The skip is the point. A production process is configured by the environment its launcher hands
 * it (`node --env-file=C:\rh-sti\prod\production.env`, a service manager, a shell that dot-sourced
 * `deploy/prod-env.ps1`) - all of which land in `process.env` before this module runs. This loader
 * never overwrites a key that is already set, so the two mechanisms do not fight; what they would
 * otherwise do is collaborate on a half-written production file. Omit one line from it - most easily
 * `STORAGE_DIR`, since the development value is a relative path that looks harmless - and the missing
 * key is quietly filled from `backend/.env`, which points at `rh_sti_id_fresh` and
 * `storage/uploads-fresh`. A production API writing student photos into the development upload tree
 * is not a failure anyone notices on the day it happens, so production does not read that file at
 * all: a key that is genuinely missing now fails in `EnvSchema` instead.
 */
function loadLocalEnvFile(): void {
  if (process.env.NODE_ENV === 'production') return;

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
   * Password attempts allowed per client address before the throttle bites, shared by sign-in and
   * registration because a guessing run alternates those doors and one counter per door would double its
   * budget. 20 per 15 minutes is roughly what a morning of sign-ins and mistypes costs an office; it is
   * still far too few for a run at argon2-hashed passwords. A test suite raises it rather than
   * special-casing the code.
   */
  LOGIN_ATTEMPTS_PER_WINDOW: z.coerce.number().int().min(1).max(100_000).default(20),

  /**
   * The second factor's own budget, deliberately not paid out of the password's.
   *
   * An administrator with a device spends one hit on each half of a sign-in, so a single shared counter
   * made the strongest credential the most expensive one to use and the first to lock the office out. The
   * six digits still need a ceiling - three window values are live out of a million, so ten refusals per
   * quarter hour is a futile guessing run - but it is a different attacker's problem than a guessed
   * password, and counting them together charged the honest one for both.
   */
  TOTP_VERIFY_ATTEMPTS_PER_WINDOW: z.coerce.number().int().min(1).max(100_000).default(10),

  /**
   * Taps one reader may report per minute.
   *
   * The budget is per device rather than per address because the two doors share one switch and one
   * address: an address counter would let a busy entrance spend the exit's allowance. 120 is two taps a
   * second, which is more than a queue moving at a walk, so a real gate never meets it while a script
   * spraying keys at one header does. A test suite or a busy first day raises it rather than
   * special-casing the code.
   */
  CAMPUS_SCAN_ATTEMPTS_PER_WINDOW: z.coerce.number().int().min(1).max(100_000).default(120),

  /**
   * Private directory for student photos and signatures. A relative value resolves
   * against the backend package root rather than the process working directory, so
   * `npm run dev` from the repository root and a service unit with its own
   * WorkingDirectory both point at the same files.
   */
  STORAGE_DIR: z.string().trim().min(1).default('storage/uploads'),

  /**
   * Which storage provider holds the bytes: the private directory above, or an S3-compatible
   * bucket (Supabase Storage for the hosted pilot).
   *
   * The default is local-disk on purpose - development, the instructor demo and every
   * integration suite run against the directory, and a machine with no `S3_*` lines must keep
   * working. Setting `s3` is what makes the four `S3_` keys below required; an incomplete
   * bucket configuration fails in the boot log rather than on a student's upload.
   */
  STORAGE_PROVIDER: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .default('local-disk'),

  S3_BUCKET: z.string().trim().optional(),
  S3_REGION: z.string().trim().optional(),

  /**
   * The bucket endpoint, for anything that is not AWS itself. Supabase serves S3 at
   * `https://<project-ref>.storage.supabase.co/storage/v1/s3`, and that path is why the value
   * keeps its pathname rather than being reduced to a host.
   */
  S3_ENDPOINT_URL: z.string().trim().optional(),

  /**
   * The two halves of the storage access key. Both are optional at schema level because
   * `local-disk` needs neither; `resolveStorageSettings` below insists on both whenever the
   * provider is `s3`, and no message it can print repeats either value.
   */
  S3_ACCESS_KEY_ID: z.string().trim().optional(),
  S3_SECRET_ACCESS_KEY: z.string().trim().optional(),

  /**
   * Serve the built portal from this process, so the API and the pages share one origin.
   *
   * Off by default: the laptop's development pair runs Vite on 5173 and proxies `/api` here, and a process
   * that also served a stale `frontend/dist` would answer a student address with yesterday's bundle. The
   * hosted pilot is the one place both halves live in one process, which is what keeps the `sameSite:
   * 'strict'` refresh cookie first-party and lets `VITE_API_BASE_URL` stay empty.
   */
  SERVE_FRONTEND_DIST: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .pipe(z.union([z.literal('true'), z.literal('false')]))
    .optional(),

  /**
   * Where that bundle is, relative to the backend package root or absolute.
   *
   * The default is the repository's own `frontend/dist`. A hosted container overrides it because the build
   * step and the runtime directory are not the same place there; an absolute value passes through untouched.
   */
  FRONTEND_DIST_DIR: z.string().trim().min(1).default('../frontend/dist'),

  /**
   * Which proxies' `X-Forwarded-For` this process believes, because the rate limiters key on `request.ip`.
   *
   * `loopback` is the answer for the laptop, where Caddy runs beside the API. A hosted pilot is reached
   * through somebody else's proxy and has to name every hop that appends to the header - `cloudflare` for the
   * published edge ranges, plus the address or network the inner proxy connects from - or every visitor is
   * counted as one client and one busy student spends the whole school's sign-in budget. `uniquelocal` is not
   * a shortcut past that: it is the ranges `proxy-addr` calls private, which stop short of the 100.64/10
   * carrier-grade space a hosted platform's proxy may well connect from. Blanket values and hop counts are
   * refused at boot; see `config/trust-proxy.ts`.
   */
  TRUST_PROXY: z.string().trim().default('loopback'),

  /**
   * Whether this process serves the administrator-accounts surface (`/api/v1/admins`).
   *
   * The student portal and the office's admin app are the same backend image, so every route the code
   * mounts exists on both unless something says otherwise. This is the thing that says otherwise for the
   * one group of routes that manages the office's own logins: an endpoint that adds an administrator is
   * worth attacking even when nobody has a token yet, and the public portal has no business answering it.
   *
   * Off by default, and the public service never sets it - so a request to `/admins` there is an ordinary
   * 404, the same answer as for a path that was never written. The hosted admin service turns it on, and
   * only there.
   */
  ADMIN_MANAGEMENT_ENABLED: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .pipe(z.union([z.literal('true'), z.literal('false')]))
    .optional(),

  /**
   * Whether an administrator must bind an authenticator before this service lets them work.
   *
   * The third knob on the same two-service decision as `ADMIN_MANAGEMENT_ENABLED`, and for the same reason:
   * the office's app and the student portal are one image, so a rule about the office has to be a setting
   * rather than a route table. What it changes is not whether a code is asked for at sign-in - that is
   * already the account's own `totp_enabled_at` - but whether *not having a device at all* is a state this
   * deployment tolerates. On the hosted portal, a password alone is a single factor standing between the
   * internet and the review queue, so the service refuses every administrative operation until a key has
   * been proven against a live code.
   *
   * Off by default. The laptop's development pair and the public student portal change nothing: an
   * administrator who has not enrolled is an ordinary account with an optional extra, which is the ruling
   * those deployments already run under. Turning it on is not a lock-out, and that is deliberate: an account
   * with no device still signs in with its password - `login` only demands a code once one is bound - and
   * reaches the enrollment endpoints, which this gate exempts. What the switch stops is the work, not the way
   * in, so an office that turns it on mid-morning binds its device and carries on rather than telephoning
   * somebody with server access.
   */
  ADMIN_TOTP_REQUIRED: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .pipe(z.union([z.literal('true'), z.literal('false')]))
    .optional(),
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

/**
 * Whether the administrator-accounts routes are mounted at all.
 *
 * Read once, like every other setting here, because a route table that could change between requests is a
 * route table nobody can reason about. Unset means off, and off means the paths are not mounted rather
 * than mounted and refusing: the public portal's 404 for `/admins` is the same 404 it gives for a path
 * that does not exist, which is the correct amount to tell the internet.
 */
export const adminManagementEnabled: boolean = env.ADMIN_MANAGEMENT_ENABLED === 'true';

/**
 * Whether this service requires its administrators to hold a bound authenticator.
 *
 * Read once, for the reason above: a rule that could change between two requests is a rule nobody can audit.
 * Unset means off, and off means the gate is not installed at all rather than installed and agreeing - no
 * bearer token is decoded, no account is read, so a deployment that leaves this alone pays nothing for it.
 */
export const adminTotpRequired: boolean = env.ADMIN_TOTP_REQUIRED === 'true';

export const accessTokenTtlSeconds: number = env.ACCESS_TOKEN_TTL_SECONDS;
export const refreshTokenTtlMs: number = env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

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

/**
 * Which provider the process uses, and the bucket settings when that provider is an object store.
 *
 * `storageRoot` above stays resolved even for `s3`: it is what the disk provider would use, what
 * the development `.env` still points at, and what the integration suites write through. What
 * changes with the provider is only who is asked for the bytes.
 */
export const storageSettings: StorageSettings = resolveStorageSettings(env);

/**
 * Whether this process also serves the portal's own files, and which ones.
 *
 * The directory is only checked when serving is on, and then checked hard: a pilot that starts without its
 * bundle answers every student address with the API's JSON 404, which reads as a dead application rather
 * than as a missing build step. Failing in the start-up log names the command that fixes it.
 */
export const servePortal: boolean = env.SERVE_FRONTEND_DIST === 'true';

function portalDistDirectory(): string | null {
  if (!servePortal) return null;

  const candidate = resolve(backendRoot, env.FRONTEND_DIST_DIR);

  if (!existsSync(join(candidate, 'index.html'))) {
    throw new Error(
      `SERVE_FRONTEND_DIST is true but ${candidate} holds no index.html. ` +
        'Build the surface first: npm run build:student -w @rh-sti/frontend.',
    );
  }

  return candidate;
}

export const portalDistRoot: string | null = portalDistDirectory();

/**
 * The validated `trust proxy` value, resolved once at boot for the same reason as everything else here:
 * a configuration line the process cannot make sense of is a deployment mistake, and the cheapest moment
 * to say so is before anything is listening.
 */
export const trustProxySetting: TrustProxySetting = parseTrustProxySetting(env.TRUST_PROXY);
