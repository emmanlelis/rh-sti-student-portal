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

## 2026-11-05 - A one-click decision is recorded as the path it actually takes

The review screen offers Approve, Send back and Reject, but section 3's state machine has no
`submitted -> approved` edge: a decision passes through `under_review`. So the API walks the
path and appends one history row per step, rather than writing a single
`submitted -> approved` row that describes a transition the workflow never allows. The history
is the audit trail, so it has to read like the machine it documents.

The rows are stamped `now() + make_interval(secs => ?::double precision)`, one millisecond
apart, so a timeline sorted by `occurred_at` puts the steps in the order they were taken
without pretending the review took a millisecond per click. Two details only a live server
tells you: `make_interval` has no microseconds parameter - its fractional unit is
`secs double precision` - and a bound parameter arrives as `unknown`, which matches no
signature, hence the explicit cast.

## 2026-11-05 - Append-only history: what the trigger actually guarantees

A `BEFORE UPDATE OR DELETE ... FOR EACH ROW` trigger refuses writes against
`application_status_history`, so no statement anybody types can rewrite or drop a recorded
decision. That is the whole claim, and the honest version of it is narrower than "immutable":

- **Referential actions are exempt**, at `pg_trigger_depth() > 1`. `ON DELETE SET NULL` from
  `users` runs an UPDATE on this table, and without the exemption the record of a decision
  would make the person who made it impossible to delete. What survives the distinction is
  the part that matters: no authored statement can edit or remove a decision, and removal is
  only ever the side effect of deliberately deleting the application or the administrator it
  was about.
- **`TRUNCATE` is not covered at all**, because a truncate statement fires no row-level
  triggers. The test harness truncates this table to reset the database, which is the proof:
  the trigger defends against editing a decision, not against wiping the table. A maintenance
  or restore operation is outside its reach, and treating it as protection there would be a
  mistake in whoever relied on it.
- **A CHECK constraint can be dropped** by a migration, as this very file's next entry shows.
  Everything in the schema is a rule the application is expected not to break; the database
  only enforces it against the paths it covers.

The function reads its table name from `TG_TABLE_NAME` instead of hard-coding it, because the
Phase 5 card history needs the same rule.

## 2026-11-05 - History survives the application: the cascade became a RESTRICT

The first cut of the history migration gave `application_id` an `ON DELETE CASCADE`, reasoning
that a student's data-removal request should take a draft's history with it. Review caught
what that costs: requirement 17 asks for an audit trail, and a cascade means a single
`DELETE FROM id_applications` erases both the application and the record of who decided it -
the trail disappears along with the thing it describes.

The FK is now `ON DELETE RESTRICT`, applied by a new migration rather than by editing the
applied one; the applied file stays as it ran locally, and the follow-up says on its face what
it undoes and why. The consequences are the useful ones: a decided application cannot be
hard-deleted, a draft with no history row still can (nothing has been decided about it, so
there is nothing to lose), and `student_documents` keeps its cascade so a student's uploads do
go with their row. Data removal, when a later phase implements it, becomes an operation that
has to deal with the history explicitly instead of getting it for free.

`changed_by` remains `ON DELETE SET NULL`. An administrator leaving the institution costs the
trail a name, not a record - which is also why the trigger's depth exemption is still needed.

## 2026-11-05 - A resubmission resets the verdicts; the history keeps the round

`markSubmitted` now sets the three part verdicts back to `pending` and clears `decision_reason`
and `reviewed_by`. Those columns describe the round being judged, and leaving a rejected
photograph verdict on an application whose photograph has been replaced means the next
administrator reviews a stale answer - or, worse, a student who fixes the fault arrives with
the fault still on the record.

Nothing is destroyed: the decision that sent it back stays in `application_status_history`,
with its reason and its `changed_by`, which is where a decision is recorded for good. The
clearing of `reviewed_by` follows the same logic - it belongs to the verdicts it accompanied.

## 2026-11-05 - A send-back must name a part; a rejection need not

`request_correction` without at least one `rejected` item is refused with 422, because the
reset above makes that request self-erasing: the student is told to correct something, all
three verdicts return to `pending`, and the record says nothing about what was wrong. A
rejection is deliberately held to no such rule - an application can be refused for something
that is not any of the three parts (ineligibility, a duplicate request), and forcing a rejected
part would put a verdict on the record the administrator never gave. The asymmetry is the
point: the correction's whole job is to say what to redo.

The review screen mirrors the rule by disabling "Send back for corrections" until a part is
marked rejected. The backend stays authoritative; a client that skips the check gets the 422.

## 2026-11-05 - Attribution is in the audit table, not in the queue

The queue query stopped selecting `reviewed_by`, and `ApplicationSummary` still exposes no
administrator id. The fields existed in the row types with a comment claiming the UI could show
who decided, which was false in both directions: a raw uuid is not a name, and the read surface
deliberately does not carry one. Showing "decided by which administrator" needs a join to
`users` and a decision about whether administrators are nameable to each other - Phase 6
reporting work, not something to half-build now. The data is not hidden from the system;
`application_status_history.changed_by` is requirement 17's record and is written on every
decision.

## 2026-11-05 - The reviewer's remark is cleared only after the API accepts it

The review form used to blank the verdicts and the remark as it fired the request, so a 409 -
decided by a colleague a second earlier - threw away a paragraph the administrator had typed
and made them rewrite it from memory. Clearing now happens in the mutation's success callback.
The same round also moved the 2,000-character limit into `@rh-sti/shared`, where the request
schema and the textarea's `maxLength` read one constant, instead of the screen letting a
reviewer write an essay that only fails after a round trip.

## 2026-11-05 - The verdict lives on the application, not on the stored document

`student_documents.review_status` is set to `pending` at upload and never written again. The
three verdicts an administrator records live on `id_applications` (`photo_review_status` and
its two siblings), because a decision is about the application as filed and a superseded
version of a photograph keeps the verdict that was made about it.

The review screens therefore read the application's columns and show only version and
dimensions beside the image. Rendering the document's own status as well produced a page where
one photograph was simultaneously "Pending" and "Rejected" - true of two different rows, and
unreadable to a student.

## 2026-11-05 - The browser keeps the access token in memory and renews it once at a time

Nothing writes a token to `localStorage`: an injected script can read that storage freely and
cannot read a module variable. The cost is that a reload loses the bearer token, which the
`httpOnly` refresh cookie pays for through `/auth/refresh` at boot.

Renewal is single-flight - concurrent 401s share one in-progress refresh, and a page that
mounts twice (React StrictMode in development) makes one bootstrap call, not two. The backend
rotates the refresh token on use and revokes the whole family when it sees a value presented
twice, so a naive retry loop is indistinguishable from theft: it would sign the student out of
a session that was working.

`ProtectedRoute` and the role navigation pick the screen a session lands on. That is
presentation - the API re-runs `requireRole` and the ownership check on every request, and a
student who types `/admin/review` is bounced, while a direct `POST` to a decision endpoint is
answered with 403.

## Deferred, deliberately not installed yet

`sharp`, `file-type` (superseded by the byte sniffing above), `react-hook-form` +
`@hookform/resolvers`, `recharts`, `signature_pad` (the student application form and upload
UI, and Phase 7), `playwright` (Phase 7).
`argon2`, `jose` and `multer` were installed in Phases 1 and 2. `sharp` and `argon2` are
native builds, so they are installed only when a phase actually needs them, keeping the
scaffold reproducible.
