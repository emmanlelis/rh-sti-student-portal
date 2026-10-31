import { fileURLToPath } from 'node:url';

import type { Knex } from 'knex';

import { env } from '../config/env.js';

/**
 * One Knex configuration feeds both the runtime connection pool and the migration
 * scripts, so the app can never be pointed at a different schema than the one it
 * was migrated against.
 */

const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url));

export const POOL_MAX_DEFAULT = 10;

export function buildKnexConfig(poolMax = POOL_MAX_DEFAULT): Knex.Config {
  if (!env.DATABASE_URL) {
    throw new Error(
      'DATABASE_URL is not set. Copy backend/.env.example to backend/.env and point it at your PostgreSQL instance.',
    );
  }

  return {
    client: 'pg',
    connection: {
      connectionString: env.DATABASE_URL,
      // Statement timeout guards a hung query from occupying a pooled connection
      // indefinitely; 30s is generous for the report queries in Phase 7.
      statement_timeout: 30_000,
    },
    pool: { min: 0, max: poolMax, acquireTimeoutMillis: 10_000 },
    migrations: {
      directory: migrationsDir,
      extension: 'ts',
      tableName: 'knex_migrations',
      // Migrations are authored as raw SQL because Knex's schema builder cannot
      // express partial unique indexes, which enforce the RFID business rules.
      disableMigrationsListValidation: true,
    },
  };
}
