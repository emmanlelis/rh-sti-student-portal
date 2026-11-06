# RH-STI Student ID Processing System

Web-based system for managing student records and processing RFID-enabled student
identification cards: online ID applications, administrator verification, ID printing,
RFID assignment and search, replacement requests, notifications and audit history.

Academic Software Engineering project. Current state: **Phase 4 implemented**
(scaffold, authentication and roles with sign-in screens, the student's application form
with photo and signature upload and submission, and the administrator's review queue with
the application status history behind every decision).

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
shared/     status enums, transition rules, RFID UID normalisation, field formats and limits, upload limits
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

Verified on 2026-11-06 (Phase 4, against a real PostgreSQL 16.15 server):

- `npm run lint` - 0 problems; `npm run typecheck` - clean in `shared`, `backend`, `frontend`
- `npm test` - 288 tests passing across 18 files, with no database required: auth and RBAC,
  application lifecycle, the review queue and decision rules, upload validation, storage
  provider, the browser client's request and token plumbing, the application form's rules, and
  the schema-contract tests that fail the build when a migration CHECK or a zod schema drifts
  from `@rh-sti/shared`
- `npm run test:integration` - 83 tests passing across 6 files against `rh_sti_id_test`:
  real migrations applied through `npm run db:migrate`, real rows, real argon2 hashes, real
  bytes on real disk, real constraint violations (23514/23505/23503) asserted by error code, a
  transaction proved by a trigger that makes the history insert fail, and the sequence of
  requests the student's form actually sends - an empty-body draft, four patches that each carry
  one field, three uploads of which one replaces another, a submit, and then a send-back
  corrected and resubmitted on the same application - proved against real rows, with a second
  student refused at every one of those endpoints
- `npm run db:status` - `completedCount: 5, pending: []`. Phase 4 added no migration: the form
  reaches columns Phases 2 and 3 already created
- `npm run build` - `tsup` bundle (`backend/dist/server.js`, 96.5 kB) and `vite build`
  (199 modules, `index.js` 419 kB / 127 kB gzipped, CSS 22 kB) both produce `dist/`
- `npm run format:check` - Prettier clean
- The student's application form in a real browser (Chrome through the Vite dev server): Start
  button creating one draft and a reload returning the same one; the five fields saving a draft
  and refusing an invalid value before the request; the 60-character counter reaching the API's
  own refusal; a `.txt` file refused locally with no request sent; a photograph uploading with
  a real progress bar and replacing itself to version 2; Review showing what is on file and the
  Submit button staying blocked until the confirmation is ticked; the application appearing in
  the administrator's queue; a send-back naming the part; the student correcting on the same
  application with the earlier remark still shown; the resubmission arriving with three pending
  verdicts and the previous round still on the timeline; and the whole page read-only and
  unchanged after a full reload

Carried over from the Phase 3 verification, not re-run for this phase: `npm run db:create-admin
-w @rh-sti/backend` (created an administrator against the live server; a re-run reported the
existing one without changing it) and `npm run storage:sweep -w @rh-sti/backend` (left a
five-minute-old orphan alone under the grace window, found the smoke test's orphan, deleted
exactly that file with `--apply`, and then reported `orphans: 0`). Also from that round, and
still the reason the migration set is trusted: `db:rollback` on `rh_sti_id_test` reverted all
five migrations - `application_status_history`, its append-only trigger and
`reject_append_only_write()` gone - and a fresh `db:migrate` rebuilt them with the history's
`application_id` rule at `RESTRICT`; on the live development database a decided application
refuses deletion with 23503 and keeps its history rows.

Not yet executed anywhere: the GitHub Actions pipeline (the repository has no remote, so
[.github/workflows/ci.yml](.github/workflows/ci.yml) is unrun) and a backup/restore drill.
The screens - the form and the review queue alike - are checked by hand, not by a test runner:
the project has no browser test harness until Phase 7 and the unit suite has no DOM environment,
so what `npm test` covers on the client is its requests, its rules and its token plumbing.
Local verification stands in for the pipeline for now.

## Where to read next

1. [docs/architecture.md](docs/architecture.md) - tiers, modules, auth, applications and uploads, review and status history, the student application form, RFID model
2. [database/ERD.md](database/ERD.md) - schema and the constraints that enforce the business rules
3. [docs/decisions.md](docs/decisions.md) - why Knex, why TypeScript is pinned, why uploads are sniffed not trusted, why one upload path uses `XMLHttpRequest`
4. Phase plan: RFID and printing (Phase 5). Not built: card printing, RFID assignment and search, replacement requests and notifications - an application can be applied for, uploaded, submitted and reviewed entirely from the browser, but no ID exists yet

## Configuration

Everything environment-specific is read once in `backend/src/config/env.ts` and
validated with zod; a bad `.env` fails at boot with the offending key named. See
`backend/.env.example` and `frontend/.env.example`.

Student photographs and signatures are written to a private directory outside the web
root (`STORAGE_DIR`, default `backend/storage/uploads`) and are git-ignored - never
commit personal data.
