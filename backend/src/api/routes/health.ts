import { Router } from 'express';

import { env, storageRoot } from '../../config/env.js';
import { probeDatabase } from '../../db/connection.js';
import { probeStorageRoot } from '../../services/storage/local-disk.js';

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
 * unwritable directory means every photo upload fails. Reporting it here is what turns
 * "the students cannot submit" into a line in the log instead of a mystery.
 */
healthRouter.get('/ready', async (_request, response) => {
  const [probe, storage] = await Promise.all([probeDatabase(), probeStorageRoot(storageRoot)]);

  const ready = probe.status === 'ok' && storage === 'ok';

  // One `hint` key, so a fresh install with no DATABASE_URL *and* an unwritable storage
  // directory reports both problems instead of whichever spread happened to come last.
  const hints: string[] = [];
  if (probe.status === 'not_configured') {
    hints.push('Set DATABASE_URL in backend/.env, then run npm run db:migrate.');
  }
  if (storage === 'missing') hints.push(`STORAGE_DIR does not exist: ${storageRoot}`);
  if (storage === 'not_writable') hints.push(`STORAGE_DIR is not writable: ${storageRoot}`);

  const body = {
    status: ready ? 'ready' : 'not_ready',
    database: probe.status,
    storage,
    latencyMs: 'latencyMs' in probe ? probe.latencyMs : null,
    ...(probe.status === 'down' ? { databaseCode: probe.code } : {}),
    ...(hints.length > 0 ? { hint: hints.join(' ') } : {}),
    timestamp: new Date().toISOString(),
  } as const;

  response.status(ready ? 200 : 503).json(body);
});
