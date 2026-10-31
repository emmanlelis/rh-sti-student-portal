import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';

import { logger } from '../config/logger.js';

/**
 * Machine-readable failure codes.
 *
 * The client switches on `code`, never on the human-readable message, so wording
 * can change later without breaking the UI.
 */
export const ERROR_CODES = {
  validationFailed: 'VALIDATION_FAILED',
  notFound: 'NOT_FOUND',
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  conflict: 'CONFLICT',
  internal: 'INTERNAL_ERROR',
  invalidCredentials: 'INVALID_CREDENTIALS',
  emailInUse: 'EMAIL_IN_USE',
  studentNumberInUse: 'STUDENT_NUMBER_IN_USE',
  accountDisabled: 'ACCOUNT_DISABLED',
  verificationPending: 'VERIFICATION_PENDING',
  tokenExpired: 'TOKEN_EXPIRED',
  tooManyRequests: 'TOO_MANY_REQUESTS',
  serviceUnavailable: 'SERVICE_UNAVAILABLE',
  payloadTooLarge: 'PAYLOAD_TOO_LARGE',
  applicationNotEditable: 'APPLICATION_NOT_EDITABLE',
  documentRequired: 'DOCUMENT_REQUIRED',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: readonly FieldIssue[];
  readonly exposeToClient: boolean;

  constructor(options: {
    status: number;
    code: ErrorCode;
    message: string;
    details?: readonly FieldIssue[];
    exposeToClient?: boolean;
  }) {
    super(options.message);
    this.name = 'AppError';
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
    this.exposeToClient = options.exposeToClient ?? options.status < 500;
  }
}

export type FieldIssue = { readonly path: string; readonly message: string };

export class NotFoundError extends AppError {
  constructor(resource = 'resource') {
    super({
      status: 404,
      code: ERROR_CODES.notFound,
      message: `${resource} was not found.`,
    });
  }
}

export function badRequest(message: string, details?: readonly FieldIssue[]): AppError {
  return new AppError({ status: 400, code: ERROR_CODES.validationFailed, message, details });
}

export function forbidden(message = 'You are not allowed to perform this action.'): AppError {
  return new AppError({ status: 403, code: ERROR_CODES.forbidden, message });
}

export function unauthorized(
  code: ErrorCode = ERROR_CODES.unauthorized,
  message = 'Sign in is required.',
): AppError {
  return new AppError({ status: 401, code, message });
}

export function unprocessable(message: string, details?: readonly FieldIssue[]): AppError {
  return new AppError({ status: 422, code: ERROR_CODES.validationFailed, message, details });
}

export function conflict(message: string, code: ErrorCode = ERROR_CODES.conflict): AppError {
  return new AppError({ status: 409, code, message });
}

/** A body that exceeded its own ceiling. Distinct from 422 so a client can shrink and retry. */
export function payloadTooLarge(message: string): AppError {
  return new AppError({ status: 413, code: ERROR_CODES.payloadTooLarge, message });
}

/** Zod issues flattened into the shape the form components display. */
export function fieldIssuesFrom(error: ZodError): readonly FieldIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || '(root)',
    message: issue.message,
  }));
}

export function notFoundHandler(_request: Request, response: Response): void {
  response.status(404).json({
    error: { code: ERROR_CODES.notFound, message: 'Endpoint not found.' },
  });
}

/**
 * Stand-in for a data-backed router when no database is configured.
 *
 * A 404 here would look like a missing feature, and a crash on boot would make the
 * health endpoint unreachable, so the API stays up and answers honestly instead.
 */
export function notReadyHandler(feature: string): RequestHandler {
  return (_request, response) => {
    response.status(503).json({
      error: {
        code: ERROR_CODES.serviceUnavailable,
        message: `${feature} needs a database connection. See database/SETUP.md.`,
      },
    });
  };
}

/**
 * Terminal error handler. Express 5 forwards rejected async handlers here
 * automatically, which is why no route needs a try/catch wrapper.
 */
export function errorHandler(
  error: unknown,
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (response.headersSent) {
    next(error);
    return;
  }

  if (error instanceof ZodError) {
    response.status(422).json({
      error: {
        code: ERROR_CODES.validationFailed,
        message: 'Submitted values need to be corrected.',
        details: fieldIssuesFrom(error),
      },
    });
    return;
  }

  if (error instanceof AppError) {
    response.status(error.status).json({
      error: {
        code: error.code,
        ...(error.exposeToClient
          ? { message: error.message }
          : { message: 'Request could not be completed.' }),
        ...(error.details ? { details: error.details } : {}),
      },
    });
    return;
  }

  logger.error({ err: error, path: request.path, method: request.method }, 'Unhandled error.');

  response.status(500).json({
    error: {
      code: ERROR_CODES.internal,
      // Internal details stay server-side; never echo an unexpected message, which
      // can contain connection strings or SQL fragments.
      message: 'Unexpected server error.',
    },
  });
}
