import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { connectForScript, describeError } from './_setup.js';

/**
 * Shows migration state without changing it. Handy for confirming that the
 * PostgreSQL install and DATABASE_URL agree before starting Phase 1.
 */

const knx = connectForScript();
if (!knx) process.exitCode = 1;
else {
  try {
    const [completed, pending] = await knx.migrate.list();
    logger.info(
      {
        database: redactedTarget(),
        completedCount: completed.length,
        completed: completed.map(migrationLabel),
        pending: pending.map(migrationLabel),
      },
      'Migration status.',
    );
  } catch (error) {
    logger.error(describeError(error), 'Could not read migration status.');
    process.exitCode = 1;
  } finally {
    await knx.destroy();
  }
}

/** Knex types this list loosely, so the label is read defensively. */
function migrationLabel(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && 'name' in entry) {
    const name = (entry as { name: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return String(entry);
}

/** Credentials must never reach the console, even in a local tool. */
function redactedTarget(): string {
  if (!env.DATABASE_URL) return 'not configured';
  try {
    const url = new URL(env.DATABASE_URL);
    return `${url.hostname}:${url.port || '5432'}${url.pathname}`;
  } catch {
    return 'unreadable connection string';
  }
}
