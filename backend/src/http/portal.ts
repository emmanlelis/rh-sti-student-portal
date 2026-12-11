import { join, relative, resolve, sep } from 'node:path';

import express, { type Router } from 'express';

/**
 * The built single-page app, served by this process.
 *
 * Which directory, and whether to serve it at all, is decided in `config/env.ts` alongside every other
 * boot-time setting, so this module only answers requests.
 *
 * A hosted pilot gets one origin: the API and the portal answer on the same host and port, so the refresh
 * cookie stays first-party. That is not a detail - the cookie is `httpOnly` and `sameSite: 'strict'`, so a
 * portal on `https://portal.example` talking to an API on `https://api.example` cannot carry it at all, and
 * a student who reloads is signed out. Serving the bundle from here is what keeps `VITE_API_BASE_URL`
 * empty and the session alive.
 *
 * Two rules hold the door for the API:
 *
 * - this router is mounted last, after `/api/v1` and `/health`, so those two are answered before any
 *   of it runs; and
 * - a request whose path is under `/api` or `/health` is passed through even when nothing answered it,
 *   so a mistyped endpoint still gets the JSON `NOT_FOUND` the client switches on rather than an HTML
 *   document with a 200. Without that branch, this feature would convert every API 404 into a blank
 *   portal page.
 */

export function createPortalRouter(distDir: string): Router {
  const root = resolve(distDir);
  const indexFile = join(root, 'index.html');

  const router = express.Router();

  router.use(
    express.static(root, {
      index: false,
      fallthrough: true,
      setHeaders: (response, filePath) => {
        response.setHeader('Cache-Control', cacheControlFor(root, filePath));
      },
    }),
  );

  router.use((request, response, next) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      next();
      return;
    }

    if (isApiPath(request.path) || request.path.includes('.')) {
      next();
      return;
    }

    response.setHeader('Cache-Control', 'no-store');
    response.sendFile(indexFile, (error) => {
      if (error) next(error);
    });
  });

  return router;
}

/**
 * Hashed assets are immutable; the document that names them never is.
 *
 * Vite puts a content hash in every file under `assets/`, so one can be cached for a year and a new build
 * simply asks for different names. `index.html` is the opposite case: it is the only file that changes while
 * keeping its name, and a browser holding an old copy of it keeps loading old hashes - a student on a
 * phone is pinned to the bundle from before the fix. Everything else in the directory (a favicon, a
 * `robots.txt`) keeps its name and can change, so it revalidates instead of being trusted.
 */
export function cacheControlFor(root: string, filePath: string): string {
  const fromRoot = relative(root, resolve(filePath));

  if (fromRoot === 'index.html') return 'no-store';
  if (fromRoot.split(sep)[0] === 'assets') {
    return 'public, max-age=31536000, immutable';
  }

  return 'public, max-age=0, must-revalidate';
}

/** Paths the API owns, in either spelling the health alias uses. */
export function isApiPath(path: string): boolean {
  return (
    path === '/api' || path.startsWith('/api/') || path === '/health' || path.startsWith('/health/')
  );
}
