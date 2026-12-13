import { randomUUID } from 'node:crypto';

import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';

import { createApiRouter, type ApiDependencies } from './api/router.js';
import { healthRouter } from './api/routes/health.js';
import {
  corsOrigins,
  isProduction,
  portalDistRoot,
  servePortal,
  trustProxySetting,
} from './config/env.js';
import { logger } from './config/logger.js';
import { errorHandler, notFoundHandler } from './http/errors.js';
import { createPortalRouter } from './http/portal.js';

export type AppOptions = {
  /**
   * Serve this built portal directory instead of whatever the environment asks for.
   *
   * Tests hand it a fixture so the order the middleware is installed in - API, probes, portal, 404 - is the
   * order a running pilot uses, rather than something asserted about a router nobody assembled.
   */
  readonly portalDistDir?: string;
  /**
   * Whether this app serves the administrator-accounts surface.
   *
   * Defaults to `ADMIN_MANAGEMENT_ENABLED`, which is the deployment's answer. A test names it to prove
   * both shapes - the portal that 404s `/admins` and the office service that answers it - without
   * editing the environment the whole suite boots under.
   */
  readonly adminManagementEnabled?: boolean;
  /**
   * Whether this deployment requires every administrator to have an authenticator bound.
   *
   * Defaults to `ADMIN_TOTP_REQUIRED`. Set on the hosted admin portal, left off on the public student portal
   * and on a development machine. Like the option above it, a test names it to get both behaviours without
   * editing the environment the suite boots under.
   */
  readonly adminTotpRequired?: boolean;
};

/**
 * The Express app is built by a factory rather than at import time so tests can
 * create an isolated instance without opening a listening socket.
 *
 * `deps: null` is the no-database shape: the app still boots, still answers /health,
 * and every data route says so instead of crashing.
 */
export function createApp(deps: ApiDependencies | null = null, options: AppOptions = {}): Express {
  const app = express();

  app.disable('x-powered-by');

  // Production puts Caddy in front of this process, and a proxy makes every connection arrive from
  // 127.0.0.1. The rate limiters key on the client address, so without this the whole school shares
  // one login budget and one gate-tap budget: a handful of mistyped passwords in the office would
  // lock out every other desk, and the two doors would spend each other's allowance.
  //
  // `loopback` rather than `true`: `X-Forwarded-For` is believed only when the connection itself came
  // from this machine, which is how Caddy reaches the API. A client that connects directly - or one
  // that sends the header hoping to be counted somewhere else - gets its own real address instead of
  // a fabricated one.
  //
  // The value now comes from `TRUST_PROXY`, which is the same rule with a wider vocabulary: a hosted
  // portal is reached through proxies that are not on this machine, and every hop that appends to the
  // header has to be named here. All of them, because the list is walked from the right and stops at the
  // first address nobody trusted - name Cloudflare but not the platform proxy behind it, and the answer is
  // the proxy's own address for every student. Blanket values never reach here - `parseTrustProxySetting`
  // refuses them at boot - so `true` is no longer a configuration this process can be given.
  app.set('trust proxy', trustProxySetting);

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

  app.use(
    '/api/v1',
    createApiRouter(deps, {
      adminManagementEnabled: options.adminManagementEnabled,
      adminTotpRequired: options.adminTotpRequired,
    }),
  );

  // Infrastructure probes conventionally hit the bare path, so the same router is
  // aliased there instead of duplicating handlers.
  app.use('/health', healthRouter);

  // Last of the real handlers, and first of the two catch-alls: the portal only answers what the API and
  // the probes did not.
  const portalDistDir = options.portalDistDir ?? (servePortal ? portalDistRoot : null);

  if (portalDistDir) {
    app.use(createPortalRouter(portalDistDir));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  if (!isProduction) {
    logger.debug({ corsOrigins }, 'CORS allow-list active.');
  }

  return app;
}
