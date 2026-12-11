import { Router } from 'express';

import { env } from '../../config/env.js';
import { probeDatabase } from '../../db/connection.js';
import { probeStorage } from '../../services/storage/index.js';

export const healthRouter = Router();

const startedAtMs = Date.now();

/** Liveness: the process is up and serving. Never touches dependencies. */
healthRouter.get('/', (_request, response) => {
  response.json({
    status: 'ok',
    service: 'rh-sti-id-api',
    apiVersion: 'v1',
    environment: env.NODE_ENV,
    uptimeSeconds: Math.round((Date.now() - startedAtMs) / 1000),
    timestamp: new Date().toISOString(),
  });
});

/**
 * Readiness: reports whether the API can actually do its job.
 *
 * Split from liveness so an orchestrator does not restart a healthy process simply
 * because PostgreSQL is still being installed or is temporarily unreachable.
 *
 * Storage is a second dependency with the same failure shape: the process is fine, but an
 * unwritable directory - or a bucket the credentials cannot reach - means every photo upload
 * fails. Reporting it here is what turns "the students cannot submit" into a line in the log
 * instead of a mystery. Which of the two is probed follows `STORAGE_PROVIDER`, so the hint
 * names the thing that is actually in use.
 */
healthRouter.get('/ready', async (_request, response) => {
  const [probe, storage] = await Promise.all([probeDatabase(), probeStorage()]);

  const ready = probe.status === 'ok' && storage.status === 'ok';

  // One `hint` key, so a fresh install with no DATABASE_URL *and* an unusable storage
  // directory reports both problems instead of whichever spread happened to come last.
  const hints: string[] = [];
  if (probe.status === 'not_configured') {
    hints.push('Set DATABASE_URL in backend/.env, then run npm run db:migrate.');
  }
  if (storage.hint) hints.push(storage.hint);

  const body = {
    status: ready ? 'ready' : 'not_ready',
    database: probe.status,
    storage: storage.status,
    latencyMs: 'latencyMs' in probe ? probe.latencyMs : null,
    ...(probe.status === 'down' ? { databaseCode: probe.code } : {}),
    ...(hints.length > 0 ? { hint: hints.join(' ') } : {}),
    timestamp: new Date().toISOString(),
  } as const;

  response.status(ready ? 200 : 503).json(body);
});
