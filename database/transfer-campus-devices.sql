-- database/transfer-campus-devices.sql
--
-- Gives the production database the two campus readers that are already flashed and already working,
-- without re-provisioning them.
--
-- The whole deployment starts from an empty dataset, and this is the one table that crosses over. What
-- the two readers actually say at the door is set by backend/src/modules/campus/credentials.ts: the
-- ESP32 presents `X-Device-Id` and `X-Device-Key`, where the key is the plaintext secret printed once by
-- `db:provision-device`, held in the firmware's config.h and stored in no database at all. The server
-- hashes that presented key with SHA-256 and compares the result to the row's `secret_digest`. So the
-- digest is the verifier, not the credential: it is what a correct key is checked against, and holding
-- it does not let anyone authenticate, because answering it takes a SHA-256 preimage.
--
-- That is also precisely why the pair (id, digest) is the thing that has to cross. Reproduce the
-- verifier in the new database and the keys the ESP32s already carry pass again unchanged - no reflash,
-- no re-provisioning, no rotation. Run `db:provision-device` instead and the answer to "keep the
-- credentials" is no: that script demands the word ROTATE, mints a different key and overwrites
-- `secret_digest`, which leaves both readers presenting a key that no longer hashes to anything on file.
--
-- WHY THIS FILE READS A CSV INSTEAD OF COPYING THE TABLE ITSELF
--
-- `INSERT INTO ... SELECT FROM campus_devices` cannot reach another database. PostgreSQL resolves
-- every relation through the connection you are on, so `rh_sti_id_fresh.campus_devices` is not a
-- thing a query in `rh_sti_id_prod` can name. The ways around it all cost more than they are worth
-- here: `dblink` or a foreign-data wrapper means installing an extension and leaving a live
-- cross-database path with stored credentials on a server that holds student records, and `postgres_fdw`
-- is the same objection with a longer name. Piping `pg_dump | psql` gets the data across but skips the
-- step where a person reads what is about to be inserted.
--
-- So the extract happens client-side, into a file, and this file is the load:
--
--   1. Export, READ ONLY against whichever database holds the readers today (measured on 2026-12-01:
--      rh_sti_id_fresh, two devices). psql prompts for the password; nothing is printed to the screen.
--      Forward slashes, and a folder outside the repository:
--
--        "C:\Program Files\PostgreSQL\16\bin\psql.exe" -h 127.0.0.1 -U <role> -d rh_sti_id_fresh \
--          -c "\copy (SELECT id, name, location, direction, secret_digest, dedupe_seconds, \
--                   created_at, updated_at FROM campus_devices ORDER BY direction) \
--                 TO 'C:/rh-sti/prod/staging/campus_devices.csv' WITH (FORMAT csv, HEADER true)"
--
--      The source database is not modified by this: `\copy` is a client-side COPY, and the SELECT that
--      feeds it takes only an access-share lock.
--
--   2. Look at the file. It holds all eight columns of those rows, `secret_digest` among them. The
--      digest is not the key and not a way through the door - the readers present the key, which this
--      file has no copy of - but it is still the verifier, so keep it out of the repository and delete
--      the CSV once step 3 has committed. What makes it worth deleting is that it names the readers,
--      their ids and their provisioning dates, and it is a second, unprotected copy of the one column
--      the schema exists to hash: a digest in a plain file is what someone tests candidate keys against
--      offline, at their leisure, rather than a line only psql ever saw.
--
--   3. Load it here. Dry run first (Git Bash, from the repository root, after dot-sourcing
--      deploy/prod-env.ps1 so psql is pointed at production by default):
--
--        psql -v csv='C:/rh-sti/prod/staging/campus_devices.csv' \
--             -f database/transfer-campus-devices.sql
--
--      It prints the database it is talking to, the rows it read, and what it would insert - and then
--      rolls all of it back. Nothing changes. When the names on the screen are the readers you meant:
--
--        psql -v csv='C:/rh-sti/prod/staging/campus_devices.csv' \
--             -v confirm_transfer=COMMIT-DEVICE-TRANSFER \
--             -f database/transfer-campus-devices.sql
--
-- That phrase is the only difference between the two runs, and it is checked before the first INSERT,
-- exactly as database/dev-clear-records.sql checks its own: absent means dry run, present-but-wrong
-- means stop and say so rather than quietly doing nothing.

\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Am I standing in the right database?
--
-- The same reasoning the harness applies to a `_test` suffix: a script that inserts configuration has
-- to fail loudly on a wrong connection string rather than politely add two doors to somebody's
-- development data. Production is the only name this file accepts.
-- ---------------------------------------------------------------------------
DO $target$
BEGIN
  IF current_database() <> 'rh_sti_id_prod' THEN
    RAISE EXCEPTION
      'Refusing to run against "%". This file writes into the production database rh_sti_id_prod only.',
      current_database()
      USING ERRCODE = 'check_violation';
  END IF;

  IF to_regclass('public.campus_devices') IS NULL THEN
    RAISE EXCEPTION
      'campus_devices does not exist here yet - run npm run db:migrate before transferring devices.';
  END IF;
END
$target$;

-- ---------------------------------------------------------------------------
-- 1. Inputs and the mode of this run.
-- ---------------------------------------------------------------------------
\if :{?csv}
\else
\set csv ''
\endif

SELECT ('' = :'csv') AS missing_csv \gset
\if :missing_csv
\echo 'Refusing: no staging file. Pass  -v csv=C:/rh-sti/prod/staging/campus_devices.csv'
\echo 'Export it first with the read-only command in the header of this file.'
ROLLBACK;
\quit
\endif

\if :{?confirm_transfer}
\else
\set confirm_transfer ''
\endif

SET rh_sti.confirm_transfer = :'confirm_transfer';

DO $confirm$
DECLARE
  given text := coalesce(current_setting('rh_sti.confirm_transfer', true), '');
BEGIN
  IF given NOT IN ('', 'COMMIT-DEVICE-TRANSFER') THEN
    RAISE EXCEPTION
      'Refusing to run: the confirmation % is not a phrase this file knows. '
      'Leave out -v confirm_transfer for a dry run, or write it exactly as -v confirm_transfer=COMMIT-DEVICE-TRANSFER.',
      quote_literal(given)
      USING ERRCODE = 'check_violation';
  END IF;
END
$confirm$;

-- Read from the same connection that will do the work, so the run cannot announce one mode and finish
-- with the other.
SELECT (coalesce(current_setting('rh_sti.confirm_transfer', true), '') = 'COMMIT-DEVICE-TRANSFER') AS will_commit \gset

\if :will_commit
\echo '*** CONFIRMED. The rows listed in step 4 are committed at the end of this file. ***'
\else
\echo '*** DRY RUN. Nothing is committed; the last statement is ROLLBACK. ***'
\endif

-- ---------------------------------------------------------------------------
-- 2. Read the staging file.
--
-- Explicit column list on both sides, in one fixed order, because a CSV is positional: the export
-- SELECT and this \copy agree by spelling the columns out rather than by trusting `SELECT *` to have
-- stayed still. The table is TEMP with ON COMMIT DROP, so the staged copy exists only inside this
-- transaction and disappears with whichever way it ends.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE staged_campus_devices (
  id              uuid PRIMARY KEY,
  name            text NOT NULL,
  location        text,
  direction       text NOT NULL,
  secret_digest   text NOT NULL,
  dedupe_seconds  integer NOT NULL,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
) ON COMMIT DROP;

\copy staged_campus_devices (id, name, location, direction, secret_digest, dedupe_seconds, created_at, updated_at) FROM :'csv' WITH (FORMAT csv, HEADER true)

-- ---------------------------------------------------------------------------
-- 3. Shape checks, before anything is offered to the real table.
--
-- Every constraint campus_devices itself enforces is stated here too. That is duplication on purpose:
-- a violation from the table arrives as a bare unique-constraint error after the CSV has already been
-- accepted, and says nothing about which row or why. An empty file is the same class of mistake as a
-- wrong one, so it stops the run as well.
-- ---------------------------------------------------------------------------
DO $shape$
DECLARE
  staged integer;
  bad text;
BEGIN
  SELECT count(*) INTO staged FROM staged_campus_devices;

  IF staged = 0 THEN
    RAISE EXCEPTION 'The staging file holds no rows. Re-run the export in the header of this file.';
  END IF;

  SELECT string_agg(detail, '; ' ORDER BY detail)
    INTO bad
    FROM (
      SELECT 'name is blank for ' || id AS detail
        FROM staged_campus_devices WHERE length(btrim(name)) = 0
      UNION ALL
      SELECT 'location is blank for ' || name
        FROM staged_campus_devices WHERE location IS NOT NULL AND length(btrim(location)) = 0
      UNION ALL
      SELECT 'direction ''' || direction || ''' is not in/out for ' || coalesce(nullif(btrim(name), ''), id::text)
        FROM staged_campus_devices WHERE direction NOT IN ('in', 'out')
      UNION ALL
      SELECT 'secret_digest is not 64 lowercase hex characters for ' || name
        FROM staged_campus_devices WHERE secret_digest !~ '^[0-9a-f]{64}$'
      UNION ALL
      SELECT 'dedupe_seconds ' || dedupe_seconds || ' is outside 1-3600 for ' || name
        FROM staged_campus_devices WHERE dedupe_seconds NOT BETWEEN 1 AND 3600
      UNION ALL
      SELECT 'two staged rows share the name ' || name
        FROM staged_campus_devices GROUP BY name HAVING count(*) > 1
      UNION ALL
      SELECT 'two staged rows share one credential digest'
        FROM staged_campus_devices GROUP BY secret_digest HAVING count(*) > 1
    ) shapes;

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'The staging file does not match what campus_devices accepts: %.', bad
      USING ERRCODE = 'check_violation';
  END IF;
END
$shape$;

-- ---------------------------------------------------------------------------
-- 4. What is about to be registered. Read this before step 6 is allowed to commit.
--
-- secret_digest is deliberately absent: there is no reason for a hash to scroll past an operator, and
-- nothing in this check needs it. The name and the direction are what a person is confirming here, and
-- the digest - the verifier the server compares a presented key against - has no business living in
-- terminal scrollback, a captured transcript, or a screenshot of a working door.
-- ---------------------------------------------------------------------------
\echo ''
\echo '=== The readers being registered (digest column not shown) ==='

SELECT id,
       name,
       coalesce(location, '-')  AS location,
       direction,
       dedupe_seconds,
       created_at                AS provisioned_on
  FROM staged_campus_devices
 ORDER BY direction, name;

-- The one thing that cannot be undone by a rollback: production already has doors. Two rows answering
-- to one name, or a digest already on file, means this transfer was aimed at a database that was
-- provisioned already - which is the situation the ROTATE word in db:provision-device is there to warn
-- about, and the reason it is not the right tool here.
DO $collision$
DECLARE
  existing integer;
BEGIN
  SELECT count(*) INTO existing FROM campus_devices;

  IF existing > 0 THEN
    RAISE EXCEPTION
      'campus_devices already holds % row(s) in %. Refusing to add readers to a database that has them - a duplicate name or digest would break the gate that is working.',
      existing, current_database();
  END IF;
END
$collision$;

-- ---------------------------------------------------------------------------
-- 5. Insert.
--
-- created_at and updated_at are carried over rather than defaulted: the row should say when the reader
-- was actually provisioned, and the BEFORE UPDATE trigger that owns updated_at does not answer to an
-- INSERT. The id is carried over too, which is the entire point - it is what the firmware sends.
-- ---------------------------------------------------------------------------
INSERT INTO campus_devices (id, name, location, direction, secret_digest, dedupe_seconds, created_at, updated_at)
  SELECT id, name, location, direction, secret_digest, dedupe_seconds, created_at, updated_at
    FROM staged_campus_devices
   ORDER BY direction, name;

-- ---------------------------------------------------------------------------
-- 6. Read-back. In a dry run this reads the uncommitted rows and then they go away; in a confirmed run
--    it is what the gate will authenticate against from now on.
-- ---------------------------------------------------------------------------
\echo ''
\echo '=== campus_devices after this file ==='

SELECT count(*) AS readers,
       count(*) FILTER (WHERE direction = 'in')  AS entrance,
       count(*) FILTER (WHERE direction = 'out') AS exit_door,
       string_agg(name || ' [' || direction || ']', ', ' ORDER BY direction, name) AS registered
  FROM campus_devices;

\echo ''
\if :will_commit
\echo '=== COMMITTING. Delete the staging CSV now: C:/rh-sti/prod/staging/campus_devices.csv ==='
COMMIT;
\else
\echo '=== DRY RUN: ROLLBACK. Production has no readers yet, exactly as it did a moment ago. ==='
\echo '    To make it real, run the same command with:'
\echo '    -v confirm_transfer=COMMIT-DEVICE-TRANSFER'
ROLLBACK;
\endif
