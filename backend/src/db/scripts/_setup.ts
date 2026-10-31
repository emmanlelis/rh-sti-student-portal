import knexFactory from 'knex';
import type { Knex } from 'knex';

import { logger } from '../../config/logger.js';
import { buildKnexConfig } from '../knex-config.js';

/**
 * Shared setup for the three database scripts.
 *
 * A missing DATABASE_URL is the most common failure at this stage (the database is
 * installed manually per database/SETUP.md), so it gets an instruction rather than
 * a stack trace.
 */
export function connectForScript(): Knex | null {
  let config;
  try {
    config = buildKnexConfig(2);
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    return null;
  }
  return knexFactory(config);
}

export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error };
  const withCode = error as Error & { code?: string; syscall?: string; address?: string };
  return {
    name: error.name,
    message: error.message,
    ...(withCode.code ? { code: withCode.code } : {}),
    ...(withCode.syscall ? { syscall: withCode.syscall } : {}),
  };
}
