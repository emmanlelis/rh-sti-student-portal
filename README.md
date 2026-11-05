# RH-STI Student ID Processing System

Web-based system for managing student records and processing RFID-enabled student
identification cards: online ID applications, administrator verification, ID printing,
RFID assignment and search, replacement requests, notifications and audit history.

Academic Software Engineering project. Current state: **Phase 3 implemented**
(scaffold, authentication and roles with sign-in screens, student applications with
photo and signature upload, the administrator's review queue and the application
status history behind every decision).

---

## Prerequisites

| Requirement | Version | Status on this machine |
|---|---|---|
| Node.js | 22.12 or newer | v22.19.0 |
| npm | ships with Node | 10.9.3 |
| PostgreSQL | 16 | 16.15, service `postgresql-x64-16` - see [database/SETUP.md](database/SETUP.md) |

The API and web client start without PostgreSQL. Data features report
`database: "not_configured"` until you complete the setup guide.

## Quick start

```bash
npm install          # once, at the repository root
npm run dev          # API on http://127.0.0.1:4000, web on http://localhost:5173
```

After installing PostgreSQL:

```bash
cp backend/.env.example backend/.env    # then set DATABASE_URL
npm run db:migrate
npm run db:status
npm run test:integration                # needs rh_sti_id_test as well - see database/SETUP.md
```

## Scripts

| Command | Does |
|---|---|
| `npm run dev` | backend (`tsx watch`) and frontend (`vite`) together |
| `npm run verify` | `lint` then `typecheck` then `test` - run before every phase hand-off |
| `npm run lint` / `lint:fix` | ESLint 10 flat config across all workspaces |
| `npm run typecheck` | `tsc --noEmit` in each workspace |
| `npm test` | Vitest unit tests - no database needed |
| `npm run test:integration` | Vitest against a live PostgreSQL, `rh_sti_id_test` only |
| `npm run build` | backend bundle (`tsup`) and frontend bundle (`vite build`) |
| `npm run db:migrate` / `db:rollback` / `db:status` | Knex migration control |
| `npm run format` | Prettier |

Operator commands live in the backend workspace, so they take `-w`:
`npm run db:create-admin -w @rh-sti/backend` and
`npm run storage:sweep -w @rh-sti/backend` (see [database/SETUP.md](database/SETUP.md)).

Probes while developing:

```bash
curl http://127.0.0.1:4000/api/v1/health         # liveness
curl http://127.0.0.1:4000/api/v1/health/ready   # database + storage, 503 when either is down
```

## Layout

```
shared/     status enums, transition rules, RFID UID normalisation, field formats, upload limits
backend/    Express 5 API: config -> db (SQL migrations) -> http -> api -> modules -> services/storage
backend/test-integration/  the live-PostgreSQL suite (`npm run test:integration`)
frontend/   React 19 + Vite + Tailwind 4, mobile-first shell
database/   SETUP.md, ERD.md
docs/       architecture.md, decisions.md
tests/      browser E2E suite (Phase 7)
```

`shared` is the contract both tiers read: a status name or a UID format defined twice
is how a duplicate RFID assignment gets missed.

## Build status

Verified on 2026-11-05 (Phases 0-3 plus the final review fixes, against a real PostgreSQL 16.15 server):

- `npm run lint` - 0 problems; `npm run typecheck` - clean in `shared`, `backend`, `frontend`
- `npm test` - 236 tests passing across 15 files, with no database required: auth and RBAC,
  application lifecycle, the review queue and decision rules, upload validation, storage
  provider, the browser client's token plumbing, and the schema-contract tests that fail the
  build when a migration CHECK drifts from `@rh-sti/shared`
- `npm run test:integration` - 74 tests passing across 5 files against `rh_sti_id_test`:
  real migrations applied through `npm run db:migrate`, real rows, real argon2 hashes, real
  bytes on real disk, real constraint violations (23514/23505/23503) asserted by error code, and a
  transaction proved by a trigger that makes the history insert fail
- `npm run db:migrate` - applied all five migrations to `rh_sti_id`; `npm run db:status`
  reports `completedCount: 5, pending: []`. Rollback was proved on `rh_sti_id_test` only:
  `db:rollback` reverted all five, `application_status_history`, its append-only trigger and
  `reject_append_only_write()` were gone, and a fresh `db:migrate` rebuilt them with the
  history's `application_id` rule at `RESTRICT`. On the live development database a decided
  application now refuses deletion with 23503 and keeps its three history rows.
- `npm run dev` with the database live: `/api/v1/health` 200 and `/api/v1/health/ready`
  200 with `database: "ok", storage: "ok"`
- `npm run build` - `tsup` bundle and `vite build` both produce `dist/`
- `npm run format:check` - Prettier clean
- `npm run db:create-admin -w @rh-sti/backend` - created an administrator against the live
  server, and a re-run reported the existing one without changing it
- `npm run storage:sweep -w @rh-sti/backend` - against the live database it left a five-minute-old
  orphan alone (the grace window), then found the one orphan the smoke test produced, and
  `--apply` deleted exactly that file; a re-run reports `storedFiles: 4, documentRows: 4,
  orphans: 0`
- The Phase 3 screens in a real browser (Chrome through the Vite dev server): signed-out
  landing page, a wrong-password attempt refused without saying which half was wrong,
  student and administrator sign-in, role navigation, sign-out, an approval and a send-back
  recorded from the review screen and read back on the student's timeline, the queue
  dropping a decided application, and the photograph and signature drawn from the
  bearer-only bytes endpoint through a blob URL
- The review fixes in the same browser session: a send-back refused until a part is marked
  rejected, the remark textarea stopping at the 2,000-character limit the API enforces, the
  typed remark surviving a 409 from a decision a second administrator had already recorded,
  the object URL behind a signature revoked when the screen is left and a new one made on
  return, and a resubmitted application showing three pending verdicts with the round that
  refused it still on the timeline

Not yet executed anywhere: the GitHub Actions pipeline (the repository has no remote, so
[.github/workflows/ci.yml](.github/workflows/ci.yml) is unrun) and a backup/restore drill.
The review screens were checked by hand, not by a test runner - the project has no browser
test harness until Phase 7, so only the client's request and token plumbing is covered by
`npm test`. Local verification stands in for the pipeline for now.

## Where to read next

1. [docs/architecture.md](docs/architecture.md) - tiers, modules, auth, applications and uploads, review and status history, RFID model
2. [database/ERD.md](database/ERD.md) - schema and the constraints that enforce the business rules
3. [docs/decisions.md](docs/decisions.md) - why Knex, why TypeScript is pinned, why uploads are sniffed not trusted
4. Phase plan: printing (Phase 4). Not built: the student application form and upload UI, so applications are created by the API

## Configuration

Everything environment-specific is read once in `backend/src/config/env.ts` and
validated with zod; a bad `.env` fails at boot with the offending key named. See
`backend/.env.example` and `frontend/.env.example`.

Student photographs and signatures are written to a private directory outside the web
root (`STORAGE_DIR`, default `backend/storage/uploads`) and are git-ignored - never
commit personal data.
