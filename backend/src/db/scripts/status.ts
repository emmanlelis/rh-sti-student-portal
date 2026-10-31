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

/**
 * Knex types this list loosely, and the two halves are not the same shape: completed
 * rows come back as bare file names while pending rows are `{ file, directory }` objects,
 * so a `name`-only read renders pending as "[object Object]" - which is useless exactly
 * when a developer needs to know what has not run yet.
 */
function migrationLabel(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    const record = entry as Record<string, unknown>;
    for (const key of ['name', 'file'] as const) {
      const value = record[key];
      if (typeof value === 'string') return value;
    }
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
