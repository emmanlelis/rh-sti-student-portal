/**
 * The rule that makes a live-database suite safe to run from a developer laptop.
 *
 * Both halves are deliberate. `testDatabaseUrl` rewrites whatever the operator
 * configured into its `_test` sibling, so the tests can never point at the working
 * database by accident; `assertTestDatabase` then re-checks the URL that actually
 * reached the process before anything destructive runs. The second check is the one
 * that matters - it is independent of the first, so a bug or an override in the
 * config file cannot silently aim `TRUNCATE` at `rh_sti_id`.
 *
 * The check is an exact name, not a suffix. A suffix rule would accept any database
 * that happens to end in `_test` - a scratch database, a renamed copy of the working
 * one, the RFID ledger's own target on a machine where it was never provisioned - and
 * the thing being protected against is precisely a name that looks right.
 */

export const TEST_DATABASE_SUFFIX = '_test';

/**
 * Every database any suite in this repository is permitted to write to, spelled out.
 * `rh_sti_id_rfid_test` is here because the RFID suite truncates nothing and still has to
 * prove which database it is standing in before it inserts evidence it can never remove.
 */
export const TEST_DATABASE_NAMES = ['rh_sti_id_test', 'rh_sti_id_rfid_test'] as const;
export type TestDatabaseName = (typeof TEST_DATABASE_NAMES)[number];

/** The name a suite may write to, or a failure that names both the offender and the rule. */
export function assertAllowedTestDatabaseName(name: string): string {
  if (!(TEST_DATABASE_NAMES as readonly string[]).includes(name)) {
    throw new Error(
      `Refusing to run integration tests against "${name}". Only ${TEST_DATABASE_NAMES.join(
        ' and ',
      )} may be written to by this repository's suites.`,
    );
  }
  return name;
}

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
  assertAllowedTestDatabaseName(target);

  const parsed = new URL(configured);
  parsed.pathname = `/${target}`;
  return parsed.toString();
}

/** Throws unless this connection string names one of the two test databases, exactly. */
export function assertTestDatabase(url: string | undefined): string {
  if (!url) {
    throw new Error(
      'The integration suite expected DATABASE_URL to be injected by its vitest config, but it is empty.',
    );
  }

  assertAllowedTestDatabaseName(databaseNameOf(url));
  return url;
}

/** A connection string may carry a password, so error text never prints one. */
function redact(url: string): string {
  return url.replace(/(:\/\/[^:/@]+):[^@]*@/u, '$1:***@');
}
