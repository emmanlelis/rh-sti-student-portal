import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    env: {
      // The credential throttle is behaviour the HTTP tests exercise deliberately with a
      // tiny limit; every other request must not trip it by accident.
      LOGIN_ATTEMPTS_PER_WINDOW: '100000',
      // Blank, not absent: a developer who has followed database/SETUP.md has a working
      // DATABASE_URL in backend/.env, and the unit suite still has to run - and prove the
      // no-database responses - on that machine. `npm run test:integration` is the suite that
      // needs a server.
      DATABASE_URL: '',
    },
    include: [
      'shared/test/**/*.test.ts',
      'shared/src/**/*.test.ts',
      'backend/test/**/*.test.ts',
      'backend/src/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', 'frontend/**'],
  },
});
