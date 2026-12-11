-- deploy/prod-db-provision.sql
--
-- Creates the two production resources this deployment was designed around, and nothing else:
--
--   role      rh_sti_prod      LOGIN, no superuser/createdb/createrole/replication, NO password in this file
--   database  rh_sti_id_prod   OWNER rh_sti_prod
--   schema    public           GRANT CREATE, USAGE TO rh_sti_prod - in that database, and only there
--
-- Nothing named here is a free choice. deploy/prod-env.ps1:61-62 refuses to load a session whose
-- DATABASE_URL lands on any other database or connects as any other role,
-- database/transfer-campus-devices.sql:82 refuses to write device rows anywhere else, and
-- deploy/production.env.example:43 states both names inside the URL. Those three files and this one are a
-- single agreement about two strings: renaming the production role or database means changing all four,
-- and each of them fails loudly rather than quietly if one is missed.
--
-- WHY THIS FILE DOES NOT LOOK LIKE THE OTHER THREE SQL FILES IN THIS REPOSITORY
--
-- database/dev-clear-records.sql, database/dev-clear-id-transactions.sql and
-- database/transfer-campus-devices.sql each open BEGIN before their first read and close with whichever
-- way the run was authorised, so a dry run is simply a transaction that ends in ROLLBACK. That shape is
-- not available here: PostgreSQL states plainly (sql-createdatabase.html, Notes) that "CREATE DATABASE
-- cannot be executed inside a transaction block", so the one statement this file most needs to be able to
-- undo is the one statement no transaction can contain. Running psql with --single-transaction is
-- therefore not an option either - it would make the file fail on its own middle.
--
-- So the safety comes from a different direction. Everything reversible happens inside one transaction.
-- The irreversible statement happens outside any transaction, at a boundary the file announces before it
-- crosses it, behind a second confirmation token of its own. Every stage before a write re-checks the
-- server it is talking to. The result is a file that cannot be unwound by a rollback, but can be stopped -
-- and only stopped, never compensated - at three named points.
--
-- WHY A HALF-RUN IS NOT A SUPPORTED MODE
--
-- All four inputs on the command line below are required before this file writes anything. A run carrying
-- the two confirmation tokens but no cluster_dir, or one token but not the other, stays a dry run. That is
-- deliberate, and it exists to protect the SECOND run: this file refuses to provision a cluster where
-- rh_sti_prod or rh_sti_id_prod already exists, so a mode that created the role and stopped at the
-- database would leave the operator locked out of finishing the job with the tool that started it. Such a
-- mode would need a resume path, and a resume path would mean reusing a resource this run did not create -
-- which is exactly what the refusal rule forbids. One fully confirmed shot, or nothing.
--
-- HOW IT IS RUN
--
-- The session must be a superuser connected to the postgres maintenance database; stage 0 refuses anything
-- else. The application role is never used here, and no password appears in this file. It must be an
-- INTERACTIVE terminal: stage 6 is psql's \password, which prompts for the new password with the typing
-- hidden, so piping this file or running it from a scheduled job stops there.
--
--   1. Dry run. No flags at all. Nothing is created, altered or dropped:
--
--        & "C:\Program Files\PostgreSQL\16\bin\psql.exe" -h 127.0.0.1 -U postgres -d postgres `
--          -f deploy/prod-db-provision.sql
--
--      Read what it prints: the server version, the port, the data directory, the logged-in role, every
--      database on the cluster, and whether the two objects it is about to create are somehow already
--      there. Check that data directory against this machine before going on.
--
--   2. The real run, with all four values on one command line:
--
--        & "C:\Program Files\PostgreSQL\16\bin\psql.exe" -h 127.0.0.1 -U postgres -d postgres `
--          -v cluster_dir='C:/Program Files/PostgreSQL/16/data' `
--          -v attest_password=PASSWORD-IS-RANDOM-AT-LEAST-32-CHARACTERS `
--          -v confirm_provision=COMMIT-PROD-PROVISION `
--          -v confirm_createdb=COMMIT-PROD-DATABASE-CREATE `
--          -f deploy/prod-db-provision.sql
--
-- The inputs, and what each one is for:
--
--   cluster_dir       the data directory printed in step 1, typed back. Must match the server's own
--                     current_setting('data_directory') exactly, after normalising case and slashes.
--   attest_password   a statement that the secret entered at the \password prompt was generated randomly
--                     and is at least 32 characters. This file cannot check that; see below.
--   confirm_provision one of the two gates on writing anything at all.
--   confirm_createdb  the other one, and the one placed at the boundary a rollback cannot cross.
--
-- An absent input means the dry run. An input present but spelled differently stops the run and says so,
-- rather than doing nothing quietly - the same rule, for the same reason, as the three files above.
--
-- WHAT THIS FILE CANNOT CHECK, AND THEREFORE ASKS FOR
--
--   The length of the password. \password discards the plaintext once it has hashed it, and a SCRAM
--   verifier says nothing about the length of what produced it, so no query here can measure it.
--   -v attest_password turns the requirement into an explicit operator statement, which is the strongest
--   thing a psql script can do - and it is AN ATTESTATION, NOT A VERIFICATION. The real check happens
--   outside this file: generate the secret instead of inventing one. In PowerShell, keeping the value off
--   the screen the whole way round:
--
--     $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
--     $bytes = New-Object byte[] 48
--     $rng.GetBytes($bytes)
--     $pw = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
--     $pw.Length                                  # prints a number, never the secret; must be 32 or more
--     Set-Clipboard -Value $pw                    # paste it at the \password prompt, twice
--
--   Then, once this run has finished, write the same variable into C:\rh-sti\prod\production.env with the
--   guarded in-memory replacement shown in deploy/production.env.example:47-73, and close the window on it:
--   Clear-Clipboard; Remove-Variable pw, bytes, rng. Pasting from the clipboard rather than reading the
--   secret off the screen is the point - the value never enters this repository, never prints, and never
--   becomes part of a command line. Note that Windows clipboard history (Win+V), when enabled, does
--   retain pasted content, so turn it off first or type from a printed copy that is destroyed afterwards.
--
--   Which machine the cluster lives on. The stage 2 comparison is an attention check, not proof: it fails
--   loudly when the typed directory and the server's directory disagree, and it forces the operator to
--   read the value, but someone connected to a different cluster who copies what that cluster prints will
--   pass it. The check that means something is external: before step 2, confirm on this laptop that the
--   PostgreSQL service is the 16 instance, that its -D argument is C:\Program Files\PostgreSQL\16\data,
--   and that the folder is the one holding the live data.
--
--   The four databases this deployment must leave alone. Stage 3 prints them so that a wrong target is
--   visible to a person, but nothing here depends on that count - a production server that does not have
--   someone's development databases on it is not a reason to refuse.

\set ON_ERROR_STOP on
\pset pager off

-- ---------------------------------------------------------------------------
-- 0. Is this a superuser session on the maintenance database?
--
-- Everything below is cluster-wide DDL. sql-createrole.html: "You must have CREATEROLE privilege or be a
-- database superuser to use this command", and sql-createdatabase.html adds "To create a database owned by
-- another role, you must be able to SET ROLE to that role" - both satisfied by the postgres login this
-- deployment uses, neither by the application role. Going through deploy/prod-env.ps1 cannot work and
-- should not: that helper only ever aims a session at rh_sti_id_prod as rh_sti_prod, and rh_sti_id_prod is
-- the database being created here, so it does not exist yet.
--
-- This comes first because it is the only guard that matters before anything is read. If the answer is no,
-- nothing after it should run, whatever the command line says.
-- ---------------------------------------------------------------------------
DO $session$
BEGIN
  IF NOT (current_setting('is_superuser')::boolean) THEN
    RAISE EXCEPTION
      'This file must run as a PostgreSQL superuser. The session is connected as "%", which is not one.',
      session_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF session_user::text <> 'postgres' THEN
    RAISE EXCEPTION
      'The login role is "%"; this file insists on the postgres superuser it was written for.',
      session_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF current_database() <> 'postgres' THEN
    RAISE EXCEPTION
      'Refusing to run while connected to "%". Start psql on the postgres maintenance database.',
      current_database()
      USING ERRCODE = 'check_violation';
  END IF;
END
$session$;

\echo ''
\echo '=== stage 0: the server this session is talking to ==='

SELECT version()                         AS server_version,
       current_setting('port')           AS port,
       current_setting('data_directory') AS data_directory,
       current_database()                AS connected_to,
       session_user                      AS login_role,
       current_setting('is_superuser')   AS is_superuser;

\echo ''
\echo '=== every database on this cluster, with its owner ==='

SELECT datname                 AS database,
       pg_get_userbyid(datdba) AS owner,
       datallowconn            AS accepts_connections
  FROM pg_database
 WHERE NOT datistemplate
 ORDER BY datname;

-- ---------------------------------------------------------------------------
-- 1. The four inputs, and the mode this run is in.
--
-- Presence is tested with \if :{?name}, the value is handed to a custom GUC (psql variables do not reach
-- inside a DO block), and each token is compared against a two-value allow-list: empty, or the exact
-- phrase. Anything else stops the run. The mode is then computed from those GUCs rather than from the
-- command line a second time, so a run cannot announce one thing and finish with another.
--
-- This block sits ahead of the cluster comparison on purpose: stage 2 needs to know whether this is a
-- writing run before it decides whether a missing cluster_dir is a note or a refusal.
-- ---------------------------------------------------------------------------
\if :{?cluster_dir}
\else
\set cluster_dir ''
\endif

\if :{?attest_password}
\else
\set attest_password ''
\endif

\if :{?confirm_provision}
\else
\set confirm_provision ''
\endif

\if :{?confirm_createdb}
\else
\set confirm_createdb ''
\endif

SET rh_sti.cluster_dir       = :'cluster_dir';
SET rh_sti.attest_password   = :'attest_password';
SET rh_sti.confirm_provision = :'confirm_provision';
SET rh_sti.confirm_createdb  = :'confirm_createdb';

DO $tokens$
DECLARE
  provision text := coalesce(current_setting('rh_sti.confirm_provision', true), '');
  createdb  text := coalesce(current_setting('rh_sti.confirm_createdb', true), '');
  attest    text := coalesce(current_setting('rh_sti.attest_password', true), '');
BEGIN
  IF provision NOT IN ('', 'COMMIT-PROD-PROVISION') THEN
    RAISE EXCEPTION
      'Refusing to run: the confirmation % is not a phrase this file knows. '
      'Leave out -v confirm_provision for a dry run, or write it exactly as -v confirm_provision=COMMIT-PROD-PROVISION.',
      quote_literal(provision)
      USING ERRCODE = 'check_violation';
  END IF;

  IF createdb NOT IN ('', 'COMMIT-PROD-DATABASE-CREATE') THEN
    RAISE EXCEPTION
      'Refusing to run: the confirmation % is not a phrase this file knows. '
      'Leave out -v confirm_createdb to stop before the database is created, or write it exactly as -v confirm_createdb=COMMIT-PROD-DATABASE-CREATE.',
      quote_literal(createdb)
      USING ERRCODE = 'check_violation';
  END IF;

  IF attest NOT IN ('', 'PASSWORD-IS-RANDOM-AT-LEAST-32-CHARACTERS') THEN
    RAISE EXCEPTION
      'Refusing to run: the attestation % is not a phrase this file knows. See WHAT THIS FILE CANNOT CHECK in the header.',
      quote_literal(attest)
      USING ERRCODE = 'check_violation';
  END IF;

  -- Half a command line is a mistyped command line, not an instruction to do something else.
  IF createdb <> '' AND provision = '' THEN
    RAISE EXCEPTION
      '-v confirm_createdb was given without -v confirm_provision. This file writes nothing unless both are present.'
      USING ERRCODE = 'check_violation';
  END IF;
END
$tokens$;

\echo ''
\echo '=== stage 1: what this command line supplied ==='

SELECT (coalesce(current_setting('rh_sti.confirm_provision', true), '') = 'COMMIT-PROD-PROVISION')
       AS provision_token,
       (coalesce(current_setting('rh_sti.confirm_createdb', true), '') = 'COMMIT-PROD-DATABASE-CREATE')
       AS createdb_token,
       (coalesce(current_setting('rh_sti.attest_password', true), '') = 'PASSWORD-IS-RANDOM-AT-LEAST-32-CHARACTERS')
       AS password_attestation,
       (length(coalesce(current_setting('rh_sti.cluster_dir', true), '')) > 0) AS cluster_dir_supplied;

-- Every input is required, so this one expression answers "may anything be written" for the whole file.
SELECT CASE
         WHEN coalesce(current_setting('rh_sti.confirm_provision', true), '') = 'COMMIT-PROD-PROVISION'
          AND coalesce(current_setting('rh_sti.confirm_createdb',  true), '') = 'COMMIT-PROD-DATABASE-CREATE'
          AND coalesce(current_setting('rh_sti.attest_password',   true), '') = 'PASSWORD-IS-RANDOM-AT-LEAST-32-CHARACTERS'
          AND length(coalesce(current_setting('rh_sti.cluster_dir', true), '')) > 0
         THEN 'true' ELSE 'false'
       END AS will_provision
\gset

\if :will_provision
\echo ''
\echo '*** CONFIRMED. Stages 5 to 8 create a role, set its password, create a database, grant a schema. ***'
\else
\echo ''
\echo '*** DRY RUN. Nothing is created, altered or dropped; the table above names what is still missing. ***'
\endif

-- ---------------------------------------------------------------------------
-- 2. Which cluster is this, really?
--
-- The guard the other three files use - current_database() has to be a certain name - cannot work here,
-- because the statements are cluster-wide and the session sits in postgres on every cluster there is. So
-- this pins the one value that identifies a server rather than a database: its data directory, matched
-- against what the operator typed back after reading it from stage 0. See the header for what that proves
-- and what it does not.
--
-- A mismatch is fatal even in a dry run. A report read from the wrong machine is worse than no report.
-- ---------------------------------------------------------------------------
DO $cluster$
DECLARE
  given  text := coalesce(current_setting('rh_sti.cluster_dir', true), '');
  on_server text := current_setting('data_directory');
  asked  boolean;
BEGIN
  -- The three inputs that say "I mean to write", deliberately excluding cluster_dir itself: a run that
  -- asked to provision and merely forgot the directory should be told so, not silently downgraded.
  asked := coalesce(current_setting('rh_sti.confirm_provision', true), '') = 'COMMIT-PROD-PROVISION'
       AND coalesce(current_setting('rh_sti.confirm_createdb',  true), '') = 'COMMIT-PROD-DATABASE-CREATE'
       AND coalesce(current_setting('rh_sti.attest_password',   true), '') = 'PASSWORD-IS-RANDOM-AT-LEAST-32-CHARACTERS';

  IF given = '' THEN
    IF asked THEN
      RAISE EXCEPTION
        'Refusing to write: the confirmations are present but no cluster_dir was passed. Read the data '
        'directory printed in stage 0 and repeat the command with -v cluster_dir=...';
    END IF;
    RAISE NOTICE 'No cluster_dir passed, so this is a dry run. Compare the directory printed above against C:\Program Files\PostgreSQL\16\data on this machine before going further.';
    RETURN;
  END IF;

  -- Windows reports this setting with either slash style depending on how the service started, so both
  -- sides are normalised instead of trusting the operator to guess which one the server happens to use.
  IF rtrim(replace(lower(given), E'\\', '/'), '/')
     <> rtrim(replace(lower(on_server), E'\\', '/'), '/') THEN
    RAISE EXCEPTION
      'The cluster does not match what was typed. The server says its data directory is "%"; the command line passed "%".',
      on_server, given
      USING ERRCODE = 'check_violation';
  END IF;

  RAISE NOTICE 'cluster_dir matches the server: %', on_server;
END
$cluster$;

-- ---------------------------------------------------------------------------
-- 3. What is already there, and the refusal if it is.
--
-- PostgreSQL 16 has no IF NOT EXISTS for CREATE ROLE or CREATE DATABASE - the phrase appears nowhere in
-- sql-createrole.html or sql-createdatabase.html - so looking first is the only way to be repeatable.
-- Looking is also the point: finding either object means this file is being run against a cluster that has
-- been provisioned already, and the answer to that is never a silent skip, an ALTER, or a drop. The run
-- stops, the state above is what a person reads, and repairing it is a decision made outside this file.
-- ---------------------------------------------------------------------------
\echo ''
\echo '=== stage 3: the two objects now, and the databases this deployment preserves ==='

SELECT EXISTS (SELECT 1 FROM pg_roles    WHERE rolname = 'rh_sti_prod')    AS role_rh_sti_prod_exists,
       EXISTS (SELECT 1 FROM pg_database WHERE datname = 'rh_sti_id_prod') AS database_rh_sti_id_prod_exists,
       (SELECT count(*) FROM pg_database
         WHERE datname IN ('rh_sti_id', 'rh_sti_id_fresh', 'rh_sti_id_test', 'rh_sti_id_rfid_test'))
         AS protected_databases_visible;

DO $collision$
DECLARE
  going boolean;
  found text;
BEGIN
  going := coalesce(current_setting('rh_sti.confirm_provision', true), '') = 'COMMIT-PROD-PROVISION'
       AND coalesce(current_setting('rh_sti.confirm_createdb',  true), '') = 'COMMIT-PROD-DATABASE-CREATE'
       AND coalesce(current_setting('rh_sti.attest_password',   true), '') = 'PASSWORD-IS-RANDOM-AT-LEAST-32-CHARACTERS'
       AND length(coalesce(current_setting('rh_sti.cluster_dir', true), '')) > 0;

  SELECT string_agg(detail, ' / ' ORDER BY detail)
    INTO found
    FROM (
      SELECT 'the role rh_sti_prod already exists' AS detail
        FROM pg_roles WHERE rolname = 'rh_sti_prod'
      UNION ALL
      SELECT 'the database rh_sti_id_prod already exists'
        FROM pg_database WHERE datname = 'rh_sti_id_prod'
    ) present;

  IF found IS NULL THEN
    RETURN;
  END IF;

  IF going THEN
    RAISE EXCEPTION
      'Refusing to provision: % in this cluster. This file does not drop, reset, alter or reuse an '
      'existing role or database. Read the state printed above, then decide by hand what the existing '
      'resources are for - running this file again cannot be the answer.',
      found
      USING ERRCODE = 'check_violation';
  END IF;

  RAISE NOTICE 'Dry run only: % would make a confirmed run stop here.', found;
END
$collision$;

-- ---------------------------------------------------------------------------
-- 4. The plan, printed before any of it exists.
--
-- A dry run has no staged rows to show, unlike the device transfer, so what it shows instead is the exact
-- text in the exact order - including where the irreversible step sits, which is the one thing an operator
-- needs to have read before running step 2 from the header.
-- ---------------------------------------------------------------------------
\echo ''
\echo '=== stage 4: what a confirmed run does, in this order ==='
\echo ''
\echo '  5. BEGIN; CREATE ROLE rh_sti_prod LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION; COMMIT;'
\echo '     - no PASSWORD clause. This file has never seen the secret and writes no SQL containing it.'
\echo ''
\echo '  6. \password rh_sti_prod'
\echo '     - psql "prompts for the new password, encrypts it, and sends it to the server as an ALTER'
\echo '       ROLE command" (app-psql.html). It runs after the transaction above is committed, and the'
\echo '       plaintext never enters this file, the terminal echo, or the server log.'
\echo '     then: stop unless pg_authid holds a verifier for the role.'
\echo ''
\echo '  --------------------------- IRREVERSIBLE BOUNDARY ---------------------------'
\echo '  7. CREATE DATABASE rh_sti_id_prod OWNER rh_sti_prod;'
\echo '     - autocommit, outside any transaction block. Nothing below can roll it back, and this file'
\echo '       will never drop it to compensate for a later failure.'
\echo ''
\echo '  8. \connect rh_sti_id_prod, verify current_database(), then'
\echo '     GRANT CREATE, USAGE ON SCHEMA public TO rh_sti_prod;'
\echo '     - the statement database/SETUP.md:82 uses for the development role, applied here in the'
\echo '       production database only. It is the only way this file touches the new schema.'
\echo ''
\echo '  9. read-back: role attributes, database and owner, schema owner and privileges. No secrets.'
\echo ''

-- ---------------------------------------------------------------------------
-- 5. The role, in one transaction.
--
-- psql does not send the statements in a branch that is not taken, so every line from here on runs only
-- when all four inputs were accepted.
--
-- The attributes are spelled out instead of left to defaults: this role should own one database and be
-- unable to mint another role, another database, or a replication connection. NOINHERIT is deliberately
-- absent - the owner of a database reaches its public schema through membership of pg_database_owner, and
-- turning inheritance off would complicate stage 8 for no gain.
-- ---------------------------------------------------------------------------
\if :will_provision

BEGIN;

CREATE ROLE rh_sti_prod LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;

COMMIT;

\echo '=== stage 5 done: the role exists, with no password yet ==='

-- ---------------------------------------------------------------------------
-- 6. The secret, entered at a prompt.
--
-- A role with LOGIN and no verifier cannot authenticate: pg_hba.conf on this server requires
-- scram-sha-256 on every line, so skipping this step produces a connection failure later rather than an
-- open door. The check after it turns that into a stop instead of a mystery - and it asks for a boolean on
-- purpose. pg_authid.rolpassword is "Encrypted password; null if none" (catalog-pg-authid.html) and holds
-- the SCRAM verifier, so this file checks that it exists and never reads what it is. pg_roles cannot be
-- used for the test at all: its copy of that column "always reads as ********" in PG16, set or not.
-- ---------------------------------------------------------------------------
\echo '=== stage 6: set the production password when psql asks for it ==='
\echo '    Paste from the clipboard recipe in the header rather than reading a secret off the screen.'

\password rh_sti_prod

DO $verifier$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_authid
                  WHERE rolname = 'rh_sti_prod' AND rolpassword IS NOT NULL) THEN
    RAISE EXCEPTION
      'rh_sti_prod still has no password verifier, so the \password prompt was cancelled or never answered. '
      'The role now exists and the database does not. This file runs no further and will not repair it: '
      'either set the password yourself and continue with the deployment, or drop the role after reading '
      'the header and run this file from the beginning.';
  END IF;
END
$verifier$;

\echo '=== stage 6 done: a verifier exists for rh_sti_prod, and its value was never read ==='

-- ---------------------------------------------------------------------------
-- 7. The irreversible statement.
--
-- Announced, then executed, then verified. There is no undo path from here that this file is allowed to
-- take, so it says so before crossing rather than in a message afterwards.
-- ---------------------------------------------------------------------------
\echo ''
\echo '*** stage 7: CREATE DATABASE rh_sti_id_prod OWNER rh_sti_prod - this is the point of no return ***'
\echo '     It is not inside a transaction block, so nothing that follows can roll it back.'

CREATE DATABASE rh_sti_id_prod OWNER rh_sti_prod;

-- ---------------------------------------------------------------------------
-- 8. In the new database: prove where the session is, then grant the schema permissions.
--
-- \connect with a bare database name keeps this superuser login and changes only the target, which is what
-- the deployment needs. The guard after it is the one the other three files open with, and it is the only
-- form that works now: with a wrong target the grant would land in someone else's schema, and a grant is
-- not something a later stage of this file could take back.
-- ---------------------------------------------------------------------------
\connect rh_sti_id_prod

DO $here$
BEGIN
  IF current_database() <> 'rh_sti_id_prod' THEN
    RAISE EXCEPTION
      'Refusing to grant schema permissions: this session is connected to "%", not rh_sti_id_prod.',
      current_database()
      USING ERRCODE = 'check_violation';
  END IF;

  IF to_regclass('pg_catalog.pg_namespace') IS NULL THEN
    RAISE EXCEPTION 'The new database has no readable pg_namespace, which cannot be right. Stopping.';
  END IF;
END
$here$;

GRANT CREATE, USAGE ON SCHEMA public TO rh_sti_prod;

\echo '=== stage 8 done: public is usable by rh_sti_prod in this database only ==='

\else

\echo ''
\echo '=== nothing was created. To make it real, run the command in the header with all four inputs. ==='

\endif

-- ---------------------------------------------------------------------------
-- 9. Read-back.
--
-- Names, ownership, attributes and privileges. All of it readable, none of it a credential: no password,
-- no SCRAM verifier, no connection string with either of them in it. The single password-shaped thing
-- reported is a boolean, and the last line is psql's own \conninfo, which shows host, port, database and
-- user and never a password.
-- ---------------------------------------------------------------------------
\echo ''
\if :will_provision
\echo '=== stage 9: the state after this run ==='
\else
\echo '=== stage 9: the state as it stands - a dry run, so expect no role, no database, and the postgres schema ==='
\endif

\echo ''
\echo '--- role: what rh_sti_prod is ---'

SELECT rolname                   AS role,
       rolcanlogin               AS can_login,
       rolsuper                  AS is_superuser,
       rolcreatedb               AS can_create_databases,
       rolcreaterole             AS can_create_roles,
       rolreplication            AS can_replicate,
       (rolpassword IS NOT NULL) AS password_verifier_is_installed
  FROM pg_catalog.pg_authid
 WHERE rolname = 'rh_sti_prod';

\echo ''
\echo '--- database: what rh_sti_id_prod is ---'

SELECT datname                       AS database,
       pg_get_userbyid(datdba)       AS owner,
       pg_encoding_to_char(encoding) AS encoding,
       datcollate                    AS collation,
       datctype                      AS ctype,
       datallowconn                  AS accepts_connections
  FROM pg_catalog.pg_database
 WHERE datname = 'rh_sti_id_prod';

\echo ''
\echo '--- schema: who owns public in the connected database, and what it grants ---'

SELECT current_database()        AS connected_to,
       nspname                   AS schema,
       pg_get_userbyid(nspowner) AS schema_owner,
       nspacl::text              AS privileges
  FROM pg_catalog.pg_namespace
 WHERE nspname = 'public';

SELECT pg_get_userbyid(grantee) AS grantee,
       pg_get_userbyid(grantor) AS grantor,
       privilege_type,
       is_grantable
  FROM pg_catalog.pg_namespace, aclexplode(nspacl)
 WHERE nspname = 'public'
 ORDER BY grantee, privilege_type;

\echo ''
\echo '--- session: host, port, database and user only ---'

\conninfo
