# PostgreSQL 16 setup (Windows)

The project targets PostgreSQL because the RFID integrity rules use **partial unique
indexes**, which only PostgreSQL supports. Docker is not required.

You only need to do this once. Every step below is safe to re-run.

---

## 1. Install PostgreSQL 16

Download the Windows x64 installer from EnterpriseDB:
<https://www.enterprisedb.com/downloads/postgres-postgresql-downloads>

Run it **as Administrator** and choose:

| Screen | Setting |
|---|---|
| Installation Directory | default (`C:\Program Files\PostgreSQL\16`) |
| Database Cluster | port `5432`, locale `default` |
| Password | **choose one and keep it** - this is the `postgres` superuser |
| Server components | default (uncheck pgAdmin shortcuts if you do not want them) |
| Command-line tools | default |

Verify in a new terminal:

```powershell
& "C:\Program Files\PostgreSQL\16\bin\psql.exe" --version
```

The installer registers a Windows service named `postgresql-x64-16`, started and set to
automatic. `Get-Service postgresql*` confirms it; that is the name used by the
troubleshooting table below.

> Verified on this machine on 2026-11-05: PostgreSQL 16.15, listening on
> `0.0.0.0:5432`, both databases created, all five migrations applied,
> `npm run test:integration` passing 74 tests, the administrator-creating script of that
> day (`npm run db:create-admin`, since replaced by the prompted `npm run
> db:provision-admin` in §5) creating an administrator, and `npm run storage:sweep` both refusing a young orphan and deleting an
> aged one under `--apply`.
>
> Rollback was exercised on `rh_sti_id_test` only: `db:rollback` reverted all five
> migrations, `application_status_history`, its append-only trigger and
> `reject_append_only_write()` were all gone, and a fresh `db:migrate` rebuilt them with the
> history's `application_id` rule back to `RESTRICT`. Never run it against `rh_sti_id` to
> find out what a migration does - the command reverts every batch, not the newest one.
>
> The counts above are that day's. As of the Phase 6D Group 1 verification the set is fifteen
> migrations, ending with the two RFID ones, and `rh_sti_id_test` reports `completedCount: 15,
> pending: []` after `npm run test:integration` (386 tests over 25 files, 268s) - the suite that
> provisions it. `rh_sti_id` is five behind, at ten applied with `20261110000001_id_print_events`
> onward pending, because a DEV migration is run only when separately authorised. Section 8's
> database is not provisioned on this machine, so nothing here has ever run its suite: that project
> has collected, against the real config, and not executed. No `db:rollback`-and-`db:migrate` run
> covering anything after the five Phase-3 files is recorded anywhere in this repository - the
> rollback proof above is the five-migration one from 2026-11-05.

---

## 2. Create the project role and databases

Open psql as the superuser:

```powershell
& "C:\Program Files\PostgreSQL\16\bin\psql.exe" -U postgres -h 127.0.0.1
```

Then run, replacing `CHANGE_ME` with a local-only password in **both** places:

```sql
CREATE ROLE rh_sti LOGIN PASSWORD 'CHANGE_ME';

CREATE DATABASE rh_sti_id       OWNER rh_sti;
CREATE DATABASE rh_sti_id_test  OWNER rh_sti;

-- Only needed for the RFID suite (section 8). Its name is not derived from the line above:
-- these tests keep their rows, so they need a database of their own.
CREATE DATABASE rh_sti_id_rfid_test OWNER rh_sti;

-- PostgreSQL 15+ no longer lets ordinary roles create objects in the public
-- schema; without this the first migration fails with "permission denied".
GRANT CREATE, USAGE ON SCHEMA public TO rh_sti;

\q
```

---

## 3. Point the backend at it

```powershell
cd backend
copy .env.example .env
```

Edit `backend/.env`:

```ini
DATABASE_URL=postgres://rh_sti:CHANGE_ME@127.0.0.1:5432/rh_sti_id
```

---

## 4. Apply the schema and confirm

From the repository root:

```bash
npm run db:migrate     # applies backend/src/db/migrations
npm run db:status      # lists completed and pending migrations
```

Expected output of `db:status` after all fifteen migrations (through Phase 6D Group 1):

```json
{ "database": "127.0.0.1:5432/rh_sti_id", "completedCount": 15,
  "completed": ["20261031000001_baseline.ts", "20261031000002_identity.ts",
                "20261031000003_applications.ts", "20261105000001_status_history.ts",
                "20261105000002_history_deletion_restricted.ts",
                "20261107000001_id_records.ts", "20261107000002_replacement_requests.ts",
                "20261108000001_cancelled_status.ts", "20261108000002_never_submitted_statuses.ts",
                "20261109000001_id_records_updated_at.ts", "20261110000001_id_print_events.ts",
                "20261111000001_id_records_release_columns.ts",
                "20261111000002_id_records_deactivation_columns.ts",
                "20261112000001_rfid_cards.ts", "20261112000002_rfid_assignments.ts"],
  "pending": [] }
```

Then start everything and check the readiness probe flips to `ok` for both features:

```bash
npm run dev
curl http://127.0.0.1:4000/api/v1/health/ready
```

```json
{ "status": "ready", "database": "ok", "storage": "ok", "latencyMs": 43,
  "timestamp": "2026-10-31T21:43:36.686Z" }
```

`storage` is reported separately from `database` because uploads fail without a
writable `STORAGE_DIR` even when the schema is perfect. The directory
(`backend/storage/uploads` by default) is created at boot; if the process cannot write
to it, the error is logged and the upload routes answer 503 instead of half-writing a
file.

---

## 5. Create the first administrator

There is no self-service path to the admin role. `POST /auth/register` makes students and
nothing else - its request schema carries no role field, and the role it writes is a
literal in the service, not an input. No route in the API creates, promotes or resets an
administrator. The only way one comes to exist is this command, run on the machine that
runs the API:

```bash
npm run db:provision-admin -w @rh-sti/backend
```

On a containerised deployment, from inside it: `docker exec -it api npm run
db:provision-admin`.

**The official administrator is created after deployment, not during this build.** The
development database on this machine (`rh_sti_id`) has the developer and demo accounts it
has always had and no more; the command above has never been run against it. Nothing in
this repository carries a credential intended for a real deployment - no seeded row in a
migration, no `ADMIN_*` key in any `.env`, no default password in a bundle. The person who
stands the school's instance up types it.

**Prerequisites.** The database is reachable and migrated (§3-§4), `DATABASE_URL` names the
target, and the shell is a terminal you are typing into. The last one is a requirement, not
a preference: the prompt module throws `NotInteractiveError`, and the command exits 1
without connecting, when stdin or stdout is not a TTY. There is deliberately no fallback
that reads the password from the environment, an argument, a pipe or a file - those are how
a masked prompt quietly stops being masked, and a secret in `backend/.env` outlives the
provisioning it was written for.

**What it asks, in this order.**

| Prompt | Typed as | Why it is there |
| --- | --- | --- |
| `Database: <name>` | printed, not asked | the one line that says where this is about to write. The connection string itself is never printed. |
| `Type that database name to write to it:` | plain | a hand-typed confirmation of that name. A mismatch - including an empty answer - exits 1 having written nothing, so `rh_sti_id` cannot be hit by mistake while meaning `rh_sti_id_test`. |
| `Administrator name:` | plain | becomes `users.full_name` |
| `Administrator email:` | plain | lowercased and validated by `emailSchema`, then checked against every account including removed ones |
| `Password (Use at least 10 characters.)` | **bullets** | validated by the shared `passwordSchema`; hashed with the same argon2id call the login route uses |
| `Repeat it:` | **bullets** | a mismatch refuses before anything is written |

Only those last two prompts are masked: the screen gets a `•` per keystroke, never the
character, its length, a prefix or a digest. Arrow keys, history and the erase readline
writes for backspace pass through intact, so the prompt still behaves like a terminal.
Nothing about the account is read from `process.env`, a file or `process.argv` - the only
argument the script looks at is its own filename, which it uses to decide whether it is the
program being run.

**What a successful run says.**

```
The initial administrator was provisioned.
  user id: 0f1c9e2a-…
  email:   registrar@rh-sti.edu.ph
  name:    Rosa M. Clavano
Sign in with that email address and the password you just typed. Neither is repeated here.
```

The identity of the account, never its secret. Sign in at `/login` with those credentials:
the session comes back with `role: "admin"`, and `GET /students` answers 200 instead of the
403 any other role gets. That sign-in is the confirmation, and it is also the proof the
stored digest works with the real auth path rather than merely looking like one. Exit code 0.

**What a second attempt does.** It refuses before asking for anything:

```
Database: rh_sti_id
This database has 1 administrator account; provisioning is closed.
Initial provisioning is closed: this database already has 1 administrator account.
Nothing was written. No account was created, promoted, reset, reactivated or renamed.
This command provisions the first administrator only. See database/SETUP.md for what to do about a second one.
```

The guard counts `users` rows with `role = 'admin'` - including soft-deleted ones, since the
email stays unique either way - inside the same transaction that would write, after a
transaction-scoped advisory lock (`pg_advisory_xact_lock`) serialises concurrent runs. Two
operators typing at the same second get one administrator and one refusal. An email that
belongs to a student is refused rather than promoted; the student's row, status and password
are untouched. Exit code 1, no write, and no path in this command that updates or deletes an
account it did not just create.

**After the first administrator exists, additional administrators are a decision the school
has not yet made.** This command closes itself on purpose - it is a bootstrap, not an
account-management tool - and there is no promote action in the API. The deliberate
consequence, written out so nobody discovers it during an incident: an administrator cannot
be deleted through the API - the delete route resolves its target through `student_accounts`,
so an administrator's id is a 404 there - and if the last one were removed at the SQL level
the door reopens for whoever runs this command next. Reopening it is therefore a
superuser-level act with a security consequence, and it should be paired with the school
deciding the second-administrator path (a password reset for an existing admin is not the
same thing as a way to add one).

**Do not run it against a dev or test database.** It cannot tell your laptop from the
school's server on its own, which is why the name has to be typed back. The suites are the
other half of that protection: `test:integration` points at `rh_sti_id_test` and truncates
it before every file, so any administrator it provisions is gone in seconds - and the
provisioning tests assert the truncation target rather than trusting the connection string.

---

## 6. Uploaded photos and signatures

Student photographs and signatures are personal data. They live in the private
directory named by `STORAGE_DIR`, which is git-ignored and outside the web root, and
only the authorised streaming endpoints can read them back. Two operational notes:

- **Backups.** A `pg_dump` is not a backup of this system on its own - the metadata
  rows would point at files that are not there. Archive `STORAGE_DIR` together with the
  dump.
- **Orphans.** An upload writes the file first and the row second; a crash between the
  two, or a delete that failed, leaves a file no row references. The sweep reports them
  and only deletes with `--apply`, keeping a 15-minute grace window:

```bash
npm run storage:sweep -w @rh-sti/backend            # dry run, prints findings
npm run storage:sweep -w @rh-sti/backend -- --apply # deletes what it reported
```

---

## 7. The integration suite

`npm test` needs no server. `npm run test:integration` does, and it is the only suite that
proves the schema behaves as written - triggers fire, `CHECK` violations return 23514, a
partial unique index really rejects a second current photo, and uploaded bytes land on disk
and can be read back.

```bash
npm run test:integration      # 386 tests over 25 files, about 4.5 minutes on this machine
```

What it does, in order:

1. Derives its own target from `DATABASE_URL` by appending `_test` to the database name, so
   `rh_sti_id` becomes `rh_sti_id_test`. You never point it at the development database.
2. Refuses to continue unless the resulting name is one of the two this repository may write to -
   `rh_sti_id_test` and `rh_sti_id_rfid_test`, named exactly in
   `backend/test-integration/support/test-database-url.ts`. The same guard runs again inside the
   suite before the first `TRUNCATE`, so no configuration slip can reach `rh_sti_id`.
3. Runs `npm run db:migrate` against that database, using the real operator command rather
   than a second migration runner.
4. Truncates the data tables before every test and wipes its storage directory. Uploads go
   to a fresh directory under the OS temp path, never to `backend/storage/uploads`.

Because step 2 only rewrites the name, `rh_sti_id_test` has to exist first (step 2 of this
guide). If it does not, the failure says so and prints the `CREATE DATABASE` statement.

---

## 8. The RFID suite

`npm run test:integration:rfid` is a second integration project, on the same server and the same
role, aimed at a database of its own. It needs one because of what it tests: `rfid_cards` and
`rfid_assignments` carry triggers that refuse `DELETE`, `TRUNCATE` and rollback once the table
holds evidence, and the suite that resets the schema before every test - section 7 - would empty
those tables first and then report that the guards let them be emptied. A guard measured against an
already-destroyed table proves nothing, so this project truncates nothing at all.

Provision it as the superuser (`rh_sti` has no `CREATEDB`):

```powershell
& "C:\Program Files\PostgreSQL\16\bin\psql.exe" -U postgres -h 127.0.0.1 `
  -c "CREATE DATABASE rh_sti_id_rfid_test OWNER rh_sti"
```

Then, from the repository root:

```bash
npm run test:integration:rfid
```

What it does, in order:

1. Takes `DATABASE_URL` and swaps only the database in its path for the literal
   `rh_sti_id_rfid_test`. There is no `_test` suffix rule here: the name is spelled once, in
   `backend/test-integration-rfid/support/rfid-database-url.ts`, and the allowlist from section 7
   checks the finished name. A refusal prints the name and never the connection string, because a
   connection string carries the password.
2. Fails with the `CREATE DATABASE` statement above if the database does not exist. It creates
   nothing itself - provisioning is the administrator's act, and a suite that quietly built its own
   target could not tell the operator that they were testing the wrong server.
3. Runs `npm run db:migrate` against it, so the schema is the operator's migration command rather
   than a second runner.
4. Runs every test with **no reset**, against one worker, with uploads in
   `$TMPDIR/rh-sti-rfid-integration-storage` - created and never wiped, because the bytes are part
   of the evidence the rows point at.

The consequence is that this suite is not idempotent in the way section 7's is: rows accumulate
across runs, every assertion names a row the test inserted by primary key rather than a count of a
table, and each file prints how much was already committed when it started. Nothing in the suite
deletes that, by design - `npm run db:rollback` refuses too, once either table has been used.

To start the register over, drop the database as the superuser and recreate it:

```powershell
& "C:\Program Files\PostgreSQL\16\bin\psql.exe" -U postgres -h 127.0.0.1 `
  -c "DROP DATABASE rh_sti_id_rfid_test"
& "C:\Program Files\PostgreSQL\16\bin\psql.exe" -U postgres -h 127.0.0.1 `
  -c "CREATE DATABASE rh_sti_id_rfid_test OWNER rh_sti"
```

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `ECONNREFUSED 127.0.0.1:5432` | Service not running. `Get-Service postgresql* \| Start-Service` (elevated), or re-run the installer's "Start Service" step. |
| `password authentication failed for user "rh_sti"` | The password in `DATABASE_URL` differs from step 2. `\password rh_sti` in psql as superuser resets it. |
| `permission denied for schema public` | The `GRANT CREATE, USAGE ON SCHEMA public` line in step 2 was skipped. |
| `database "rh_sti_id" does not exist` | Step 2 was run against a different cluster. Check the port in `C:\Program Files\PostgreSQL\16\data\postgresql.conf`. |
| `database "rh_sti_id_test" does not exist` (3D000) during `npm run test:integration` | The test database was not created in step 2. `\connect postgres` as superuser and run `CREATE DATABASE rh_sti_id_test OWNER rh_sti;` |
| `database "rh_sti_id_rfid_test" does not exist` (3D000) during `npm run test:integration:rfid` | Section 8 was not done yet. The same superuser statement, with `rh_sti_id_rfid_test`. |
| `refuses to run integration tests against "..."` | The name in `DATABASE_URL`, after the suite rewrites it, is neither `rh_sti_id_test` nor `rh_sti_id_rfid_test`. Fix `backend/.env` rather than the allowlist. |
| `rfid_cards holds registered-card evidence and cannot be truncated` | Correct behaviour, not a fault: section 8's database keeps what it is given, and a guard fired it. Reset by dropping and recreating that database, never by truncating it. |
| `cannot truncate a table referenced in a foreign key constraint` (0A000) on `TRUNCATE rfid_cards` | Also correct, and it is PostgreSQL speaking, not this schema: the ledger references the register, so the dependency check refuses before the register's own guard is reached. The register is untruncable either way - see [../docs/architecture.md](../docs/architecture.md) for which statement each guard answers. |
| `/health/ready` still says `not_configured` | `backend/.env` is missing, or you launched `npm run dev` from a directory without it. The path is resolved from `backend/`, not your shell. A blank `DATABASE_URL=` line counts as absent - that is how you switch the database off. |
| `migration ... already exists` | Someone added a file with an older timestamp. Rename it; `disableMigrationsListValidation` is on, so this is a warning path, not a blocker. |

---

## Notes

- `rh_sti_id_test` is reserved for `npm run test:integration` so it never touches
  development data. The suite will not run against a database whose name is not one of
  the two it is allowed to write to.
- `rh_sti_id_rfid_test` is reserved for `npm run test:integration:rfid`, and unlike the
  database above it is not cleaned between runs: its tables are guarded against exactly
  that. It is disposable at the database level and nothing else.
- Nothing in this project reads your Windows profile or writes outside
  `C:\Program Files\PostgreSQL\16\data` and the repository. The integration suite's upload
  bytes are the exception: they go to a temp directory outside the repository and section
  7's are deleted when it finishes. The RFID suite's are not - same directory rule as its
  database.
- If you would rather not install anything system-wide, say so and the scaffold can
  switch to a managed PostgreSQL URL - the config is a single environment variable.
