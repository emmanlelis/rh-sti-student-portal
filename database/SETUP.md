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

Expected output of `db:status` after Phase 2:

```json
{ "database": "127.0.0.1:5432/rh_sti_id", "completedCount": 3,
  "completed": ["20261031000001_baseline", "20261031000002_identity",
                "20261031000003_applications"], "pending": [] }
```

Then start everything and check the readiness probe flips to `ok` for both features:

```bash
npm run dev
curl http://127.0.0.1:4000/api/v1/health/ready
```

```json
{ "status": "ready", "database": "ok", "storage": "ok", "latencyMs": 4 }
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

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `ECONNREFUSED 127.0.0.1:5432` | Service not running. `Get-Service postgresql* \| Start-Service` (elevated), or re-run the installer's "Start Service" step. |
| `password authentication failed for user "rh_sti"` | The password in `DATABASE_URL` differs from step 2. `\password rh_sti` in psql as superuser resets it. |
| `permission denied for schema public` | The `GRANT CREATE, USAGE ON SCHEMA public` line in step 2 was skipped. |
| `database "rh_sti_id" does not exist` | Step 2 was run against a different cluster. Check the port in `C:\Program Files\PostgreSQL\16\data\postgresql.conf`. |
| `/health/ready` still says `not_configured` | `backend/.env` is missing, or you launched `npm run dev` from a directory without it. The path is resolved from `backend/`, not your shell. |
| `migration ... already exists` | Someone added a file with an older timestamp. Rename it; `disableMigrationsListValidation` is on, so this is a warning path, not a blocker. |

---

## Notes

- `rh_sti_id_test` is reserved for the Phase 7 integration tests so they never touch
  development data.
- Nothing in this project reads your Windows profile or writes outside
  `C:\Program Files\PostgreSQL\16\data` and the repository.
- If you would rather not install anything system-wide, say so and the scaffold can
  switch to a managed PostgreSQL URL - the config is a single environment variable.
