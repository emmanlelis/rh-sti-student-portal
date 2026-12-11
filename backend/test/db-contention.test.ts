import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { AppError, errorHandler } from '../src/http/errors.js';

/**
 * The terminal handler's one database rule: two SQLSTATEs mean "somebody else was in the way", and
 * they are the only two that do.
 *
 * A 503 with a code the client can branch on is the whole contract, and what makes it safe is the
 * exclusion list: a unique clash, a CHECK, a bad cast or a statement timeout says something about
 * the data or the request, and re-issuing it would produce the same answer with more latency. A
 * handler that mapped "any database error" would turn a bug in a query into a retry loop in every
 * client, so each of those is asserted to stay a 500 here.
 *
 * The shapes come from the driver: node-postgres puts the SQLSTATE on `code` and the constraint name
 * beside it, which is exactly what `isUniqueViolation` reads. Nothing is mocked below the handler -
 * the route's job is to reject, and Express 5 forwards that rejection here.
 */

function appThrowing(error: Error) {
  const app = express();
  app.get('/probe', () => {
    throw error;
  });
  app.use(errorHandler);
  return app;
}

function driverError(code: string, message: string, constraint?: string) {
  return Object.assign(new Error(message), { code, ...(constraint ? { constraint } : {}) });
}

describe('lock contention', () => {
  it.each([
    ['40P01', 'deadlock detected'],
    ['55P03', 'canceling statement due to lock timeout'],
  ])('answers %s as a retryable 503', async (code, message) => {
    const response = await request(appThrowing(driverError(code, message))).get('/probe');

    expect(response.status).toBe(503);
    expect(response.body.error).toMatchObject({
      code: 'DB_CONTENTION',
      message: 'The system is busy with another change to these records. Please try again.',
    });
    // The SQLSTATE and the server's wording stay in the log; the client gets neither.
    expect(JSON.stringify(response.body)).not.toContain(code);
    expect(JSON.stringify(response.body)).not.toContain(message);
  });

  it('gives no Retry-After, because nothing measured how long the other transaction needs', async () => {
    const response = await request(appThrowing(driverError('40P01', 'deadlock detected'))).get(
      '/probe',
    );

    expect(response.headers['retry-after']).toBeUndefined();
  });
});

describe('what is not contention', () => {
  const cases: readonly {
    readonly code: string;
    readonly message: string;
    readonly constraint?: string;
  }[] = [
    {
      code: '23505',
      message: 'duplicate key value violates unique constraint',
      constraint: 'replacement_requests_one_open_per_student',
    },
    {
      code: '23514',
      message: 'violates check constraint',
      constraint: 'id_applications_submitted_needs_timestamp',
    },
    { code: '22007', message: 'invalid input syntax for type timestamp with time zone' },
    { code: '42703', message: 'column "previouse_application_status" does not exist' },
    { code: '57014', message: 'canceling statement due to statement timeout' },
  ];

  for (const { code, message, constraint } of cases) {
    it(`leaves ${code} a server error`, async () => {
      const response = await request(appThrowing(driverError(code, message, constraint))).get(
        '/probe',
      );

      // 57014 is the interesting one: a statement timeout is a server-side budget running out,
      // not a row somebody else holds, and the fix is in the query rather than in the client.
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');
      expect(response.body.error.message).toBe('Unexpected server error.');
    });
  }

  it('reads the SQLSTATE and not the text', async () => {
    // A message that mentions a deadlock in words, from some other failure, must not earn the
    // 503: the whole rule is that the answer comes from the field the driver sets.
    const response = await request(
      appThrowing(new Error('deadlock detected while parsing the connection string')),
    ).get('/probe');

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('leaves a hand-built error with a status a server error too', async () => {
    // Only the `AppError` class carries a status. A plain Error that happens to have one is still
    // a bug, and the 503 branch must not learn to read `status` off whatever it is handed.
    const sneaky = Object.assign(new Error('deadlock detected'), { status: 503 });

    const response = await request(appThrowing(sneaky)).get('/probe');
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('passes an AppError through untouched', async () => {
    const app = express();
    app.get('/probe', () => {
      throw new AppError({ status: 409, code: 'CONFLICT', message: 'Reload to see it.' });
    });
    app.use(errorHandler);

    const response = await request(app).get('/probe');
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('CONFLICT');
  });
});
