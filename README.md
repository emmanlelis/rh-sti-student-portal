# RH-STI Student ID Processing System

Web-based system for managing student records and processing RFID-enabled student
identification cards: online ID applications, administrator verification, ID printing,
RFID assignment and search, replacement requests, notifications and audit history.

Academic Software Engineering project. Current state: **Phase 2 implemented**
(scaffold, authentication and roles, student applications with photo and signature
upload).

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

Verified on 2026-11-01 (Phases 0-2, against a real PostgreSQL 16.15 server):

- `npm run lint` - 0 problems; `npm run typecheck` - clean in `shared`, `backend`, `frontend`
- `npm test` - 167 tests passing across 11 files, with no database required: auth and RBAC,
  application lifecycle, upload validation, storage provider, and the schema-contract tests
  that fail the build when a migration CHECK drifts from `@rh-sti/shared`
- `npm run test:integration` - 52 tests passing across 4 files against `rh_sti_id_test`:
  real migrations applied through `npm run db:migrate`, real rows, real argon2 hashes, real
  bytes on real disk, and real constraint violations (23514/23505) asserted by error code
- `npm run db:migrate` - applied all three migrations to `rh_sti_id`; `npm run db:status`
  reports `completedCount: 3, pending: []`. Rollback was exercised too: `db:rollback`
  reverted the newest batch and a re-run of `db:migrate` restored it
- `npm run dev` with the database live: `/api/v1/health` 200 and `/api/v1/health/ready`
  200 with `database: "ok", storage: "ok"`
- `npm run build` - `tsup` bundle and `vite build` both produce `dist/`
- `npm run format:check` - Prettier clean

The GitHub Actions pipeline has still not executed: the repository has no remote, so
[.github/workflows/ci.yml](.github/workflows/ci.yml) is unrun. Local verification stands in
for it for now.

## Where to read next

1. [docs/architecture.md](docs/architecture.md) - tiers, modules, auth, applications and uploads, RFID model
2. [database/ERD.md](database/ERD.md) - schema and the constraints that enforce the business rules
3. [docs/decisions.md](docs/decisions.md) - why Knex, why TypeScript is pinned, why uploads are sniffed not trusted
4. Phase plan: review queue and status history next (Phase 3)

## Configuration

Everything environment-specific is read once in `backend/src/config/env.ts` and
validated with zod; a bad `.env` fails at boot with the offending key named. See
`backend/.env.example` and `frontend/.env.example`.

Student photographs and signatures are written to a private directory outside the web
root (`STORAGE_DIR`, default `backend/storage/uploads`) and are git-ignored - never
commit personal data.
