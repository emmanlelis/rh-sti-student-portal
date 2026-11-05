import { logger } from '../../config/logger.js';
import { connectForScript, describeError } from './_setup.js';

/**
 * Reverts every migration, not the newest batch.
 *
 * `rollback(undefined, true)` takes `all = true`, which the Migrator reads as "undo every
 * batch until the schema is empty" - so this command on the development database drops the
 * tables holding real application data. `db:status` first, and point DATABASE_URL at
 * `rh_sti_id_test` when the point of the exercise is to prove a `down()` works.
 *
 * Deliberately not aliased to a "reset" command: destructive schema work should be
 * an explicit, named action in an academic project that gets reviewed.
 */

const knx = connectForScript();
if (!knx) process.exitCode = 1;
else {
  try {
    const [batchNumber, reverted] = await knx.migrate.rollback(undefined, true);

    if (reverted.length === 0) {
      logger.info('Nothing to roll back.');
    } else {
      logger.warn({ batch: batchNumber, reverted }, `Rolled back ${reverted.length} migration(s).`);
    }
  } catch (error) {
    logger.error(describeError(error), 'Rollback failed.');
    process.exitCode = 1;
  } finally {
    await knx.destroy();
  }
}
