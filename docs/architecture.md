# Architecture

Status: **Phase 2 implemented** (auth, student records, applications, photo and signature
upload). Scaffold approved in the Phase 1 analysis on 2026-10-31.

## Shape

```
Browser  React SPA (Tailwind, responsive)
   |  same-origin /api in dev via Vite proxy; Bearer + httpOnly refresh cookie
   v
Express 5 API  ->  route -> zod validate -> authorize -> service -> repository
   |                middleware: helmet, cors, pino-http, error handler
   +-- StorageProvider        (Phase 2: photos and signatures, local private disk)
   +-- RfidReaderProvider    (Phase 5: manual entry now, USB/NFC/serial later)
   +-- NotificationChannel   (Phase 6: in-app now, email/push later)
   v
PostgreSQL 16  ->  versioned SQL migrations, partial unique indexes, append-only history
```

Dependencies point downward only. A route never touches Knex directly, and the RFID
provider never knows about HTTP, so hardware, storage and delivery changes stay
inside their own directory.

## Modules

Each backend module owns `routes`, `controller`, `service`, `repository`, `schemas`:

`auth` `users` `students` `applications` `documents` `id-records` `rfid`
`replacements` `notifications` `dashboard` `printing` `audit`

Cross-module effects go through services, not by importing another module's
repository. The one exception agreed up front: status transitions are guarded by
`@rh-sti/shared`, never by a module-local copy.

## Where the contract lives

`shared/src/` is the single source of truth for:

| Concern | File | Used by |
|---|---|---|
| Status vocabularies | `statuses.ts` | DB CHECK constraints, API guards, UI badges |
| Legal transitions | `transitions.ts` | review endpoints, student timeline |
| UID canonicalisation | `rfid-uid.ts` | assign endpoint, search lookup, admin form |
| Field formats | `identifiers.ts` | both zod layers |
| Submit readiness | `application-readiness.ts` | submit guard, student form |
| Upload limits and field name | `uploads.ts` | multer limits, image validator, DB CHECK, form copy |

If a status were declared twice, the admin screen and the database could disagree -
which is precisely how duplicate RFID assignments get missed.

## Authentication (Phase 1)

- argon2id password hashing.
- Access token 15 minutes, kept in memory by the client.
- Refresh token 7 days, `httpOnly` `Secure` `SameSite=Strict` cookie, stored hashed,
  rotated on use; reuse of an old token revokes the whole family.
- `requireRole('admin')` for admin surfaces; `requireOwnStudent` on every student
  route so ownership is checked by object id, not by role alone (requirement 17).
- Audit hook records every mutating admin request into `audit_logs`.

## Applications and uploads (Phase 2)

| Endpoint | Caller | Purpose |
|---|---|---|
| `POST /api/v1/applications` | student | get-or-create the draft; snapshot taken from the verified student row |
| `PATCH /api/v1/applications/:id` | student | correct course, year level, address, contact number, school email |
| `POST /api/v1/applications/:id/submit` | student | readiness-gated draft transition to `submitted` |
| `GET /api/v1/applications`, `GET /api/v1/applications/:id` | student (own) / admin (all) | status, information, current documents, outstanding items |
| `POST /api/v1/applications/:id/documents` | student | multipart `file` + `type` (`photo` or `signature`) |
| `GET /api/v1/documents/:id` | owner / admin | metadata only |
| `GET /api/v1/documents/:id/content` | owner / admin | the bytes, `private, no-store`, `nosniff` |

The upload path is the one place a request body can reach the filesystem, so it is
narrowed at every step: `multer.memoryStorage()` with `MAX_DOCUMENT_BYTES` and a
single-field limit, then magic-byte validation, then a key generated from the new
document's uuid (`documents/<2 hex>/<uuid>.<jpg|png>`), then the row. The client's
filename is discarded and never stored; `Content-Disposition` uses a synthesised name.

Readiness (`computeApplicationReadiness`) is shared with the student form, so the API and
the UI cannot disagree about what is outstanding. Submission additionally requires a
current photo and a current signature in the database - enforced by a trigger, because the
queue builders of later phases need the same guarantee the form gives.

Storage is a `StorageProvider` behind `services/storage/`. The local-disk provider writes
`.part` then renames, applies a second containment check after the key allowlist, and is
probed by `/api/v1/health/ready`. `npm run storage:sweep -w @rh-sti/backend` reports files
no row describes (dry run; `--apply` deletes), which is the residue of a process killed
between the file write and the row insert.

## Review and status history (Phase 3)

| Endpoint | Caller | Purpose |
|---|---|---|
| `GET /api/v1/review/queue` | admin | submitted and under-review applications, oldest first, paginated, optional status filter |
| `POST /api/v1/applications/:id/decision` | admin | `approve`, `request_correction` or `reject`, with the three part verdicts and a remark |

Only what the queue returns is decidable. A second decision on an application that has
already left `submitted`/`under_review` is refused with 409, a rejection or send-back
without an explanation is refused with 422, and the database refuses it again:
`application_status_history_reason_when_negative` fails if `to_status` is `rejected` or
`needs_correction` and the reason is blank. A send-back additionally has to mark at least one
part `rejected` - "correct it" with no part named tells the student nothing - while a
rejection is deliberately allowed to carry none, because an application can be refused for a
reason that is not any of the three parts.

Requirement 7 is the reason the history table exists. Every transition is appended in the
same transaction as the status update it describes - proved by an integration test whose
trigger makes the history insert fail and asserts the application row stayed put. Section 3
has no `submitted -> approved` edge, so an approval is the path
`submitted -> under_review -> approved`, one row per step, each stamped a millisecond apart
so an "oldest first" read of one application never has to break a tie.

`changed_by` is `ON DELETE SET NULL` and `changed_by_role` is not null: an administrator who
leaves the institution must not take the record of their decisions with them, and the row
still says what capacity the change was made in. The append-only trigger blocks an UPDATE or
DELETE that anybody wrote; [decisions.md](decisions.md) states precisely what it does not
block, because the guarantee is narrower than "immutable".

The history's own foreign key is `ON DELETE RESTRICT`, which a follow-up migration had to put
in place after the first one shipped a cascade. Requirement 17 asks for a durable audit trail,
and a cascade means one `DELETE FROM id_applications` erases both the application and the
record of who decided it. So a decided application cannot be hard-deleted at all, while a
draft with no history row still can - nothing has been decided about it - and
`student_documents` keeps its cascade, so the uploads themselves do go with the row. The
removal of a student's data is a later-phase operation with the history table in front of it,
not a side effect of a delete.

A resubmission after a send-back starts a new round: the three part verdicts return to
`pending`, and the remark and the reviewer attribution are cleared. Nothing is lost by that
reset - the round that refused the application is kept in `application_status_history`, which
is where a decision is recorded for good, whereas the columns on the row describe the round
now being judged.

The browser client keeps the access token in memory only. A 401 carrying `TOKEN_EXPIRED` or
`UNAUTHORIZED` triggers exactly one refresh, and concurrent 401s share that single in-flight
renewal - presenting a rotating refresh token twice reads as theft and revokes the whole
family. `ProtectedRoute` and the role navigation decide which screen a session lands on,
which is presentation, not protection: the API re-runs the ownership and role check on every
request.

## RFID design

A UID is attached to an **ID record**, not to a student or an application. That is
what allows a replacement to issue a new card while requirement 11 keeps the old
assignment intact: `rfid_assignments` rows are never overwritten, they are
transitioned to `replaced` and a successor row points back through
`replacement_of_assignment_id`.

Physical cards are registered separately in `rfid_cards`, so "UID unique" (rule 6)
and "UID not currently in use" (rule 3) are two different constraints rather than
one overloaded column.

Reading side: `RfidReaderProvider` with `manual` and `keyboard-wedge` implementations
shipped in Phase 5. Adding a real reader means one provider file and one button; no
route, service or table changes. Requirement 12 explicitly forbids assuming a model,
and this is where that assumption would otherwise leak.

## Printing (Phase 4)

Preview is rendered server-side from the **approved application snapshot**, never
from the live `students` row, so a profile edited after approval cannot change what
gets printed. Gate: status must be `approved`/`for_printing`; `ready_for_release`
additionally requires an active RFID assignment (requirement 23.7-23.8).

## Non-goals of the scaffold (Phase 0, kept for the record)

The scaffold shipped with no authentication, no student tables and no upload handling.
`DATABASE_URL` was optional from the start specifically so the repository could be reviewed
before PostgreSQL was installed; that is still true, and `/api/v1/health/ready` now reports
both `database: "not_configured"` and `storage: "missing"` rather than pretending to be
healthy.
