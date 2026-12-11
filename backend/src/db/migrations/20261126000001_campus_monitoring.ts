import type { Knex } from 'knex';

/**
 * CM-2: the campus entry/exit register - doors, passages, and the visitor book that will use them.
 *
 * This is the IoT half of the ID system: two readers at two doors report the plastic they saw, and the
 * school answers with what it already knows about that plastic. Nothing here duplicates a student or a
 * card. `campus_events` holds a reference to `rfid_cards` and to `students`, and a scan is resolved
 * through the same `uid_normalized` -> live `rfid_assignments` -> `students` path the assignment desk
 * uses; there is no copy of a UID, no copy of a name, and no second notion of who holds a credential.
 *
 * The decisions this migration encodes:
 *
 * - **Direction lives on the device, not in the request.** `campus_devices.direction` is one of `in`
 *   / `out`, fixed when the reader is registered, and `campus_events.direction` is the same word copied
 *   into the row at the moment of the tap. The copy is not redundancy: a door rewired the other way in
 *   March must not rewrite what the register said in January. It is the same reasoning the
 *   `*_by_role` columns follow - a fact stated as it was when it was decided.
 * - **A device's secret is never stored, only its digest.** `secret_digest` holds the SHA-256 of the
 *   key the reader presents, in the shape `refresh_tokens` already uses (opaque 32 bytes, digested at
 *   rest, compared in constant time). Nothing that can be turned back into the key exists in the
 *   database, so a read-only dump of this table cannot open a gate, and the digest is a legitimate
 *   column to hand to the monitoring screen's query - which is why no read surface ever selects it.
 * - **The debounce window is per door.** `dedupe_seconds` sits on the device row rather than in one
 *   environment constant because a gate that swallows a second tap and a turnstile that re-reads every
 *   three seconds are different pieces of hardware; the shared bounds
 *   (`MIN/MAX_CAMPUS_DEDUPE_SECONDS`) are what the CHECK below states.
 * - **One event table, tagged.** `holder_kind` says whether the passage belongs to a student or to a
 *   visitor, and exactly one of `student_id` / `visitor_id` is filled. The alternative - a second
 *   table - would make the monitoring screen union two feeds to show one column of arrivals, and would
 *   let the same UID appear with a student's name on one side and nobody's on the other. The
 *   visitor *events* stay separate in the sense the brief asks for: they can be counted, filtered and
 *   reported without touching a student row, and they never resolve through `rfid_assignments`.
 * - **A rejection is an event; a duplicate is not.** `outcome` and `refusal` let the screen show the
 *   card someone held up to a reader that would not take it, which is the only place a gate problem
 *   becomes visible. `duplicate` is refused at the door and never written, because a card resting on a
 *   reader is the same passage counted twice - a feed of those is not evidence, it is noise.
 * - **`unknown_card` is the one event with no card row.** The UID is copied onto the event
 *   (`uid_normalized`) precisely so that plastic the register has never seen still leaves a trace;
 *   every other event names the registered card. `campus_events_card_resolution` states that split.
 * - **`student_id` is SET NULL and `card_id` is RESTRICT.** Losing a person from the roster must not
 *   destroy the record that they walked in at 07:42 - the same argument `id_records.released_by`
 *   makes about a departed employee - while the card itself is the identity the passage was about, and
 *   the register never deletes a card anyway. That SET NULL is why every holder CHECK below is written
 *   as an implication from the column that is *present*: a CHECK that demanded "a student event has a
 *   student" would be violated by the very referential action the foreign key asks PostgreSQL to
 *   perform, which is the trap `rfid_assignments` documents for `assigned_by`.
 * - **Visitors are not accounts.** No `users` row, no `student_accounts` row, no `students` row: the
 *   book is its own table, and the pass it issues is an `rfid_cards` row carrying the `visitor_pass`
 *   stock status that already exists. The pass UID is a reference, not a column, so a pass re-issued
 *   to a later visitor is the same card registered once. `visitors.rfid_card_id` is therefore indexed
 *   and deliberately *not* unique - the newest covering window wins, which is a query rule, not a
 *   constraint.
 *
 * No write guard on `campus_devices` or `visitors`: the first is configuration the provisioning script
 * rewrites when a reader is rotated, and the second has no write path in this phase at all.
 * `campus_events` is append-only through `reject_append_only_write()`, the shared function
 * `application_status_history`, `id_print_events` and `account_deletions` already use - including its
 * one exemption for referential actions, which is the branch that lets the `SET NULL` above run.
 *
 * `down()` refuses while the register or the book holds a row, in the shape the RFID rollbacks use.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE campus_devices (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- What the office calls the reader. Unique, because the provisioning script rotates a key by
      -- name and two rows answering to one name would make "rotate the entrance" a coin flip.
      name            text NOT NULL UNIQUE,
      location        text,

      -- The ruling the whole feature turns on: the door's direction is configured here and never sent
      -- by the reader.
      direction       text NOT NULL,

      -- sha256(secret), lowercase hex. The secret itself exists only in the moment the provisioning
      -- script prints it.
      secret_digest   text NOT NULL UNIQUE,

      -- How long a tap at this door counts as the same passage.
      dedupe_seconds  integer NOT NULL DEFAULT 60,

      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT campus_devices_name_present CHECK (length(btrim(name)) > 0),
      CONSTRAINT campus_devices_location_present CHECK (location IS NULL OR length(btrim(location)) > 0),
      CONSTRAINT campus_devices_direction_valid CHECK (direction IN ('in', 'out')),
      CONSTRAINT campus_devices_digest_shape CHECK (secret_digest ~ '^[0-9a-f]{64}$'),
      CONSTRAINT campus_devices_dedupe_bounds CHECK (dedupe_seconds BETWEEN 1 AND 3600)
    );

    COMMENT ON TABLE campus_devices IS 'The doors. One row per registered reader, with the direction it runs and the digest of the key it presents.';
    COMMENT ON COLUMN campus_devices.direction IS 'in | out, fixed at registration. A scan request carries no direction, so this column is the only answer to which way the person went.';
    COMMENT ON COLUMN campus_devices.secret_digest IS 'sha256 of the device key, hex. Nothing reversible: the key is printed once by db:provision-device and is never stored.';
    COMMENT ON COLUMN campus_devices.dedupe_seconds IS 'Per-door debounce ceiling, in whole seconds (1-3600). A second tap of the same card at the same door inside this window is answered duplicate and not recorded.';

    CREATE TRIGGER campus_devices_set_updated_at
      BEFORE UPDATE ON campus_devices
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  `);

  await knex.raw(`
    CREATE TABLE visitors (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      full_name       text NOT NULL,
      -- The person or office being visited, as the receptionist writes it. One column because the
      -- book records who was named, not two columns that must be reconciled.
      host            text NOT NULL,
      purpose         text NOT NULL,

      -- The pass itself, which is a row of the register the school already runs.
      rfid_card_id    uuid NOT NULL REFERENCES rfid_cards (id) ON DELETE RESTRICT,
      valid_from      timestamptz NOT NULL,
      valid_until     timestamptz NOT NULL,

      issued_by         uuid REFERENCES users (id) ON DELETE SET NULL,
      issued_by_role    text,

      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),

      CONSTRAINT visitors_full_name_present CHECK (length(btrim(full_name)) > 0),
      CONSTRAINT visitors_host_present CHECK (length(btrim(host)) > 0),
      CONSTRAINT visitors_purpose_present CHECK (length(btrim(purpose)) > 0),

      -- A pass is a window, and a window that has already closed at the moment it opens is a typo
      -- rather than a short visit.
      CONSTRAINT visitors_window_ordered CHECK (valid_until > valid_from),

      CONSTRAINT visitors_issued_by_role_admin CHECK (
        issued_by_role IS NOT DISTINCT FROM 'admin'
      )
    );

    -- Full FK-support index on the reference; the actor columns follow the convention every committed
    -- *_by column keeps and get none. Non-unique by decision: the same plastic is re-issued to a later
    -- visitor, and which row is current is the covering-window query, not a constraint.
    CREATE INDEX visitors_card_idx ON visitors (rfid_card_id);

    COMMENT ON TABLE visitors IS 'The visitor book: who came in, to see whom, why, on which pass, and until when. Visitors are not accounts and hold no row in students or student_accounts.';
    COMMENT ON COLUMN visitors.rfid_card_id IS 'The pass, as a registered card carrying the visitor_pass stock status. Not unique: plastic outlives the visit it was first cut for.';
    COMMENT ON COLUMN visitors.valid_until IS 'The end of the pass. A tap outside [valid_from, valid_until] is refused as pass_expired; the row survives so the book can say who was here when.';
  `);

  await knex.raw(`
    CREATE TABLE campus_events (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

      -- Server-generated, from the transaction clock: the reader's own idea of the time is never
      -- trusted, which is why the scan request carries no timestamp either.
      occurred_at     timestamptz NOT NULL,

      device_id       uuid NOT NULL REFERENCES campus_devices (id) ON DELETE RESTRICT,
      direction       text NOT NULL,

      outcome         text NOT NULL,
      refusal         text,

      -- What the reader saw, copied rather than joined so that an unregistered UID is still on the
      -- screen the office has to read.
      uid_normalized  text NOT NULL,
      card_id         uuid REFERENCES rfid_cards (id) ON DELETE RESTRICT,

      holder_kind     text,
      -- SET NULL: the passage happened whether or not the person is still on the roster.
      student_id      uuid REFERENCES students (id) ON DELETE SET NULL,
      visitor_id      uuid REFERENCES visitors (id) ON DELETE SET NULL,

      CONSTRAINT campus_events_direction_valid CHECK (direction IN ('in', 'out')),
      CONSTRAINT campus_events_outcome_valid CHECK (outcome IN ('accepted', 'rejected')),
      CONSTRAINT campus_events_refusal_domain CHECK (
        refusal IS NULL
        OR refusal IN ('unknown_card', 'card_inactive', 'card_lost', 'no_holder', 'pass_expired', 'duplicate')
      ),
      CONSTRAINT campus_events_uid_present CHECK (length(uid_normalized) BETWEEN 4 AND 40),

      -- An accepted tap opened the door, so there is nothing to explain; a refused one has to say what
      -- the office should go and look at.
      CONSTRAINT campus_events_refusal_pairing CHECK (
        (outcome = 'accepted' AND refusal IS NULL)
        OR (outcome = 'rejected' AND refusal IS NOT NULL)
      ),

      -- A held card is the same passage counted twice. Answered at the door, never written here.
      CONSTRAINT campus_events_duplicate_not_recorded CHECK (
        refusal IS DISTINCT FROM 'duplicate'
      ),

      -- The tagged holder: the column that is filled decides the tag, and the tag decides which
      -- column may be filled. Both directions are written as implications from a column being
      -- present, so the referential SET NULL above cannot violate them after the fact.
      CONSTRAINT campus_events_one_holder CHECK (student_id IS NULL OR visitor_id IS NULL),
      CONSTRAINT campus_events_student_tagged CHECK (
        student_id IS NULL OR holder_kind = 'student'
      ),
      CONSTRAINT campus_events_visitor_tagged CHECK (
        visitor_id IS NULL OR holder_kind = 'visitor'
      ),
      CONSTRAINT campus_events_holder_kind_valid CHECK (
        holder_kind IS NULL OR holder_kind IN ('student', 'visitor')
      ),
      CONSTRAINT campus_events_accepted_has_holder CHECK (
        outcome = 'rejected' OR holder_kind IS NOT NULL
      ),

      -- Only an unregistered card arrives without a row to name, and every named row carries the UID
      -- that found it.
      CONSTRAINT campus_events_card_resolution CHECK (
        (refusal = 'unknown_card' AND card_id IS NULL)
        OR (refusal IS DISTINCT FROM 'unknown_card' AND card_id IS NOT NULL)
      )
    );

    CREATE INDEX campus_events_device_idx  ON campus_events (device_id);
    CREATE INDEX campus_events_card_idx    ON campus_events (card_id);
    CREATE INDEX campus_events_student_idx ON campus_events (student_id);
    CREATE INDEX campus_events_visitor_idx ON campus_events (visitor_id);

    -- The monitoring screen reads newest-first, and the debounce check asks for the same card at the
    -- same door inside a window - one index serves both because both walk the log backwards.
    CREATE INDEX campus_events_recent_idx  ON campus_events (occurred_at DESC);
    CREATE INDEX campus_events_dedupe_idx  ON campus_events (device_id, uid_normalized, occurred_at DESC);

    CREATE TRIGGER campus_events_is_append_only
      BEFORE UPDATE OR DELETE ON campus_events
      FOR EACH ROW EXECUTE FUNCTION reject_append_only_write();

    CREATE OR REPLACE FUNCTION reject_campus_event_truncate() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF EXISTS (SELECT 1 FROM campus_events) THEN
        RAISE EXCEPTION
          'campus_events holds the record of who passed which door and cannot be truncated. Nothing here is edited or removed; a gate is corrected by the next passage, not by erasing the last one.'
          USING ERRCODE = 'check_violation';
      END IF;

      -- Empty means there is no evidence to destroy, which is the case the test harness relies on: it
      -- truncates the whole schema with CASCADE, and this table sits under campus_devices.
      RETURN NULL;
    END;
    $fn$;

    CREATE TRIGGER campus_events_reject_truncate
      BEFORE TRUNCATE ON campus_events
      FOR EACH STATEMENT EXECUTE FUNCTION reject_campus_event_truncate();

    COMMENT ON TABLE campus_events IS 'Append-only campus passage log: one row per tap the gate acted on, accepted or refused, with the direction, the device that reported it and the server''s clock. Never edited, never deleted.';
    COMMENT ON COLUMN campus_events.occurred_at IS 'transaction_timestamp() of the write, not a time the reader supplied. The server has no way to learn what the ESP32 believes the hour is, and a clock a gate cannot set is a clock that cannot be trusted.';
    COMMENT ON COLUMN campus_events.direction IS 'The door''s configured direction, copied at the moment of the tap so a later rewiring does not rewrite history.';
    COMMENT ON COLUMN campus_events.refusal IS 'unknown_card | card_inactive | card_lost | no_holder | pass_expired. duplicate is never stored - see campus_events_duplicate_not_recorded.';
    COMMENT ON COLUMN campus_events.uid_normalized IS 'The canonical UID as the reader reported it. Kept beside card_id so an unregistered card is still describable.';
    COMMENT ON COLUMN campus_events.student_id IS 'The holder of the credential, when the tap was accepted. SET NULL on a roster deletion: the passage is the fact, and it outlives the row.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    DECLARE
      events bigint;
      visitors bigint;
    BEGIN
      SELECT count(*) INTO events FROM campus_events;
      SELECT count(*) INTO visitors FROM visitors;

      IF events > 0 OR visitors > 0 THEN
        RAISE EXCEPTION
          'campus monitoring holds % passage(s) and % visitor record(s); a register that has been used is not rolled back.',
          events, visitors
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;

    DROP TRIGGER IF EXISTS campus_events_reject_truncate ON campus_events;
    DROP FUNCTION IF EXISTS reject_campus_event_truncate();
    DROP TABLE IF EXISTS campus_events;
    DROP TABLE IF EXISTS visitors;
    DROP TRIGGER IF EXISTS campus_devices_set_updated_at ON campus_devices;
    DROP TABLE IF EXISTS campus_devices;
  `);
}
