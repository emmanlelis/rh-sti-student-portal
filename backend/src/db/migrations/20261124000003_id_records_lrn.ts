import type { Knex } from 'knex';

/**
 * The number that was printed on the card, which no row used to hold.
 *
 * The Learner Reference Number is not something the student types. It comes off the school's roster,
 * and the person at the card desk has it in front of them and keys it into the LRN box for the run
 * they are printing. Until now that was the whole life of the number: it reached the plastic, and
 * nothing reached the database. So a student who opens their portal and looks at the card they were
 * handed sees an empty box where their own number is printed, and the office cannot answer "what LRN
 * did this card go out with?" from any record.
 *
 * **On the card row, not the application.** The application is the request; the card is the document,
 * and the LRN is on the document. It is typed at the desk rather than reviewed in the queue, which is
 * the same division of labour that put `principal_name` and the framing on `id_records` instead of
 * `id_applications`. It also survives the card's history: a replacement request is a new application
 * row in some flows and the same student in all of them, whereas the card being asked about is one
 * row with one number printed on it.
 *
 * **NULL, and empty is not a value.** The column arrives on cards that were released before anyone
 * recorded the LRN, and those cards keep showing a blank box until a desk enters the number - which
 * is the truth rather than a bug, since the printed card is the only record of what went out. The
 * CHECK admits NULL and twelve digits and refuses the empty string, so a client that sends `""` gets
 * a refusal instead of a row that is "framed with a blank" - the state where a reader has to invent a
 * rule for the difference between no number and an unrecorded one.
 *
 * **Twelve digits, and the digits only.** The format is the one the desk validates while typing
 * (`LRN_PATTERN`), restated here as the regex `id_records_lrn_shape` and checked against the shared
 * constant by `lrn-schema-contract.test.ts` exactly as the framing slack rule and the status
 * vocabularies are checked in their own contract tests. No spaces and no dashes: the DepEd number is
 * written with them on paper, and a card that stored `1079-4915-0106` would print one thing and be
 * searched by another.
 *
 * **A stamp, not a gate.** Nothing branches on this column. A card is printable, releasable and
 * losable without an LRN, because refusing to print over a number the office has not keyed would
 * stop a queue that has always run, and because the LRN is not verified by anyone - it is typed. So
 * there is no CHECK that ties it to a status, no default, and no index: the only read of this column
 * is "what does card X carry", answered from the card's own row by primary key.
 *
 * What is deliberately NOT here:
 *
 * - no copy onto a replacement card. A replacement is a new row and the desk types the number again
 *   for the run it is printing - which is often exactly right, since the request that replaced this
 *   card can arrive with a corrected LRN.
 * - no column on `students`. The roster a student signs up against does not hold the LRN, and inventing
 *   a place to store it on the person would put a desk's keystroke in front of the office's records.
 * - no change to `id_print_events`. The log records the run a card went out in; the number belongs to
 *   the card, and a reprint is judged from the row rather than from history.
 *
 * One effect of the trigger that already exists: `id_records_set_updated_at` is BEFORE UPDATE, so
 * saving an LRN moves `updated_at`. That is honest - the row changed, on purpose, by an act of the
 * office - and it is the same behaviour the framing columns beside it document.
 *
 * `down()` drops without a guard, like the framing migration beside it and unlike the release columns.
 * A lost LRN is a number a desk can type again in a minute; a lost hand-over is an event nobody can
 * re-enact.
 */

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE id_records ADD COLUMN lrn text;

    ALTER TABLE id_records
      ADD CONSTRAINT id_records_lrn_shape CHECK (
        -- Either nobody has recorded it, which is every card cut before this column existed, or the
        -- DepEd twelve-digit number exactly as it is printed: digits, no separators.
        lrn IS NULL
        OR lrn ~ '^[0-9]{12}$'
      );

    COMMENT ON CONSTRAINT id_records_lrn_shape ON id_records IS
      'The Learner Reference Number printed on this card: NULL when no desk has recorded one, otherwise exactly twelve digits with no spaces or dashes. The same rule the desk validates while typing, restated from LRN_PATTERN in the shared contract.';

    COMMENT ON COLUMN id_records.lrn IS
      'The Learner Reference Number the card was printed with, keyed at the card desk. NULL is not "the student has none" - it means no desk has recorded it for this card, which is the state of every card released before this column existed.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    -- The constraint goes first, and nothing else in the schema reads this column, so the rollback is
    -- the two statements in the order that does not fail on the order of operations.
    ALTER TABLE id_records DROP CONSTRAINT IF EXISTS id_records_lrn_shape;
    ALTER TABLE id_records DROP COLUMN IF EXISTS lrn;
  `);
}
