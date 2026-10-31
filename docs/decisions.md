# Decision log

Short records of the choices that a later reader will otherwise question. Dates are
when the decision was taken in this repository.

---

## 2026-10-31 - TypeScript pinned to 5.9.3, not 7.0.2

`typescript@latest` is 7.0.2. `typescript-eslint@8.72.1` declares
`peerDependencies.typescript: ">=4.8.4 <6.1.0"`, so TS 7 leaves the linting layer
unsupported. Lint enforcement matters more here than the compiler rewrite, so the
workspace is pinned to the 5.9 line.

**Revisit when:** typescript-eslint publishes a range covering TS 7. Then bump the pin
in all four `package.json` files at once and re-run `npm run verify`.

## 2026-10-31 - Knex with hand-written SQL migrations, not Prisma or TypeORM

Requirements 23.1-23.6 are enforced with PostgreSQL **partial unique indexes**
(`... WHERE status IN ('assigned','active')`). Prisma cannot express a partial unique
constraint in its schema, so the invariant would exist only in application code and
could be broken by a concurrent admin assignment. TypeORM would work but adds a
decorator layer that hides the SQL this project has to defend in a written report.

**Consequence:** migrations are plain SQL inside `backend/src/db/migrations`, reviewed
like any other source file. The database choice is now load-bearing.

## 2026-10-31 - `text` + `CHECK` instead of PostgreSQL `ENUM`

Adding a workflow state is an ordinary `ALTER TABLE ... DROP/ADD CONSTRAINT`
migration, and the permitted values are visible in the table definition. `ALTER TYPE
... ADD VALUE` cannot run inside a transaction on older PostgreSQL and enum labels are
awkward to rename. The allowed sets are already declared once in `@rh-sti/shared`, so
each migration restates them as a CHECK and the two are kept in step by tests.

## 2026-10-31 - Express 5

Rejected promises thrown by async handlers are forwarded to the error middleware by
the framework. Under Express 4 every route needed an async wrapper or
`express-async-errors`; that whole class of "forgot to catch, request hangs" bugs is
now structurally impossible. `errorHandler` in `src/http/errors.ts` relies on it.

## 2026-10-31 - Backend runs as native ESM (`"type": "module"`, NodeNext)

Relative imports therefore carry explicit `.js` extensions in `backend/` and
`shared/`. The frontend uses extensionless imports because Vite and
`moduleResolution: bundler` do not require them. The difference is per-tier on
purpose; mixing the two conventions in one file is the usual source of confusion.

## 2026-10-31 - `@rh-sti/shared` is consumed as TypeScript source

`shared/package.json` exports `./src/index.ts`. The frontend resolves it through Vite,
the backend through `tsx` in development and `tsup` in the build, which inlines the
shared code into `dist/server.js`. No build orchestration, no stale `.d.ts` files.

**Known consequence:** `dist/` does not contain the `.ts` migration files. Production
migrations run through `tsx src/db/scripts/*`, and Phase 7 must decide between copying
compiled migrations into `dist` or shipping the SQL as plain `.sql` files. Tracked
under packaging in the Phase 7 plan.

## 2026-10-31 - Database connection is created lazily

`getKnex()` builds the pool on first use, and `DATABASE_URL` is an optional variable.
`npm run dev` therefore works on a machine where PostgreSQL has not been installed
yet, which is exactly the state this repository starts in. `/api/v1/health/ready`
answers 503 with `database: "not_configured"` instead of reporting false health.

**Consequence:** every data route added from Phase 1 onward must keep working with a
possibly-absent pool; the readiness probe is the agreed gate.

## 2026-10-31 - `process.loadEnvFile()` instead of the `dotenv` package

Node 22.12+ reads `.env` natively and real environment variables take precedence,
which is the behaviour CI needs. One fewer dependency and no import-order trap
(`dotenv.config()` before other imports is a classic silent failure).

## 2026-10-31 - `pino` + `pino-http`, redacting credentials

Structured JSON logs with a built-in redact list for `password`, `authorization` and
`cookie`. Student photographs and ID data make this a personal-data system, so log
output is treated as a leak surface rather than a debugging convenience.

## 2026-10-31 - Vite proxies `/api` in development

Browser requests stay same-origin, so no CORS preflight interferes with development
and the `CORS_ORIGIN` allow-list is only exercised when the frontend is served
separately. The list still has to be configured because Phase 1 uses credentialed
cookies, where a wildcard origin is not legal.

## 2026-10-31 - Uploads go to a private directory behind a `StorageProvider`

Photos and signatures are stored on the server's local disk under `STORAGE_DIR`
(default `backend/storage/uploads`), never in the database and never in `frontend/`.
`StorageProvider` (`backend/src/services/storage/provider.ts`) is the only interface
that touches bytes, so moving to S3-compatible storage later is one new provider file
plus one line in the factory: no route, service or column changes, because the database
holds an opaque `storage_key` rather than a path or URL.

The boot-time check in `config/env.ts` refuses to start if `STORAGE_DIR` resolves inside
`frontend/`, because that tree is what gets copied to the web server and a photo there is
a public URL with a student's face on it.

**Consequence:** the bytes are reachable only through `GET /api/v1/documents/:id/content`,
which authenticates, checks ownership and answers `Cache-Control: private, no-store`.
A deployment must back up `STORAGE_DIR` alongside the database dump; one without the
other restores a table of unreadable rows.

## 2026-10-31 - Magic-byte image sniffing, not `file-type` or the declared MIME type

Requirement 5 says "validate file type". The `Content-Type` a browser sends and the
filename a user chose are both claims from an untrusted party, so
`modules/documents/image-validation.ts` reads the signature and the header that carries
the dimensions (PNG `IHDR`, JPEG marker walk to a start-of-frame, plus a JPEG end-of-image
check for truncation) and records what the bytes proved.

`file-type` and `sharp` were left uninstalled: the format set is two types, the dimension
read is nine lines, and a native image dependency would have to be rebuilt on every
target machine. `sharp` stays deferred until a phase actually resizes anything.

## 2026-10-31 - Uploads are written file-first, row-second, with a compensating delete

An upload inserts the row only after the bytes are stored, and deletes the file if the
database then refuses. The order is deliberate: a row pointing at nothing is read by a
reviewer and shows up as a broken image, whereas an untracked file is invisible until the
sweep finds it. `npm run storage:sweep` (dry run unless `--apply`, 15-minute grace period)
covers the window a crash can survive - a process killed between the two writes.

## 2026-10-31 - Rejected uploads supersede instead of overwriting

`student_documents` keeps every version with `is_current`, `version` and `replaced_at`, and
a partial unique index (`... ON (application_id, document_type) WHERE is_current`)
guarantees one current photo and one current signature per application. Overwriting the
file in place would destroy the record of what an administrator rejected, which the
requirements ask replacement history to preserve.

There is no `photo_document_id` pointer on the application: "which file is current" would
then live in two places, and the index already answers it authoritatively.

## 2026-10-31 - The uploaded filename is never stored

`original_filename` is the obvious column, and it is a stored injection vector: it gets
used to guess a type, build a download name, and render in a review screen. Nothing here
needs it - keys come from the document's own uuid, the MIME type comes from the bytes, and
`Content-Disposition` synthesises `photo-v2.jpg`. The migration header records the same
decision so a later reader does not "helpfully" add the column back.

## 2026-10-31 - Cross-student access is 403, not 404

Phase 1 chose 403 for a student reading another student's record, and Phase 2 keeps it for
applications and documents. 404 would be the right answer only if the goal were to hide the
existence of the id; but these ids are UUIDs handed to the legitimate owner by the API, so
existence is already proven, and a wrong status code costs an hour of debugging every time
a token maps to the wrong account.

## 2026-11-01 - A live-PostgreSQL suite beside the unit suite, not instead of it

Phases 0-2 were verified by tests that parse the migration SQL and by fakes for the database
and storage. Installing PostgreSQL 16.15 made both kinds of claim testable, so
`npm run test:integration` (52 tests, 4 files, `backend/test-integration/`) now runs the real
server, while `npm test` keeps running with no database at all.

Two things the paper tests structurally could not catch:

- **42P17.** `refresh_tokens_live_idx` was written as `WHERE revoked_at IS NULL AND
  expires_at > now()`. An index predicate must be IMMUTABLE and `now()` is STABLE, so the
  migration failed at `CREATE INDEX` time on a real server and passed every text-based check
  on the way in. The predicate is now `revoked_at IS NULL` alone, with expiry filtered in the
  query; the index is still the smaller one. A regression test reads `pg_indexes.indexdef` and
  fails if `now()` ever comes back.
- **`db:status` printing `[object Object]`.** Knex returns completed migrations as strings and
  pending ones as `{ file, directory }`, so only a live run with both states present showed it.

The suite is fenced so it cannot hit real data: the target database name is derived from
`DATABASE_URL` by appending `_test`, and `assertTestDatabase` runs twice - once before the
worker starts, once inside it before the first `TRUNCATE`. Migrations are applied through the
real `npm run db:migrate` rather than a second runner, so the operator command stays honest.

## 2026-11-01 - `TRUNCATE ... RESTART IDENTITY` does not reset every sequence

`id_applications.application_number` is built from `nextval()` inside a larger column default
(`'APP-' || to_char(...) || lpad(nextval(...))`). Because the sequence is not `OWNED BY` that
column, `RESTART IDENTITY` skips it and the second test run started at `APP-2026-000006`. The
harness resets it explicitly. Worth remembering for Phase 3: any sequence reached through a
composed default needs its own restart, and a test that asserts a first-numbering value is the
only reliable way to notice.

## 2026-11-01 - Blank `DATABASE_URL` means "no database", not "invalid"

The unit suite proves the no-database responses (`/health/ready` 503 with
`database: "not_configured"`) on a machine where `backend/.env` now contains a working URL, so
`vitest.config.ts` injects `DATABASE_URL: ''` - process env beats the file loader - and
`env.ts` normalises a blank or whitespace-only value to `undefined` before the format check
runs. An operator switching the database off with an empty line is the same case, and it should
not stop the API from booting.

## Deferred, deliberately not installed yet

`sharp`, `file-type` (superseded by the byte sniffing above), `react-hook-form` +
`@hookform/resolvers`, `recharts`, `signature_pad` (Phase 3 and 7), `playwright` (Phase 7).
`argon2`, `jose` and `multer` were installed in Phases 1 and 2. `sharp` and `argon2` are
native builds, so they are installed only when a phase actually needs them, keeping the
scaffold reproducible.
