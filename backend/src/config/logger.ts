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
 * - one-level wildcards cover a session or user object logged alongside an id;
 * - `req.headers["x-device-key"]` covers the gate reader's credential, which pino-http
 *   serialises with every other header on a scan request. Node lowercases incoming
 *   header names, so the path is the hyphenated lowercase spelling - and every tap the
 *   gate takes is one more line carrying it;
 * - `accessKeyId` / `secretAccessKey` cover the object-storage pair, which is the shape the
 *   AWS SDK's own error objects and any logged client configuration use. A storage debugging
 *   session is exactly when someone logs "the config I passed", and that config is a key.
 * - `grant` / `enrollmentGrant` cover the CLI-minted authorization a first authenticator
 *   enrollment now needs. It is a signed token the browser posts in the enrollment body, so a
 *   handler that logs a validated body - or a refusal that logs the form it turned down - would
 *   otherwise copy a live ten-minute credential into the log the office reads. Unlike the
 *   authenticator key it is not a standing secret, but it opens the same door while it lasts,
 *   and the service's own rule is to name the `userId` and never the string.
 * - `secret` / `totpSecret` cover the authenticator key, which is the one credential in this
 *   system that a handler is *handed* rather than typed: `/auth/totp/setup` returns it so the
 *   office can scan it once, and an enrollment debugging session is exactly when somebody adds
 *   `logger.info({ result }, …)`. The bare names catch a body logged under its own key, the
 *   wildcards catch a spread or a nested result object. No handler writes these today — the
 *   enrollment and binding calls log `{ userId }` and nothing else — so this is a wall, not a
 *   patch: it holds the property that requirement 6 asks for against the next handler.
 *
 * What is deliberately *not* here: `code`, which is the six-digit second factor. Bare `code` is the
 * key of every error envelope this API produces (`error.code`), and censoring it would blind the log
 * the office reads when a request is refused, to protect a value that stops meaning anything in
 * ninety seconds. The same reasoning covers `uri`: it carries the key inside the `otpauth://` text,
 * but it appears in a response body by design and in no log line, so silencing every `uri` field is
 * a wider loss than the case it would cover.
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
  'accessKeyId',
  'secretAccessKey',
  'secret',
  'totpSecret',
  'grant',
  'enrollmentGrant',
  '*.password',
  '*.newPassword',
  '*.currentPassword',
  '*.accessToken',
  '*.refreshToken',
  '*.accessKeyId',
  '*.secretAccessKey',
  '*.secret',
  '*.totpSecret',
  '*.grant',
  '*.enrollmentGrant',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-device-key"]',
  'res.headers["set-cookie"]',
];

export const logger = pino({
  level: isDevelopment ? 'debug' : env.LOG_LEVEL,
  base: isProduction ? undefined : { env: env.NODE_ENV },
  redact: { paths: [...LOG_REDACT_PATHS], censor: REDACTED_SENTINEL },
  transport,
});
