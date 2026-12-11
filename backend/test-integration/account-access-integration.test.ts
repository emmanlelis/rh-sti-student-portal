import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { testKnex } from './support/db.js';
import {
  assertTestDatabaseForLocks,
  gateRows,
  waitForBlockedBackends,
} from './support/lock-gate.js';
import { API, PASSWORD, makeLiveApp, registerStudent, seedAdmin } from './support/live-app.js';

/**
 * The access decision as the database sees it.
 *
 * The unit tier proves the service asked for the right things. Only a real server proves the three
 * things this decision is made of: that `users.is_active` and `student_accounts.status` are written
 * in one transaction and so can never be observed apart, that the lock is what the login and refresh
 * paths actually read, and that the student's own token rows are spent by the same statement that
 * changes the badge - while the administrator who decided it keeps their session.
 *
 * One property belongs to SQL alone and is the reason this file exists: `is_active` is *derived*
 * from the status here, not sent by the client. The body has no field for it, and a test that only
 * read the response back would be unable to tell a derived lock from a column nobody ever wrote.
 *
 * As everywhere else in this suite, `resetTestData` truncates the identity tables before every test,
 * so each test registers the students and the administrator whose rows it asserts on.
 */

let app: Express;

beforeAll(async () => {
  app = makeLiveApp();

  const probe = await testKnex.raw<{ rows: { current_database: string }[] }>(
    'SELECT current_database()',
  );
  const name = String(probe.rows[0]?.current_database);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to switch logins off against "${name}".`);
  }
});

type AccountState = {
  status: string;
  is_active: boolean;
  live_tokens: number;
};

/** The three facts one decision writes, read straight off the tables it writes them to. */
async function stateOf(userId: string): Promise<AccountState> {
  const probe = await testKnex.raw<{ rows: AccountState[] }>(
    `SELECT a.status,
            u.is_active,
            (SELECT count(*)
               FROM refresh_tokens t
              WHERE t.user_id = u.id AND t.revoked_at IS NULL) AS live_tokens
       FROM student_accounts a
       JOIN users u ON u.id = a.user_id
      WHERE u.id = ?`,
    [userId],
  );

  const row = probe.rows[0];
  if (!row) throw new Error(`No student account for user ${userId}.`);
  return { ...row, live_tokens: Number(row.live_tokens) };
}

function decide(token: string, studentId: string, status: string) {
  return request(app)
    .patch(`${API}/students/${studentId}/account`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status });
}

function signIn(email: string) {
  return request(app).post(`${API}/auth/login`).send({ email, password: PASSWORD });
}

describe('what one decision writes', () => {
  it('shuts the login in the same statement that changes the badge', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 41, firstName: 'Juan', lastName: 'Baclayan' });

    expect(await stateOf(juan.userId)).toMatchObject({
      status: 'pending',
      is_active: true,
      live_tokens: 1,
    });

    expect((await decide(admin.token, juan.studentId, 'disabled')).status).toBe(200);

    expect(await stateOf(juan.userId)).toMatchObject({ status: 'disabled', is_active: false });

    const refused = await signIn(juan.email);
    expect(refused.status).toBe(401);
    expect(refused.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('spends the tokens the student is holding, and not the administrator’s', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 42, firstName: 'Pedro', lastName: 'Quimbo' });

    expect((await decide(admin.token, juan.studentId, 'disabled')).status).toBe(200);

    // The refresh chain is what the decision ends: the cookie the registration handed out now
    // answers nothing, because every row it could have rotated is already revoked.
    const renewal = await request(app).post(`${API}/auth/refresh`).set('Cookie', juan.cookie);
    expect(renewal.status).toBe(401);
    expect(await stateOf(juan.userId)).toMatchObject({ live_tokens: 0 });

    // The decision writer is still signed in - and still able to undo what they did. `/me` is the
    // student's own record, so the office's proof is the roster it just read from.
    const stillAdmin = await request(app)
      .get(`${API}/students`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(stillAdmin.status).toBe(200);
  });

  it('leaves every other login alone', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 43, firstName: 'Juan', lastName: 'Dela Cruz' });
    const maria = await registerStudent(app, { seed: 44, firstName: 'Maria', lastName: 'Clavano' });

    await decide(admin.token, juan.studentId, 'disabled');

    expect(await stateOf(maria.userId)).toMatchObject({ is_active: true, live_tokens: 1 });
    expect((await signIn(maria.email)).status).toBe(200);
  });

  it('answers a status the schema cannot express without touching the lock', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 45, firstName: 'Liza', lastName: 'Batan' });

    await decide(admin.token, juan.studentId, 'disabled');
    const before = await stateOf(juan.userId);

    // `pending` is not settable, and neither is a bare `isActive` - a body that carries one of them
    // is refused or stripped before any write, so the lock cannot have moved.
    const attempts = await Promise.all([
      decide(admin.token, juan.studentId, 'pending'),
      request(app)
        .patch(`${API}/students/${juan.studentId}/account`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ isActive: true }),
    ]);

    expect(attempts.map((response) => response.status)).toEqual([422, 422]);
    expect(await stateOf(juan.userId)).toEqual(before);
    expect((await signIn(juan.email)).status).toBe(401);
  });
});

describe('the lock and the badge, over a whole sequence', () => {
  it('keeps them in step through two decisions in each direction', async () => {
    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, {
      seed: 46,
      firstName: 'Nonoy',
      lastName: 'Villanueva',
    });

    // The office's realistic sequence: verified, then something changed, then verified again,
    // then rejected for good.
    const sequence = ['verified', 'disabled', 'verified', 'rejected'] as const;

    for (const status of sequence) {
      expect((await decide(admin.token, juan.studentId, status)).status).toBe(200);

      const state = await stateOf(juan.userId);
      expect(state.status).toBe(status);
      // Derived, not remembered: one SQL predicate states the whole rule the transaction enforces.
      expect(state.is_active).toBe(status !== 'disabled');

      const attempt = await signIn(juan.email);
      expect(attempt.status).toBe(status === 'disabled' ? 401 : 200);

      if (status === 'verified') {
        const [account] = await testKnex('student_accounts')
          .where({ student_id: juan.studentId })
          .select('verified_by', 'verified_at');
        expect(account?.verified_by).toBe(admin.id);
        expect(account?.verified_at).toBeInstanceOf(Date);
      }
    }
  });
});

describe('when the decision has to wait', () => {
  it('waits for the login it is about to shut, and writes nothing while it waits', async () => {
    await assertTestDatabaseForLocks();

    const admin = await seedAdmin(app);
    const juan = await registerStudent(app, { seed: 47, firstName: 'Romy', lastName: 'Sarmiento' });

    // The first thing the transaction takes is the login's own row lock, which is exactly what this
    // gate is holding. So the decision cannot have written any of its three facts yet - and the
    // read below, which MVCC never blocks, is the proof rather than a sleep.
    const gate = await gateRows('users', [juan.userId]);
    // Wrapping the chain is what puts it on the wire: a supertest request sends only when something
    // awaits it, and a gate that nothing has reached would block nothing while the test passed.
    const inflight = Promise.resolve(decide(admin.token, juan.studentId, 'disabled'));

    try {
      await waitForBlockedBackends(gate.pid, 1, '%for update%');

      expect(await stateOf(juan.userId)).toMatchObject({
        status: 'pending',
        is_active: true,
        live_tokens: 1,
      });
    } finally {
      await gate.release();
    }

    const response = await inflight;
    expect(response.status).toBe(200);
    expect(await stateOf(juan.userId)).toMatchObject({ status: 'disabled', is_active: false });
  });
});
