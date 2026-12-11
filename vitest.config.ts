import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // 31 files on 12 cores, and the files that log in hash a real argon2id password each time.
    // Run on their own those tests finish in about a second; run as the whole suite seven of them
    // went past the 5s default, and the seven were not the same seven in the next pass. So the
    // ceiling was being reached by CPU contention rather than by anything the code does, and the
    // fix is the ceiling, not the assertions.
    testTimeout: 20_000,
    env: {
      // The credential throttle is behaviour the HTTP tests exercise deliberately with a
      // tiny limit; every other request must not trip it by accident.
      LOGIN_ATTEMPTS_PER_WINDOW: '100000',
      // The gate's per-reader ceiling gets the same treatment: a debounce test legitimately taps the
      // same card dozens of times, and the throttle is behaviour its own test exercises on a tiny limit.
      CAMPUS_SCAN_ATTEMPTS_PER_WINDOW: '100000',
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
      // The browser client's session plumbing - which token goes where, and what happens when
      // one dies - is plain request/response logic, so it runs here on the Node fetch globals
      // rather than needing a DOM. The screens themselves are not covered; there is no browser
      // runner in this project yet.
      'frontend/src/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
