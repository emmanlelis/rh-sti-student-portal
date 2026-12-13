import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API_TARGET = process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:4000';

/** The two hosted surfaces, by the mode that selects each one. */
const SURFACE_BY_MODE: Record<string, string> = {
  student: './src/surface/root-student.tsx',
  admin: './src/surface/root-admin.tsx',
};

/** The modes that mean "the whole application", which is everything run from a laptop. */
const OFFICE_MODES = new Set(['development', 'production']);

/**
 * Which application the bundle contains.
 *
 * `npm run build` and `npm run dev` keep the office's tree, so the laptop needs to know nothing about
 * this file. `npm run build:student` - which is `vite build --mode student` - swaps in the student
 * portal, and `npm run build:admin` swaps in the office on its own, without the sign-up form or a
 * learner's screens. Because the swap happens where the root component is imported, the pages a surface
 * leaves out are not merely hidden: they are never read by the bundler, so they cannot appear in the
 * output at all, not even as a lazy chunk somebody could fetch.
 *
 * A mode rather than an environment variable because each value has exactly one legal answer and a
 * misspelt `VITE_APP_SURFACE=studnet` would quietly ship the admin app to a public URL. A mode is
 * spelled once, in the script that uses it, and a misspelling of the ones below is refused here rather
 * than defaulted: an unrecognised mode has to be one of the two names the office runs under, so
 * `--mode studnet` fails the build instead of falling through to the full application.
 */
function rootModule(mode: string): string {
  const surface = SURFACE_BY_MODE[mode];
  if (surface) return surface;
  if (OFFICE_MODES.has(mode)) return './src/surface/root-full.ts';

  throw new Error(
    `Unknown build mode "${mode}": expected "student", "admin", or one of ${[...OFFICE_MODES].join(', ')}.`,
  );
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@app-surface': fileURLToPath(new URL(rootModule(mode), import.meta.url)),
    },
  },
  server: {
    port: 5173,
    // Requests to /api are same-origin through this proxy, so the browser sends no
    // CORS preflight during development. Production serving is a Phase 7 decision.
    proxy: {
      '/api': {
        target: API_TARGET,
        changeOrigin: true,
      },
    },
  },
  build: {
    sourcemap: false,
  },
}));
