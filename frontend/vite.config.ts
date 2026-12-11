import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API_TARGET = process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:4000';

/**
 * Which application the bundle contains.
 *
 * `npm run build` and `npm run dev` keep the office's tree, so the laptop needs to know nothing about
 * this file. `npm run build:student` - which is `vite build --mode student` - swaps in the student
 * portal, and because the swap happens where the root component is imported, the administrator's
 * screens are not merely hidden: they are never read by the bundler, so they cannot appear in the
 * output at all, not even as a lazy chunk somebody could fetch.
 *
 * A mode rather than an environment variable because the value has exactly two legal answers and a
 * misspelt `VITE_APP_SURFACE=studnet` would quietly ship the admin app to a public URL.
 */
function rootModule(mode: string): string {
  return mode === 'student' ? './src/surface/root-student.tsx' : './src/surface/root-full.ts';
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
