import type { Knex } from 'knex';

/**
 * HB-1: the one row per reader that says when the school last heard from it.
 *
 * A heartbeat is not a passage, and this table is the proof of the difference. `campus_events` is the
 * register: one row per person at a door, guarded against UPDATE, DELETE and TRUNCATE because what it
 * holds is evidence somebody will one day cite. A beat is the opposite object in every one of those
 * respects - one row per *door*, overwritten every thirty seconds whether or not anyone tapped, holding
 * nothing about anyone. Writing beats into the register would bury the log that the monitoring screen,
 * the printable gate sheet and an erasure ticket all read as a record of people, and it would make the
 * quiet-but-working gate indistinguishable from the dead one, since neither has a passage to point at.
 * So the answer lives beside the register rather than inside it.
 *
 * The decisions this migration encodes:
 *
 * - **A table of its own, not a `campus_devices.last_seen_at` column.** The device row is configuration:
 *   its name, its direction, its debounce window, its key digest, and an `updated_at` that the
 *   provisioning script moves when a door is rewired or a key is rotated. A beat is not a change to a
 *   door's configuration, and stamping that column two thousand eight hundred and eighty times a day per
 *   reader would leave it unable to answer the one question it is there for - when did the office last
 *   touch this device. Splitting the two means each keeps a clock that means something.
 * - **`device_id` is both the primary key and the foreign key.** One row per reader is not a rule that
 *   needs stating in a CHECK or guarding with a partial unique index; it is the shape of the relation.
 *   It also settles the upsert's target without a second index to keep in step with the first.
 * - **`ON DELETE CASCADE`, the one campus reference that is not RESTRICT.** `campus_events.device_id`
 *   refuses deletion because a passage names a door that has to stay describable. Nothing is lost by
 *   deleting this row along with its device: the beat is a statement *about* the door, and once the
 *   office forgets the reader there is no question left for the telemetry to answer. The same clause is
 *   what makes a de-provisioning script safe here rather than something to route around.
 * - **No `DEFAULT` on `last_seen_at`.** The write path supplies `transaction_timestamp()`, and the
 *   column is a record of when that write happened - which is a fact only the server is allowed to
 *   state. A default would let an INSERT create a beat the reader never sent, and the state this whole
 *   feature exists to detect - a gate nobody has heard from - is exactly the lie that row would tell.
 *   The absence of a heartbeat stays representable, and represented the honest way: by no row at all,
 *   which is what `classifyCampusDevice` in `@rh-sti/shared` reads as `never`.
 * - **No `updated_at`, and no trigger of any kind.** The mutable column *is* the timestamp the
 *   `set_updated_at()` convention would record, so the trigger would date the row to within microseconds
 *   of its own content; and an append-only guard would refuse the only write this table exists to take.
 *   Nothing here is evidence, so nothing here is protected.
 * - **No index.** The repository's rule is a supporting index on every foreign key, and this one already
 *   has the strongest index PostgreSQL builds for the column - the primary key. A second one on the same
 *   column would be paid for on every beat and read by nothing.
 *
 * `down()` drops the table and refuses nothing. The campus migration's rollback guards itself with a row
 * count because a used register cannot be un-written; a used heartbeat table can, because it never
 * recorded anything but the time. Whatever the monitor says after a rollback is what it said before the
 * feature: nothing, for every door.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE campus_device_heartbeats (
      -- The reader, and the only way in: the primary key is the foreign key, so a door has at most one
      -- beat row and the register's own deletion takes this row with it.
      device_id     uuid PRIMARY KEY REFERENCES campus_devices (id) ON DELETE CASCADE,

      -- Server-generated, from the transaction clock of the write that landed. No default, because a
      -- row born without a reader having spoken would be the one thing this table must not contain.
      last_seen_at  timestamptz NOT NULL
    );

    COMMENT ON TABLE campus_device_heartbeats IS 'Disposable telemetry: one row per campus reader, holding the server''s clock at the moment its last heartbeat arrived. Not attendance evidence - passages live in campus_events, and nothing here is protected against being overwritten or dropped.';
    COMMENT ON COLUMN campus_device_heartbeats.device_id IS 'The door this beat belongs to. CASCADE: de-provisioning a reader retires its telemetry with it, since the row answers a question nobody is asking once the device is gone.';
    COMMENT ON COLUMN campus_device_heartbeats.last_seen_at IS 'transaction_timestamp() of the most recent accepted heartbeat - the server''s record of when it heard, never a time the reader supplied. Absence of a row means no beat was ever received, which the monitor renders as never rather than this column being old.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS campus_device_heartbeats;
  `);
}
