import { createApp } from './app.js';
import { createDependencies } from './container.js';
import {
  env,
  isProduction,
  portalDistRoot,
  storageRoot,
  storageSettings,
  trustProxySetting,
} from './config/env.js';
import { logger } from './config/logger.js';
import { isCloudflareOnly } from './config/trust-proxy.js';
import { closeKnex, isDatabaseConfigured } from './db/connection.js';
import { ensureStorageRoot } from './services/storage/local-disk.js';

const app = createApp(createDependencies());

/**
 * The private upload directory is created before the first request rather than by the
 * first upload, so a permissions problem on a mounted volume shows up in the boot log and
 * in `/health/ready` instead of as a failed student submission. Writes themselves do not
 * depend on this: the provider creates the directory it needs.
 *
 * An object store has no directory to create, and making one anyway would leave a
 * `storage/uploads` on the container's ephemeral disk that looks like the school's photos.
 */
async function prepareStorage(): Promise<void> {
  if (storageSettings.kind !== 'local-disk') return;

  try {
    await ensureStorageRoot(storageRoot);
  } catch (error) {
    logger.error(
      { err: error, storageRoot },
      'Could not create the storage directory. Uploads will be rejected until it is writable.',
    );
  }
}

void prepareStorage();

const server = app.listen({ port: env.PORT, host: env.HOST }, () => {
  logger.info(
    { url: `http://${env.HOST}:${env.PORT}`, environment: env.NODE_ENV },
    'RH-STI API listening.',
  );

  if (!isDatabaseConfigured()) {
    logger.warn(
      'DATABASE_URL is not set. The API will answer requests, but every data route returns not_ready. See database/SETUP.md.',
    );
  }

  if (portalDistRoot) {
    logger.info({ portalDistRoot }, 'Serving the built portal from this process.');
  }

  /**
   * The bucket and the endpoint, and deliberately not the credentials: a boot log is the most
   * read line of a hosted deployment, and `LOG_REDACT_PATHS` is the backstop rather than the plan.
   */
  if (storageSettings.kind === 's3') {
    logger.info(
      { bucket: storageSettings.s3.bucket, endpoint: storageSettings.s3.endpoint },
      'Storing uploads in an S3-compatible bucket.',
    );
  }

  /**
   * The one configuration mistake a hosted pilot makes silently.
   *
   * `loopback` is right on the laptop, where Caddy shares the machine; a hosted proxy arrives from elsewhere,
   * so its `X-Forwarded-For` is refused and every visitor is counted as the proxy - one shared login budget
   * and one shared gate-tap budget for the whole school. Nothing fails, so the log says it out loud.
   *
   * The second branch is the same mistake wearing a config: naming Cloudflare's edge is correct as far as it
   * goes, and stops one hop short on a platform whose own proxy sits between Cloudflare and this port. The
   * list then trusts the header from nobody who ever sends it, so the setting changes nothing - which is
   * exactly what an operator who just typed 22 CIDRs believes they fixed.
   */
  if (isProduction && trustProxySetting === 'loopback') {
    logger.warn(
      'TRUST_PROXY is still "loopback". Behind a hosted proxy every visitor shares one rate-limit budget; ' +
        "name the proxy's address or network, or the whole chain of them.",
    );
  } else if (isProduction && isCloudflareOnly(trustProxySetting)) {
    logger.warn(
      'TRUST_PROXY names only Cloudflare ranges. If anything else proxies this port - a platform load ' +
        'balancer, for instance - the connection comes from an address nobody named, so every visitor is ' +
        'still counted as that proxy. Add the inner hop: TRUST_PROXY=cloudflare,<its network>. One real ' +
        'request, and the remoteAddress in its log line is that address.',
    );
  }
});

const SHUTDOWN_GRACE_MS = 10_000;

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    logger.warn({ signal }, 'Second signal received, exiting immediately.');
    process.exit(1);
  }
  shuttingDown = true;
  logger.info({ signal }, 'Closing HTTP server, draining in-flight requests.');

  // Anything still open after the grace period would hang shutdown forever, for
  // example a browser holding an SSE connection in a later phase.
  const forceExit = setTimeout(() => {
    logger.error('Shutdown timed out after grace period.');
    process.exit(1);
  }, SHUTDOWN_GRACE_MS);
  forceExit.unref();

  server.close(() => {
    clearTimeout(forceExit);
    void closeKnex()
      .catch((error: unknown) =>
        logger.error({ err: error }, 'Error while destroying the connection pool.'),
      )
      .finally(() => process.exit(0));
  });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, shutdown);
}

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Unhandled promise rejection.');
});

process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'Uncaught exception, shutting down.');
  shutdown('SIGTERM');
});
