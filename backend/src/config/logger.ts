import pino from 'pino';

import { env, isDevelopment, isProduction } from './env.js';

/**
 * In development logs are streamed through pino-pretty; in production they stay
 * single-line JSON so the platform log aggregator can parse them.
 */
const transport = isDevelopment
  ? {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
    }
  : undefined;

export const REDACTED_SENTINEL = '[redacted]';

/**
 * Requirement 17: credentials never reach a log.
 *
 * The list is deliberately explicit about where secrets actually appear:
 * - bare names cover a handler that logs a validated request body;
 * - `req.headers.*` / `res.headers.*` cover pino-http, which serialises the request
 *   and response under those keys (a bare `authorization` would match nothing there);
 * - one-level wildcards cover a session or user object logged alongside an id.
 *
 * fast-redact wildcards reach only one level deep, so a secret nested further down
 * is not covered - which is another reason handlers must log ids, not objects.
 * Exported separately from the logger so the paths can be proven against the shapes
 * pino-http really produces; "we configured redact" is a different fact from
 * "these paths fire".
 */
export const LOG_REDACT_PATHS: readonly string[] = [
  'password',
  'newPassword',
  'currentPassword',
  'confirmPassword',
  'accessToken',
  'refreshToken',
  'authorization',
  'cookie',
  'set-cookie',
  '*.password',
  '*.newPassword',
  '*.currentPassword',
  '*.accessToken',
  '*.refreshToken',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];

export const logger = pino({
  level: isDevelopment ? 'debug' : env.LOG_LEVEL,
  base: isProduction ? undefined : { env: env.NODE_ENV },
  redact: { paths: [...LOG_REDACT_PATHS], censor: REDACTED_SENTINEL },
  transport,
});
