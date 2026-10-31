import type { Request } from 'express';
import { z } from 'zod';

import { requestContextOf } from './request-context.js';

/**
 * Validation entry points shared by every route.
 *
 * A failure throws `ZodError`, which the terminal error handler turns into a 422 with
 * per-field messages - so no handler needs a validation branch, and no unvalidated
 * value can reach a repository.
 */

export function parseBody<T extends z.ZodType>(request: Request, schema: T): z.infer<T> {
  return schema.parse(request.body) as z.infer<T>;
}

export function parseParams<T extends z.ZodType>(request: Request, schema: T): z.infer<T> {
  return schema.parse(request.params) as z.infer<T>;
}

/**
 * Parsed query string.
 *
 * Express 5 defines `req.query` as a getter with no setter, so the validated result
 * cannot be written back onto the request. It is memoised on the request context
 * instead, which also means calling this twice in one request is free.
 */
export function parseQuery<T extends z.ZodType>(request: Request, schema: T): z.infer<T> {
  const context = requestContextOf(request);

  const cached = context.validatedQueries.get(schema);
  if (cached !== undefined) return cached as z.infer<T>;

  const parsed = schema.parse(request.query) as z.infer<T>;
  context.validatedQueries.set(schema, parsed);
  return parsed;
}
