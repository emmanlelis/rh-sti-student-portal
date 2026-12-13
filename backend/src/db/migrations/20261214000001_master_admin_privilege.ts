import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE users
      ADD COLUMN is_master_admin boolean NOT NULL DEFAULT false,
      ADD CONSTRAINT users_master_admin_role CHECK (NOT is_master_admin OR role = 'admin');

    CREATE UNIQUE INDEX users_single_master_admin
      ON users (is_master_admin)
      WHERE is_master_admin;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS users_single_master_admin;
    ALTER TABLE users
      DROP CONSTRAINT IF EXISTS users_master_admin_role,
      DROP COLUMN IF EXISTS is_master_admin;
  `);
}
