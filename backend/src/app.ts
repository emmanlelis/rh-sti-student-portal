import { randomUUID } from 'node:crypto';

import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';

import { createApiRouter, type ApiDependencies } from './api/router.js';
import { healthRouter } from './api/routes/health.js';
import { corsOrigins, isProduction } from './config/env.js';
import { logger } from './config/logger.js';
import { errorHandler, notFoundHandler } from './http/errors.js';

/**
 * The Express app is built by a factory rather than at import time so tests can
 * create an isolated instance without opening a listening socket.
 *
 * `deps: null` is the no-database shape: the app still boots, still answers /health,
 * and every data route says so instead of crashing.
 */
export function createApp(deps: ApiDependencies | null = null): Express {
  const app = express();

  app.disable('x-powered-by');

  // Helmet sets the browser-facing hardening headers. The CSP default is skipped for
  // now because the API only serves JSON and a strict CSP belongs with the Phase 3
  // asset hosting decision, not with a placeholder.
  app.use(helmet({ contentSecurityPolicy: false }));

  // Credential support is required from Phase 1 onwards: the refresh token travels
  // as an httpOnly cookie, so CORS must echo the exact allow-listed origin.
  app.use(
    cors({
      origin: corsOrigins.length > 0 ? [...corsOrigins] : false,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  );

  // Small limit on purpose. Photo and signature uploads are multipart and are sized by
  // the multer limits in the documents router, so JSON bodies never need megabytes.
  app.use(express.json({ limit: '128kb' }));

  app.use(
    pinoHttp({
      logger,
      genReqId: (request) => {
        const supplied = request.headers['x-request-id'];
        const requestId =
          typeof supplied === 'string' && supplied.length > 0 ? supplied : randomUUID();
        return requestId;
      },
      customSuccessMessage: (request, response) =>
        `${request.method ?? 'GET'} ${request.url ?? ''} ${response.statusCode}`,
      customLogLevel: (_request, response, error) => {
        if (error || response.statusCode >= 500) return 'error';
        if (response.statusCode >= 400) return 'warn';
        return 'info';
      },
      autoLogging: {
        // Container load-probers would otherwise dominate the log. Both spellings of the
        // probe are silenced: the documented `/api/v1/health` path and the bare `/health`
        // alias, each with or without `/ready`.
        ignore: (request) => /^\/(?:api\/v1\/)?health(?:\/ready)?\/?$/u.test(request.url ?? ''),
      },
    }),
  );

  app.use('/api/v1', createApiRouter(deps));

  // Infrastructure probes conventionally hit the bare path, so the same router is
  // aliased there instead of duplicating handlers.
  app.use('/health', healthRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  if (!isProduction) {
    logger.debug({ corsOrigins }, 'CORS allow-list active.');
  }

  return app;
}
