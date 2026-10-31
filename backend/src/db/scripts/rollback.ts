import { logger } from '../../config/logger.js';
import { connectForScript, describeError } from './_setup.js';

/**
 * Reverts the most recently completed batch.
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
