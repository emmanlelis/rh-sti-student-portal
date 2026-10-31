import type { Knex } from 'knex';

/**
 * Phase 0 baseline.
 *
 * Status vocabularies are TEXT columns with CHECK constraints rather than
 * PostgreSQL ENUM types: adding a workflow state is then an ordinary migration
 * instead of an ALTER TYPE, and the allowed values stay readable in the schema.
 * The canonical lists live in @rh-sti/shared and each table migration restates
 * them as a CHECK so the database keeps its own integrity guarantee.
 */

export async function up(knex: Knex): Promise<void> {
  // gen_random_uuid() is built in from PostgreSQL 13; pgcrypto keeps the baseline
  // install working on the 12/13 servers the department lab still runs.
  await knex.raw('CREATE EXTENSION IF NOT EXISTS pgcrypto');
}

export async function down(knex: Knex): Promise<void> {
  // Extensions are shared database objects and other schemas may depend on them,
  // so rollback deliberately leaves them in place.
  await knex.raw('SELECT 1');
}
