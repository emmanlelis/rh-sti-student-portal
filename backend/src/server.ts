import { createApp } from './app.js';
import { createDependencies } from './container.js';
import { env, storageRoot } from './config/env.js';
import { logger } from './config/logger.js';
import { closeKnex, isDatabaseConfigured } from './db/connection.js';
import { ensureStorageRoot } from './services/storage/local-disk.js';

const app = createApp(createDependencies());

/**
 * The private upload directory is created before the first request rather than by the
 * first upload, so a permissions problem on a mounted volume shows up in the boot log and
 * in `/health/ready` instead of as a failed student submission. Writes themselves do not
 * depend on this: the provider creates the directory it needs.
 */
async function prepareStorage(): Promise<void> {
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
