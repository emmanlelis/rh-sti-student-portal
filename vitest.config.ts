import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // The credential throttle is behaviour the HTTP tests exercise deliberately with a
    // tiny limit; every other request must not trip it by accident.
    env: { LOGIN_ATTEMPTS_PER_WINDOW: '100000' },
    include: [
      'shared/test/**/*.test.ts',
      'shared/src/**/*.test.ts',
      'backend/test/**/*.test.ts',
      'backend/src/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', 'frontend/**'],
  },
});
