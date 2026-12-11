import type { Knex } from 'knex';

/**
 * The school keeps a few pieces of RFID plastic for visitors, and the register has to be able to say
 * which cards those are.
 *
 * `rfid_cards.stock_status` is the column that states what unissued plastic is doing in the office, so
 * the owner's ruling of 2026-11-23 put the passes there rather than in a second column: a visitor's
 * pass is a *status on the RFID status*, one more value in the vocabulary the dropdown, the badge and
 * the API filter already read. A `card_purpose` beside it would have been a second axis the whole
 * surface has to learn about, and would have answered a question nobody asked - the school is not
 * tracking what a card was made of, it is keeping some of them back for the front desk.
 *
 * **Widening a CHECK, in place.** `20261112000001_rfid_cards.ts` declared
 * `rfid_cards_stock_status_valid` over five words, and its own contract test reads that text as the
 * state G1 left behind - so the original file is not edited (it records what ran) and this one replaces
 * the constraint with the same name and six. PostgreSQL re-validates every existing row on the way in,
 * which cannot fail: the new set is a superset, and a row that satisfied five words satisfies six.
 *
 * **The pass is unissued stock, and only registration can put a card there.** `visitor_pass` joins the
 * two statuses that mean "nobody holds this, and it has a future": it retires and voids like `in_stock`,
 * and it is refused by every writer that asks for assignable plastic. Nothing moves a card *into* the
 * status afterwards and nothing moves it out, because the register's whole claim is that the plastic it
 * says is on the visitor shelf is still there. The service is the only writer, and the row is born with
 * the status or never has it.
 *
 * **What is deliberately NOT here:**
 *
 * - No change to the guard trigger's whitelist. It lists mutable *columns*, and this migration adds
 *   none; `stock_status` was already the first entry, which is exactly why the widening was cheap.
 * - No change to `rfid_cards_retired_pairing`. Its two arms read `stock_status = 'retired'` and
 *   `stock_status <> 'retired'`, so a pass with no retirement metadata falls in the second arm the
 *   same way a card in stock does.
 * - No data rewrite. The school's existing registered cards stay `in_stock`; the office marks the
 *   handful of passes as it registers them from now on.
 *
 * `down()` puts the five words back and PostgreSQL validates that on the way in, so a rollback after any
 * pass has been registered fails with `23514` rather than silently re-labelling visitor plastic as
 * student stock - which is the same shape every widening here rolls back, and the reason the failure is
 * the correct outcome.
 */

const WIDENED_CHECK = `CHECK (
        stock_status IN ('in_stock', 'visitor_pass', 'assigned', 'lost', 'retired', 'voided')
      )`;

/** What `20261112000001_rfid_cards.ts` wrote, restored verbatim on the way down. */
const ORIGINAL_CHECK = `CHECK (
        stock_status IN ('in_stock', 'assigned', 'lost', 'retired', 'voided')
      )`;

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE rfid_cards DROP CONSTRAINT rfid_cards_stock_status_valid;
    ALTER TABLE rfid_cards ADD CONSTRAINT rfid_cards_stock_status_valid ${WIDENED_CHECK};

    COMMENT ON COLUMN rfid_cards.stock_status IS 'in_stock | visitor_pass | assigned | lost | retired | voided. assigned means an assignment row holds it; lost, retired and voided are terminal and nothing returns a card to stock. visitor_pass is unissued plastic the office keeps for visitors: it retires and voids like in_stock and, unlike in_stock, is never assignable to a student.';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE rfid_cards DROP CONSTRAINT rfid_cards_stock_status_valid;
    ALTER TABLE rfid_cards ADD CONSTRAINT rfid_cards_stock_status_valid ${ORIGINAL_CHECK};

    COMMENT ON COLUMN rfid_cards.stock_status IS 'in_stock | assigned | lost | retired | voided. assigned means an assignment row holds it; lost, retired and voided are terminal and nothing returns a card to stock.';
  `);
}
