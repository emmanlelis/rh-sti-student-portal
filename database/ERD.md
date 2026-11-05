# Entity relationship diagram

Schema agreed in Phase 1, applied one migration per phase. The table below records
what actually landed; the `students` row moved into the Phase 1 migration because
login verification had nothing to verify against without it.

| Phase | Migration | Tables introduced | Status |
|---|---|---|---|
| 1 | `20261031000001_baseline`, `20261031000002_identity` | `users`, `students`, `student_accounts`, `refresh_tokens` | applied |
| 2 | `20261031000003_applications` | `id_applications`, `student_documents` | applied |
| 3 | `20261105000001_status_history`, `20261105000002_history_deletion_restricted` | `application_status_history` | applied |
| 4 | - | `id_records`, `id_print_batches`, `id_print_batch_items` | planned |
| 5 | - | `rfid_cards`, `rfid_assignments`, `rfid_history` | planned |
| 6 | - | `replacement_requests`, `notifications`, `audit_logs` | planned |

Baseline creates no tables: only `pgcrypto` for `gen_random_uuid()` and the
`set_updated_at()` trigger function every mutable master reuses.

---

```mermaid
erDiagram
  USERS ||--o{ STUDENT_ACCOUNTS : "authenticates"
  USERS ||--o{ NOTIFICATIONS : "receives"
  USERS ||--o{ AUDIT_LOGS : "acted"
  USERS ||--o{ REFRESH_TOKENS : "holds"

  STUDENTS ||--o| STUDENT_ACCOUNTS : "may have a login"
  STUDENTS ||--o{ ID_APPLICATIONS : "submits"
  STUDENTS ||--o{ STUDENT_DOCUMENTS : "owns"
  STUDENTS ||--o{ ID_RECORDS : "holds"
  STUDENTS ||--o{ REPLACEMENT_REQUESTS : "requests"
  STUDENTS ||--o{ RFID_ASSIGNMENTS : "is issued"

  ID_APPLICATIONS ||--o{ STUDENT_DOCUMENTS : "attaches"
  ID_APPLICATIONS ||--o{ APPLICATION_STATUS_HISTORY : "records"
  ID_APPLICATIONS ||--o| ID_RECORDS : "produces"
  ID_APPLICATIONS ||--o| REPLACEMENT_REQUESTS : "created by"

  ID_RECORDS ||--o{ RFID_ASSIGNMENTS : "carries"
  ID_RECORDS ||--o| ID_RECORDS : "replaces"
  ID_RECORDS ||--o{ REPLACEMENT_REQUESTS : "targeted by"
  ID_RECORDS }o--|| ID_PRINT_BATCHES : "printed in"
  ID_PRINT_BATCHES ||--o{ ID_PRINT_BATCH_ITEMS : "contains"
  ID_RECORDS ||--o{ ID_PRINT_BATCH_ITEMS : "listed in"

  RFID_CARDS ||--o{ RFID_ASSIGNMENTS : "is assigned"
  RFID_ASSIGNMENTS ||--o{ RFID_HISTORY : "audited by"
  RFID_ASSIGNMENTS ||--o| RFID_ASSIGNMENTS : "supersedes"

  STUDENTS {
    uuid id PK
    text student_number UK "unique, YYYY-NNNNN"
    text first_name
    text middle_name
    text last_name
    text course
    text year_level
    text address
    text contact_number
    text school_email
    timestamptz deleted_at "soft delete"
  }

  USERS {
    uuid id PK
    text email UK
    text password_hash "argon2id"
    text role "student | admin"
    boolean is_active
    timestamptz last_login_at
  }

  STUDENT_ACCOUNTS {
    uuid id PK
    uuid user_id FK UK
    uuid student_id FK UK
    text status "pending | verified | rejected | disabled"
    uuid verified_by FK
    timestamptz verified_at
  }

  ID_APPLICATIONS {
    uuid id PK
    text application_number UK "APP-YYYY-NNNNNN from a sequence"
    uuid student_id FK
    text type "new | replacement"
    text status "12 workflow states"
    text full_name "snapshot at submission"
    text course "snapshot"
    text year_level "snapshot"
    text address "snapshot"
    text contact_number "snapshot"
    text school_email "snapshot"
    text photo_review_status "pending | approved | rejected"
    text signature_review_status
    text info_review_status
    timestamptz submitted_at
    uuid reviewed_by FK
    text decision_reason
    timestamptz created_at
    timestamptz updated_at
  }

  STUDENT_DOCUMENTS {
    uuid id PK
    uuid student_id FK
    uuid application_id FK
    text document_type "photo | signature | other"
    text storage_key UK "opaque, never a public URL"
    text mime_type "image/jpeg | image/png, sniffed"
    integer size_bytes
    text sha256 "64 hex"
    integer width_px
    integer height_px
    text review_status
    integer version
    boolean is_current
    timestamptz replaced_at
    uuid created_by FK
    timestamptz created_at
  }

  ID_RECORDS {
    uuid id PK
    text id_number UK
    uuid student_id FK
    uuid application_id FK
    text issue_type "new | replacement"
    text status "pending_print | printed | ready_for_release | released | replaced | deactivated"
    uuid print_batch_id FK
    uuid printed_by FK
    timestamptz printed_at
    timestamptz released_at
    uuid replaced_from_record_id FK "replacement chain"
    date valid_from
    date valid_until
  }

  RFID_CARDS {
    uuid id PK
    text uid_normalized UK "canonical hex, rule 6"
    text uid_display
    text manufacturer
    text serial_number
    text stock_status "in_stock | assigned | retired | voided"
    timestamptz first_assigned_at
  }

  RFID_ASSIGNMENTS {
    uuid id PK
    uuid rfid_card_id FK
    uuid id_record_id FK
    uuid student_id FK
    text status "assigned | active | disabled | replaced | lost | deactivated"
    uuid assigned_by FK
    timestamptz assigned_at
    uuid deactivated_by FK
    timestamptz deactivated_at
    text deactivation_reason
    uuid replacement_of_assignment_id FK
  }

  RFID_HISTORY {
    uuid id PK
    uuid assignment_id FK
    uuid id_record_id FK
    uuid student_id FK
    text event_type "assigned | deactivated | replaced | lost_reported | status_changed"
    text from_status
    text to_status
    text uid
    uuid performed_by FK
    timestamptz occurred_at
    text reason
  }

  REPLACEMENT_REQUESTS {
    uuid id PK
    text request_number UK
    uuid student_id FK
    uuid id_record_id FK
    text reason_type "lost | damaged | incorrect_info | other"
    text reason_detail
    text status "submitted | under_review | approved | rejected | fulfilled"
    text review_notes
    uuid reviewed_by FK
    uuid resulting_application_id FK
  }

  APPLICATION_STATUS_HISTORY {
    uuid id PK
    uuid application_id FK
    text from_status
    text to_status
    uuid changed_by FK
    text changed_by_role
    text reason
    timestamptz occurred_at
  }

  NOTIFICATIONS {
    uuid id PK
    uuid user_id FK
    text type "application_status | rfid_assigned | replacement_decision"
    text title
    text body
    text resource_type
    uuid resource_id
    text channel "in_app | email | push"
    timestamptz read_at
    timestamptz created_at
  }

  AUDIT_LOGS {
    uuid id PK
    uuid actor_user_id FK
    text actor_role
    text action
    text entity_type
    uuid entity_id
    jsonb before
    jsonb after
    text ip_address
    text request_id
    timestamptz occurred_at
  }

  ID_PRINT_BATCHES {
    uuid id PK
    text batch_number UK
    uuid created_by FK
    integer item_count
    timestamptz created_at
  }

  ID_PRINT_BATCH_ITEMS {
    uuid id PK
    uuid batch_id FK
    uuid id_record_id FK
  }

  REFRESH_TOKENS {
    uuid id PK
    uuid user_id FK
    text token_hash UK
    timestamptz expires_at
    timestamptz revoked_at
    text device_info
  }
```

---

## Phase 2: applications and documents

Two decisions in this schema are easy to question later, so they are recorded here as
well as in `docs/decisions.md`.

**No `photo_document_id` / `signature_document_id` pointer on `id_applications`.** An
earlier draft had them. They were dropped because "which file is the current photo"
would then be stated in two places that can disagree, and the partial unique index
`student_documents_one_current_per_application` already answers that question
authoritatively. The printing phase reads that index.

**No `original_filename` column.** The name a browser sent is untrusted input, and
every use for it - guessing a type, building a path, filling a download name - is an
injection vector. The generated `storage_key` and the sniffed `mime_type` cover the
legitimate needs; the download filename is synthesised from
`<document_type>-v<version>.<ext>` at request time.

**Supersede, never overwrite.** Re-uploading a photo marks the previous row
`is_current = false` with `replaced_at` and inserts version N+1 under a new key, inside
one transaction with `SELECT … FOR UPDATE` on the application row. The old bytes stay
fetchable, which is what makes the reviewer's audit trail survive a correction.

## Integrity rules expressed in the database

Application code is not the only enforcement point. Requirements 23.1-23.6 are
backed by constraints, so a concurrent admin race cannot produce an invalid state.

```sql
-- Applied in Phase 2. Requirement 5: a student cannot have two live photos or two
-- live signatures on one application, but superseded versions accumulate freely. A
-- UNIQUE over (application_id, document_type, is_current) would allow only one
-- rejected upload, so the predicate belongs in the index.
CREATE UNIQUE INDEX student_documents_one_current_per_application
  ON student_documents (application_id, document_type)
  WHERE is_current;

-- Applied in Phase 2. The key is uuid-shaped and extension-limited, so a row written
-- by hand cannot smuggle a traversal path or an absolute path past the StorageProvider.
ALTER TABLE student_documents
  ADD CONSTRAINT student_documents_key_generated CHECK (
    storage_key ~ '^documents/[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$'
  );

-- Applied in Phase 2. A submission needs both attachments. A CHECK cannot contain a
-- subquery in PostgreSQL, so this one is a BEFORE trigger on the same table instead.
CREATE TRIGGER id_applications_require_documents_on_write
  BEFORE INSERT OR UPDATE OF status ON id_applications
  FOR EACH ROW EXECUTE FUNCTION id_applications_require_documents();

-- Rule 1: one current active ID per student.
CREATE UNIQUE INDEX uq_active_id_per_student
  ON id_records (student_id)
  WHERE status IN ('pending_print','printed','ready_for_release','released');

-- Rule 3: one card cannot be live on two ID records at once.
CREATE UNIQUE INDEX uq_active_rfid_card
  ON rfid_assignments (rfid_card_id)
  WHERE status IN ('assigned','active');

-- Rule 2: one ID record cannot carry two live RFID assignments.
CREATE UNIQUE INDEX uq_active_rfid_per_record
  ON rfid_assignments (id_record_id)
  WHERE status IN ('assigned','active');

-- Rule 6: a UID is never reused, recorded or not.
CREATE UNIQUE INDEX uq_rfid_card_uid ON rfid_cards (uid_normalized);

-- Rules 4 and 10: history tables are append-only, enforced by trigger. The function
-- skips referential actions (pg_trigger_depth() > 1) so an ON DELETE SET NULL from a
-- parent can still run, and it cannot cover TRUNCATE - a row trigger never fires on
-- truncate. The guarantee is "no authored statement edits a decision", not immutability.
CREATE TRIGGER rfid_history_is_append_only
  BEFORE UPDATE OR DELETE ON rfid_history
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();
```

Partial indexes are the reason PostgreSQL is required; SQLite and MySQL cannot
express "unique only while the row is active". The rules on `id_records`,
`rfid_assignments` and `rfid_history` are the Phase 4-6 migrations; they are listed here
now because the diagram is the single place the whole set is reviewed together.

## Column conventions

- Primary keys: `uuid`, generated with `gen_random_uuid()`.
- Every table: `created_at timestamptz not null default now()`.
- Mutable masters also carry `updated_at` and, where a record must survive deletion
  for audit reasons, `deleted_at` (soft delete).
- Status columns are `text` plus a `CHECK` constraint rather than PostgreSQL `ENUM`
  types - see `docs/decisions.md`.
