import { testKnex } from '../../test-integration/support/db.js';

/**
 * A way to stand on the other side of `pg_trigger_depth() > 1` without waiting for a departure.
 *
 * The nested branch of `reject_rfid_inventory_write` has exactly one producer in this schema:
 * PostgreSQL's own `ON DELETE SET NULL` referential action, which issues one nested UPDATE per
 * foreign key and therefore always arrives changing one column. That makes the branch's *permission*
 * easy to test - delete a user and watch one attribution go NULL - and its *refusal* impossible to
 * reach by any legal statement, because nothing in the schema ever blanks two actor columns of one
 * row in one nested pass.
 *
 * So this module builds the missing producer. A scratch table, a scratch row-level trigger, and an
 * UPDATE written from inside that trigger, which is the only way to make the guard see depth 2 with
 * two columns changed in one pass. If PostgreSQL ever did batch two referential actions into one
 * statement, this is the shape it would look like, and the guard's answer to it is the answer the
 * ruling asked to be measured rather than asserted in a comment.
 *
 * Both objects are created and dropped inside the call, so nothing outlives the test that needed
 * them, and the RFID database stays the two-table register the migrations describe. This is the only
 * place in the repository where a test issues DDL, and it is deliberately the only place a test can
 * reach a guard branch that production traffic cannot.
 */

export type NestedProbeKind = 'one_column' | 'two_columns';

export async function runNestedProbe(kind: NestedProbeKind, cardId: string): Promise<void> {
  try {
    await testKnex.raw(
      'CREATE TABLE IF NOT EXISTS rfid_nested_probe (kind text NOT NULL, card_id uuid NOT NULL)',
    );

    await testKnex.raw(`
      CREATE OR REPLACE FUNCTION rfid_nested_probe_rewrite() RETURNS trigger
      LANGUAGE plpgsql AS $probe$
      BEGIN
        IF NEW.kind = 'two_columns' THEN
          UPDATE rfid_cards SET registered_by = NULL, retired_by = NULL WHERE id = NEW.card_id;
        ELSE
          UPDATE rfid_cards SET registered_by = NULL WHERE id = NEW.card_id;
        END IF;

        RETURN NEW;
      END;
      $probe$;
    `);

    await testKnex.raw('DROP TRIGGER IF EXISTS rfid_nested_probe_on_insert ON rfid_nested_probe');

    await testKnex.raw(`
      CREATE TRIGGER rfid_nested_probe_on_insert
        AFTER INSERT ON rfid_nested_probe
        FOR EACH ROW EXECUTE FUNCTION rfid_nested_probe_rewrite()
    `);

    await testKnex.raw('INSERT INTO rfid_nested_probe (kind, card_id) VALUES (?, ?)', [
      kind,
      cardId,
    ]);
  } finally {
    await testKnex.raw('DROP TRIGGER IF EXISTS rfid_nested_probe_on_insert ON rfid_nested_probe');
    await testKnex.raw('DROP TABLE IF EXISTS rfid_nested_probe');
    await testKnex.raw('DROP FUNCTION IF EXISTS rfid_nested_probe_rewrite()');
  }
}
