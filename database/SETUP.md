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
> `npm run test:integration` passing 74 tests, `npm run db:create-admin` creating an
> administrator, and `npm run storage:sweep` both refusing a young orphan and deleting an
> aged one under `--apply`.
>
> Rollback was exercised on `rh_sti_id_test` only: `db:rollback` reverted all five
> migrations, `application_status_history`, its append-only trigger and
> `reject_append_only_write()` were all gone, and a fresh `db:migrate` rebuilt them with the
> history's `application_id` rule back to `RESTRICT`. Never run it against `rh_sti_id` to
> find out what a migration does - the command reverts every batch, not the newest one.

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

Expected output of `db:status` after Phase 3:

```json
{ "database": "127.0.0.1:5432/rh_sti_id", "completedCount": 5,
  "completed": ["20261031000001_baseline.ts", "20261031000002_identity.ts",
                "20261031000003_applications.ts", "20261105000001_status_history.ts",
                "20261105000002_history_deletion_restricted.ts"],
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

There is no self-service path to the admin role in the API. The only way an
administrator exists is this script, which reads its credentials from the environment -
never from command-line arguments, because arguments land in shell history and in the
process table.

```bash
ADMIN_EMAIL=admin@rh-sti.edu.ph \
ADMIN_PASSWORD='a-long-only-here-password' \
ADMIN_FULL_NAME='Registrar Admin' \
  npm run db:create-admin -w @rh-sti/backend
```

Running it twice is safe: an existing administrator is reported and left alone, and an
email that already belongs to a **student** account is refused rather than quietly
promoted.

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
npm run test:integration      # ~27s, 74 tests
```

What it does, in order:

1. Derives its own target from `DATABASE_URL` by appending `_test` to the database name, so
   `rh_sti_id` becomes `rh_sti_id_test`. You never point it at the development database.
2. Refuses to continue unless the resulting name ends in `_test` - the same guard runs again
   inside the suite before the first `TRUNCATE`, so no configuration slip can reach `rh_sti_id`.
3. Runs `npm run db:migrate` against that database, using the real operator command rather
   than a second migration runner.
4. Truncates the data tables before every test and wipes its storage directory. Uploads go
   to a fresh directory under the OS temp path, never to `backend/storage/uploads`.

Because step 2 only rewrites the name, `rh_sti_id_test` has to exist first (step 2 of this
guide). If it does not, the failure says so and prints the `CREATE DATABASE` statement.

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `ECONNREFUSED 127.0.0.1:5432` | Service not running. `Get-Service postgresql* \| Start-Service` (elevated), or re-run the installer's "Start Service" step. |
| `password authentication failed for user "rh_sti"` | The password in `DATABASE_URL` differs from step 2. `\password rh_sti` in psql as superuser resets it. |
| `permission denied for schema public` | The `GRANT CREATE, USAGE ON SCHEMA public` line in step 2 was skipped. |
| `database "rh_sti_id" does not exist` | Step 2 was run against a different cluster. Check the port in `C:\Program Files\PostgreSQL\16\data\postgresql.conf`. |
| `database "rh_sti_id_test" does not exist` (3D000) during `npm run test:integration` | The test database was not created in step 2. `\connect postgres` as superuser and run `CREATE DATABASE rh_sti_id_test OWNER rh_sti;` |
| `/health/ready` still says `not_configured` | `backend/.env` is missing, or you launched `npm run dev` from a directory without it. The path is resolved from `backend/`, not your shell. A blank `DATABASE_URL=` line counts as absent - that is how you switch the database off. |
| `migration ... already exists` | Someone added a file with an older timestamp. Rename it; `disableMigrationsListValidation` is on, so this is a warning path, not a blocker. |

---

## Notes

- `rh_sti_id_test` is reserved for `npm run test:integration` so it never touches
  development data. The suite will not run against any database whose name does not end
  in `_test`.
- Nothing in this project reads your Windows profile or writes outside
  `C:\Program Files\PostgreSQL\16\data` and the repository. The integration suite's upload
  bytes are the exception: they go to a temp directory outside the repository and are
  deleted when it finishes.
- If you would rather not install anything system-wide, say so and the scaffold can
  switch to a managed PostgreSQL URL - the config is a single environment variable.
