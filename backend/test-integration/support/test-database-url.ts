/**
 * The rule that makes a live-database suite safe to run from a developer laptop.
 *
 * Both halves are deliberate. `testDatabaseUrl` rewrites whatever the operator
 * configured into its `_test` sibling, so the tests can never point at the working
 * database by accident; `assertTestDatabase` then re-checks the URL that actually
 * reached the process before anything destructive runs. The second check is the one
 * that matters - it is independent of the first, so a bug or an override in the
 * config file cannot silently aim `TRUNCATE` at `rh_sti_id`.
 */

export const TEST_DATABASE_SUFFIX = '_test';

/** Reads the database name out of `postgres://user:pass@host:port/name`. */
export function databaseNameOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`DATABASE_URL is not a parseable connection string: ${redact(url)}`);
  }

  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (name.length === 0) {
    throw new Error(
      `DATABASE_URL must name the database in its path (postgres://user:pass@host:5432/${name || 'db'}).`,
    );
  }
  return name;
}

/** The test target for a configured URL: the same server, the same role, `_test` appended. */
export function testDatabaseUrl(configured: string | undefined): string {
  if (!configured) {
    throw new Error(
      'DATABASE_URL is not set. Copy backend/.env.example to backend/.env first - the integration suite needs a real server.',
    );
  }

  const name = databaseNameOf(configured);
  const target = name.endsWith(TEST_DATABASE_SUFFIX) ? name : `${name}${TEST_DATABASE_SUFFIX}`;

  const parsed = new URL(configured);
  parsed.pathname = `/${target}`;
  return parsed.toString();
}

/** Throws unless this connection string names a `_test` database. Returns it unchanged. */
export function assertTestDatabase(url: string | undefined): string {
  if (!url) {
    throw new Error(
      'The integration suite expected DATABASE_URL to be injected by vitest.integration.config.ts, but it is empty.',
    );
  }

  const name = databaseNameOf(url);
  if (!name.endsWith(TEST_DATABASE_SUFFIX)) {
    throw new Error(
      `Refusing to run integration tests against "${name}". Only a database whose name ends in ` +
        `"${TEST_DATABASE_SUFFIX}" may be truncated by this suite.`,
    );
  }
  return url;
}

/** A connection string may carry a password, so error text never prints one. */
function redact(url: string): string {
  return url.replace(/(:\/\/[^:/@]+):[^@]*@/u, '$1:***@');
}
