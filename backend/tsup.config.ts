import { defineConfig } from 'tsup';

/**
 * The backend is bundled to a single ESM entry so the workspace-local TypeScript
 * source of @rh-sti/shared is resolved at build time instead of at runtime.
 *
 * Knex resolves its `pg` dialect by module name at call time, so the database
 * driver has to stay external to the bundle.
 */
export default defineConfig({
  entry: ['src/server.ts'],
  outDir: 'dist',
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  sourcemap: true,
  clean: true,
  dts: false,
  external: ['knex', 'pg', 'pg-query-stream', 'mysql2', 'better-sqlite3', 'tedious'],
  noExternal: ['@rh-sti/shared'],
});
