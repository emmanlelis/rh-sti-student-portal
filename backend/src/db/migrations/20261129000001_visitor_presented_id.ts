import type { Knex } from 'knex';

/**
 * VW-1: the visitor book learns what document was left at the counter.
 *
 * `20261127000001_visitor_pass_states.ts` gave a pass an ending. This migration gives the visit the
 * other half of the exchange the front desk actually runs: a visitor hands over an identity document
 * and receives the plastic, and the plastic comes back and the document goes with them. Before this
 * the book recorded the plastic and not the custody, so the only evidence that the school was holding
 * somebody's passport was a paper card in a tray - and a school that holds an ID it cannot account for
 * is holding an identity nobody can trace to a hand.
 *
 * **Two columns, and why not one sentence.** `presented_id_type` is the kind of document and
 * `presented_id_number` is what is printed on it. A single "ID: passport A1234567" would read fine on
 * paper and be useless the first time the office needs the list of every visitor who left a driver's
 * licence. The type comes from `VISITOR_ID_TYPES` in `@rh-sti/shared` and is CHECKed against that list,
 * because a free-text document field collects "id", "ID card" and "government id" within a week and
 * then cannot be filtered at all. `other` is on the list so that an unlisted document is a *word* in a
 * drawer rather than a visitor turned away.
 *
 * **Nullable here, required at the desk.** `20261127000001` added `status` with a default because the
 * database could honestly say every existing pass was still open; nothing can say that every existing
 * visit left an ID on the counter, and inventing one for a row nobody asked about is worse than an
 * empty box. So the pair arrives nullable, and the CHECK below is the weaker and truer rule: the two
 * columns are populated *together or not at all*. A visit with a type and no number claims a document
 * the office cannot produce, and a number with no type claims a document the office cannot name - both
 * are worse than the blank. "Every new visitor registration carries both" is enforced where a new
 * registration happens, in `issueVisitorPassSchema`, which is the only door a new row comes through;
 * the database's job is to make a half-entry impossible for anybody who arrives at the table directly.
 *
 * **The hand-back is a third event, not a flag.** `id_returned_at` / `id_returned_by` /
 * `id_returned_by_role` are the same shape as `closed_*` and mean something different: `closed_at` is
 * when the *pass* stopped and `id_returned_at` is when the *document* went back. They separate because
 * a revoked pass is closed by decision and its ID is still in the drawer - the visitor was thrown out,
 * not served - and the office has to be able to say both "this visit was cancelled by Ana on Tuesday"
 * and "the passport was returned to the person on Wednesday", by whoever did it. One `returned` column
 * could not carry two dates, and a `returned boolean` would make the recovery of a revoked visitor's
 * ID an unattributed check-box on a row the book is otherwise forbidden to edit.
 *
 * **A name that can vanish, and the CHECK written around it.** `id_returned_by` is
 * `REFERENCES users (id) ON DELETE SET NULL`, which is what `visitors.issued_by` and `visitors.closed_by`
 * already do and is the only rule consistent with them: the office must still be able to delete a former
 * receptionist's account without their closed visits blocking it. That makes the triple not quite
 * all-or-none - a deletion will, some day, leave a row with `id_returned_at` and its role and a NULL name
 * - and the CHECK is written so that the referential action is the *only* asymmetry. The event and the
 * capacity must agree, and a name must not stand without an event beside it, so a release cannot be
 * attributed to a person at no moment; the reverse direction is left open because PostgreSQL itself walks
 * it. Blank the whole triple on deletion and the book forgets a document went back; `RESTRICT` and one
 * former employee's account becomes undeletable; both are worse than a nameless release with its date.
 *
 * **The book stays written once.** `reject_visitor_pass_write` is replaced below, not removed, and
 * keeps every rule `20261127000001` laid. Two things change, both of them forced by the columns this
 * migration adds:
 *
 * - the closing whitelist gains the three `id_returned_*` columns, so a Return writes the pass and the
 *   document back in the *same* statement - the owner's ruling of 2026-11-29 that one action hands both
 *   back, and a pass marked returned with its passport still in the drawer is exactly the record a
 *   school cannot defend; and
 * - the "a closed pass is not edited" refusal gains its single exception: the recovery of an ID still
 *   held against a visit that was *revoked*. That branch admits the `id_returned_*` columns and nothing
 *   else, only for a revoked row whose stamp is not yet written, and only complete - so the visitor
 *   thrown out whose passport is still in the drawer can be recorded as collecting it, by a named
 *   person, once. A `returned` visit gets no such exception: the desk that gave the plastic back held
 *   the document in the same hand, and a visit closed before this book kept custody stays as it was
 *   written rather than be brought up to date from memory.
 *
 * **What the guard refuses rather than permits.** A `revoked` close may not carry `id_returned_at`. A
 * revoke ends the visit and leaves the document in the drawer; recording the hand-back inside the same
 * statement would let the desk cancel a visit and release a stranger's passport in one click with no
 * separate record of the release. `presented_id_*` appear in no whitelist at all: what was in the
 * visitor's hand at the counter is not edited afterwards, and a mistyped document number is a new
 * booking over the old one, which the book already refuses to rewrite.
 *
 * **The returned-without-a-stamp case is legal on purpose.** A CHECK of the shape "a returned pass
 * names when its ID went back" would be violated by every pass closed before this migration, and the
 * write path that closes them is live. So the database forbids the *partial* stamp and the *early* one
 * and lets the write path - which can see whether it is closing a legacy row or a new visit - require
 * the whole one. `down()` refuses to roll back over any row that has ID information at all, which is
 * the same argument the previous migration makes about its kept book.
 */

/** The guard as `20261127000001` wrote it, restored verbatim on the way down. */
const ORIGINAL_GUARD_FUNCTION = `CREATE OR REPLACE FUNCTION reject_visitor_pass_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
      -- What did this statement actually change, read off the rowtype rather than a list written by
      -- hand? updated_at is excluded because the stamping trigger is not what the desk asked for.
      SELECT coalesce(array_agg(k), '{}'::text[])
        INTO changed
        FROM jsonb_object_keys(to_jsonb(OLD)) AS k
       WHERE k <> 'updated_at'
         AND (to_jsonb(OLD) -> k) IS DISTINCT FROM (to_jsonb(NEW) -> k);

      IF pg_trigger_depth() > 1 THEN
        -- A referential action: one attribution column, going from named to anonymous. Anything else
        -- at this depth is an authored write arriving through a trigger, and is refused.
        IF cardinality(changed) = 1
           AND ((changed[1] = 'issued_by'
                   AND OLD.issued_by IS NOT NULL AND NEW.issued_by IS NULL)
                 OR (changed[1] = 'closed_by'
                   AND OLD.closed_by IS NOT NULL AND NEW.closed_by IS NULL)) THEN
          RETURN NEW;
        END IF;

        RAISE EXCEPTION
          'visitors may only be edited by the desk; a referential action may blank exactly one of issued_by or closed_by (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- The name, the host, the purpose, the pass and the window are the visit. They are written when
      -- it is booked and read back ever after, which is the whole reason the book exists.
      IF NOT changed <@ ARRAY['status', 'closed_at', 'closed_by', 'closed_by_role'] THEN
        RAISE EXCEPTION
          'a visitor record is not rewritten once issued (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- An ending is an ending. Reopening a pass would make every gate refusal written after the close
      -- a lie about a card that was in fact still valid.
      IF OLD.status <> 'active' THEN
        RAISE EXCEPTION
          'a % pass is not edited: the book keeps the visit as it ended',
          OLD.status
          USING ERRCODE = 'check_violation';
      END IF;

      -- The state moves, or nothing does. A write that touched the closing columns without closing the
      -- pass would leave an open pass stamped with the time it was closed.
      IF 'status' <> ALL(changed) THEN
        RAISE EXCEPTION
          'an open pass is closed in the statement that changes its state (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- Every ending is attributed and timed as it is written, in one statement, so that no row can be
      -- left closed by somebody the book cannot name. closed_by is nullable because deleting the
      -- account that wrote it is allowed; being absent at the moment of writing is not.
      IF NEW.closed_at IS NULL OR NEW.closed_by IS NULL OR NEW.closed_by_role IS NULL THEN
        RAISE EXCEPTION
          'closing a pass names when, who and in what capacity; one of them is missing'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END;
    $fn$;`;

/**
 * The same machine with the document in it.
 *
 * Read top to bottom: what did the statement change; may a referential action have done it; is the
 * change one a desk is ever allowed to make; and then the two shapes an authored write may take -
 * closing an open pass, or recovering a document held against a closed one.
 */
const UPDATED_GUARD_FUNCTION = `CREATE OR REPLACE FUNCTION reject_visitor_pass_write() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      changed text[];
    BEGIN
      -- What did this statement actually change, read off the rowtype rather than a list written by
      -- hand? updated_at is excluded because the stamping trigger is not what the desk asked for.
      SELECT coalesce(array_agg(k), '{}'::text[])
        INTO changed
        FROM jsonb_object_keys(to_jsonb(OLD)) AS k
       WHERE k <> 'updated_at'
         AND (to_jsonb(OLD) -> k) IS DISTINCT FROM (to_jsonb(NEW) -> k);

      IF pg_trigger_depth() > 1 THEN
        -- A referential action: one attribution column, going from named to anonymous. Anything else
        -- at this depth is an authored write arriving through a trigger, and is refused. The third
        -- column is this migration's: deleting an account may anonymise a hand-back as it anonymises
        -- an issue or a close, and the document still went back.
        IF cardinality(changed) = 1
           AND ((changed[1] = 'issued_by'
                   AND OLD.issued_by IS NOT NULL AND NEW.issued_by IS NULL)
                 OR (changed[1] = 'closed_by'
                   AND OLD.closed_by IS NOT NULL AND NEW.closed_by IS NULL)
                 OR (changed[1] = 'id_returned_by'
                   AND OLD.id_returned_by IS NOT NULL AND NEW.id_returned_by IS NULL)) THEN
          RETURN NEW;
        END IF;

        RAISE EXCEPTION
          'visitors may only be edited by the desk; a referential action may blank exactly one of issued_by, closed_by or id_returned_by (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- The name, the host, the purpose, the pass, the window and the document in the visitor's hand
      -- are the visit. They are written when it is booked and read back ever after.
      IF NOT changed <@ ARRAY['status', 'closed_at', 'closed_by', 'closed_by_role',
                              'id_returned_at', 'id_returned_by', 'id_returned_by_role'] THEN
        RAISE EXCEPTION
          'a visitor record is not rewritten once issued (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- A pass that has ended keeps the visit as it ended, with one exception the office needs: an ID
      -- still in the drawer against a visit that was *revoked* can be recorded as handed back, by a
      -- named person, exactly once. Nothing else about a closed row moves - not its state, not its
      -- window, not the document it was booked with - and a row that already carries a hand-back cannot
      -- be given a second one, because two dates for one release is a book that cannot say which is
      -- true. The status test is revoked and not merely "not active": a desk that gave the plastic back
      -- held the document in the same hand, so a returned row with no stamp was written by a book that
      -- did not keep documents and is left as it was written rather than repaired from memory.
      IF OLD.status <> 'active' THEN
        IF OLD.status = 'revoked'
           AND OLD.id_returned_at IS NULL
           AND changed <@ ARRAY['id_returned_at', 'id_returned_by', 'id_returned_by_role']
           AND NEW.id_returned_at IS NOT NULL
           AND NEW.id_returned_by IS NOT NULL
           AND NEW.id_returned_by_role IS NOT NULL THEN
          RETURN NEW;
        END IF;

        RAISE EXCEPTION
          'a % pass is not edited: the book keeps the visit as it ended, and only the recovery of an ID still held against a revoked visit may be added to it',
          OLD.status
          USING ERRCODE = 'check_violation';
      END IF;

      -- A different case from the exception above, and the one an open row meets: this pass is still
      -- opening doors, the visitor has the plastic and the school has the ID. A stamp that the passport
      -- went back while the pass is still active would empty the custody drawer on paper while it stays
      -- full on the counter. The NEW.status clause below is what makes a legitimate Return legal: a
      -- write that ends the pass in the same statement is not this case and falls through to be
      -- attributed; a write that leaves the pass open is refused here.
      IF ('id_returned_at' = ANY(changed)
          OR 'id_returned_by' = ANY(changed)
          OR 'id_returned_by_role' = ANY(changed))
         AND NEW.status = 'active' THEN
        RAISE EXCEPTION
          'an open pass keeps the presented ID; it is handed back in the statement that ends the visit'
          USING ERRCODE = 'check_violation';
      END IF;

      -- The state moves, or nothing does. A write that touched the closing columns without closing the
      -- pass would leave an open pass stamped with the time it was closed.
      IF 'status' <> ALL(changed) THEN
        RAISE EXCEPTION
          'an open pass is closed in the statement that changes its state (changed: %)',
          array_to_string(changed, ', ')
          USING ERRCODE = 'check_violation';
      END IF;

      -- Every ending is attributed and timed as it is written, in one statement, so that no row can be
      -- left closed by somebody the book cannot name. closed_by is nullable because deleting the
      -- account that wrote it is allowed; being absent at the moment of writing is not.
      IF NEW.closed_at IS NULL OR NEW.closed_by IS NULL OR NEW.closed_by_role IS NULL THEN
        RAISE EXCEPTION
          'closing a pass names when, who and in what capacity; one of them is missing'
          USING ERRCODE = 'check_violation';
      END IF;

      -- The document is released by somebody too, and the desk is not asked for it twice: the same
      -- three-part attribution, in the same statement that ends the visit.
      IF NEW.id_returned_at IS NOT NULL
         AND (NEW.id_returned_by IS NULL OR NEW.id_returned_by_role IS NULL) THEN
        RAISE EXCEPTION
          'returning a presented ID names when, who and in what capacity; one of them is missing'
          USING ERRCODE = 'check_violation';
      END IF;

      -- A revoke is a refusal, and a refusal does not hand anything back. The visitor leaves with the
      -- pass taken and the ID still in the drawer; releasing it is a separate act, with its own name.
      IF NEW.status = 'revoked' AND NEW.id_returned_at IS NOT NULL THEN
        RAISE EXCEPTION
          'a revoked pass leaves the presented ID held; it is given back as its own act, not inside the revoke'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END;
    $fn$;`;

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE visitors
      ADD COLUMN presented_id_type   text,
      ADD COLUMN presented_id_number text,
      ADD COLUMN id_returned_at      timestamptz,
      ADD COLUMN id_returned_by      uuid REFERENCES users (id) ON DELETE SET NULL,
      ADD COLUMN id_returned_by_role text;

    -- The kind of document, from the eight words the desk chooses from. Nothing else in this schema
    -- can be listed on a screen without one, and a custody list built on free text is a list of spellings.
    ALTER TABLE visitors ADD CONSTRAINT visitors_presented_id_type_domain CHECK (
      presented_id_type IS NULL
      OR presented_id_type IN ('passport', 'drivers_license', 'sss_id', 'umid', 'postal_id', 'voters_id', 'school_id', 'other')
    );

    -- Together or not at all. Read from the two columns alone, with no reference to status, so it
    -- holds over the legacy rows a nullable pair has to leave in place.
    ALTER TABLE visitors ADD CONSTRAINT visitors_presented_id_pairing CHECK (
      (presented_id_type IS NULL) = (presented_id_number IS NULL)
    );

    -- The hand-back arrives whole, in the direction a person can write it. The event and its capacity
    -- stand or fall together, and a name may not stand without the event it names: an ID cannot have
    -- been handed back by somebody at no moment. The reverse is not required and cannot be, because
    -- id_returned_by is ON DELETE SET NULL, so PostgreSQL will one day blank that column on a row the
    -- desk stamped with a person in it, and a CHECK reading the name against the event would be
    -- violated by a referential action rather than by a bad write. Hence the one-way arm: the event may
    -- be anonymous, the name may not be event-less. visitors_state_pairing and
    -- visitors_closed_by_role_admin make the same move for the same reason.
    ALTER TABLE visitors ADD CONSTRAINT visitors_id_return_pairing CHECK (
      (id_returned_at IS NULL) = (id_returned_by_role IS NULL)
      AND (id_returned_by IS NULL OR id_returned_at IS NOT NULL)
    );

    ALTER TABLE visitors ADD CONSTRAINT visitors_id_returned_by_role_admin CHECK (
      id_returned_by_role IS NULL
      OR id_returned_by_role IS NOT DISTINCT FROM 'admin'
    );

    COMMENT ON COLUMN visitors.presented_id_type IS 'passport | drivers_license | sss_id | umid | postal_id | voters_id | school_id | other. The document left at the counter for the length of the visit. NULL on a visit booked before the book kept custody.';
    COMMENT ON COLUMN visitors.presented_id_number IS 'What is printed on the document, copied rather than composed, and never shown in full on a screen - see maskVisitorIdNumber. Paired with presented_id_type by visitors_presented_id_pairing; the request schema is what makes both required of a new visitor.';
    COMMENT ON COLUMN visitors.id_returned_at IS 'The moment the document went back to its holder, from the server''s clock. With the close for a visit that ended by Return, and its own statement for one that was revoked and collected later. NULL while the school still holds it.';
    COMMENT ON COLUMN visitors.id_returned_by IS 'The admin who handed the document back. SET NULL on an account deletion: the release happened, and it does not depend on the account that recorded it still existing. Nullable on that one path only - visitors_id_return_pairing refuses a name with no event beside it, and the guard requires all three at the moment of writing.';
    COMMENT ON COLUMN visitors.id_returned_by_role IS 'The capacity the release was written in, snapshotted as closed_by_role is. Only ''admin''.';
  `);

  // One machine, replaced rather than added to: two guards on one table would each see a write the
  // other refused, and the second RAISE would never be the sentence the desk read.
  await knex.raw(UPDATED_GUARD_FUNCTION);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DO $do$
    DECLARE
      recorded bigint;
      released bigint;
    BEGIN
      SELECT count(*) INTO recorded FROM visitors WHERE presented_id_type IS NOT NULL;
      SELECT count(*) INTO released FROM visitors WHERE id_returned_at IS NOT NULL;

      IF recorded > 0 OR released > 0 THEN
        RAISE EXCEPTION
          'the visitor book holds ID information for % visit(s) and records the release of % document(s); a custody book that has been kept is not rolled back.',
          recorded, released
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END
    $do$;
  `);

  await knex.raw(`
    ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_id_returned_by_role_admin;
    ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_id_return_pairing;
    ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_presented_id_pairing;
    ALTER TABLE visitors DROP CONSTRAINT IF EXISTS visitors_presented_id_type_domain;

    ALTER TABLE visitors
      DROP COLUMN id_returned_by_role,
      DROP COLUMN id_returned_by,
      DROP COLUMN id_returned_at,
      DROP COLUMN presented_id_number,
      DROP COLUMN presented_id_type;
  `);

  // The previous migration's function, word for word, so that a rollback leaves a guard that refuses
  // the same writes it refused before this book learned about documents - and the columns it named in
  // its whitelist are the ones that still exist.
  await knex.raw(ORIGINAL_GUARD_FUNCTION);
}
