import { logger } from '../../config/logger.js';
import { connectForScript, describeError } from './_setup.js';

/**
 * Applies pending migrations. Each migration runs inside its own transaction, so a
 * failure never leaves the schema half-changed.
 */

const knx = connectForScript();
if (!knx) process.exitCode = 1;
else {
  try {
    const [batchNumber, applied] = await knx.migrate.latest();

    if (applied.length === 0) {
      logger.info('Schema is already up to date.');
    } else {
      logger.info({ batch: batchNumber, applied }, `Applied ${applied.length} migration(s).`);
    }

    const [, pending] = await knx.migrate.list();
    if (pending.length > 0) {
      logger.warn({ pending }, 'Files exist locally that are not recorded on this database.');
    }
  } catch (error) {
    logger.error(describeError(error), 'Migration failed.');
    process.exitCode = 1;
  } finally {
    await knx.destroy();
  }
}
