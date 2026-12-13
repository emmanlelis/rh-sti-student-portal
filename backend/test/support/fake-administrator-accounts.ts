import { randomUUID } from 'node:crypto';

import { hashPassword } from '../../src/modules/auth/password.js';
import type {
  AddAdministratorOutcome,
  AdministratorAccount,
  AdministratorAccountStore,
  NewAdministratorRequest,
  RecoveryInput,
  RecoveryOutcome,
  SetAccessInput,
  SetAccessOutcome,
} from '../../src/modules/users/admin-accounts.js';
import type { UserRow } from '../../src/modules/users/repository.js';
import type { FakeAuthRepository } from './fake-auth-repository.js';

/**
 * The administrator-accounts store over the same `users` array the fake auth repository signs in from.
 *
 * Sharing the array is the point. A unit test that shuts an account off through `PATCH /admins/:id/status`
 * has to meet the consequence on the next request with the token it already holds, and the only way this
 * file can prove that is by writing the row `findUserById` reads.
 *
 * What it mirrors from `admin-accounts.ts` is the *set of outcomes*, not the mechanism: the guards, the
 * restatement short-circuit and the session revocation are restated here so the HTTP layer can be tested
 * against each answer. The real transaction, the advisory lock and the SQL are covered by
 * `backend/test-integration/admin-accounts.integration.test.ts` against PostgreSQL, which is where a
 * failure of the guard itself would show up.
 *
 * Two things the database does and this cannot: `users.deleted_at` has no field on `UserRow`, so a
 * soft-deleted administrator is out of scope here, and the advisory lock has nothing to lock, so the
 * concurrency rule is untestable in memory.
 */
export class FakeAdministratorAccountStore implements AdministratorAccountStore {
  private readonly auth: FakeAuthRepository;

  /** Every `add` this fake was asked for, in order - so a test can see the password never reached the row twice. */
  readonly addCalls: { email: string; hasHash: boolean }[] = [];

  constructor(auth: FakeAuthRepository) {
    this.auth = auth;
  }

  /** The same filter the SQL applies: administrators, oldest account first. */
  private administrators(): UserRow[] {
    return this.auth.users.filter((user) => user.role === 'admin');
  }

  private accountOf(user: UserRow): AdministratorAccount {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      isActive: user.isActive,
      isMasterAdmin: user.isMasterAdmin,
      totpEnabled: user.totpEnabled,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }

  /** Replaces the row in place, since `UserRow` is readonly and the array is what every reader holds. */
  private write(user: UserRow, changes: Partial<UserRow>): UserRow {
    const index = this.auth.users.findIndex((row) => row.id === user.id);
    const next = { ...user, ...changes };
    this.auth.users[index] = next;
    return next;
  }

  async list(): Promise<AdministratorAccount[]> {
    return this.administrators().map((user) => this.accountOf(user));
  }

  async isMasterAdministrator(userId: string): Promise<boolean> {
    const user = this.auth.users.find((row) => row.id === userId);
    return Boolean(user && user.role === 'admin' && user.isActive && user.isMasterAdmin);
  }

  async add(request: NewAdministratorRequest): Promise<AddAdministratorOutcome> {
    const email = request.email.toLowerCase();

    if (this.administrators().length === 0) return { kind: 'no_administrator_yet' };
    if (this.auth.users.some((user) => user.email === email)) return { kind: 'email_taken' };

    const hash = await hashPassword(request.password);
    this.addCalls.push({ email, hasHash: hash.startsWith('$argon2') });

    const user = this.auth.addUser({
      id: randomUUID(),
      email,
      passwordHash: hash,
      role: 'admin',
      isMasterAdmin: false,
      fullName: request.fullName,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date(),
      totpEnabled: false,
    });

    return { kind: 'added', account: this.accountOf(user) };
  }

  async setAccess(input: SetAccessInput): Promise<SetAccessOutcome> {
    const row = this.auth.users.find((user) => user.id === input.administratorId);
    if (!row) return { kind: 'unknown_account' };
    if (row.role !== 'admin') return { kind: 'not_an_administrator' };
    if (row.isMasterAdmin) return { kind: 'master_protected' };

    const account = this.accountOf(row);
    const wantsActive = input.status === 'active';
    if (account.isActive === wantsActive) return { kind: 'unchanged', account };

    if (!wantsActive) {
      if (account.id === input.actorId) return { kind: 'self_action' };
      if (this.administrators().filter((user) => user.isActive).length <= 1) {
        return { kind: 'last_active_administrator' };
      }
    }

    const updated = this.write(row, { isActive: wantsActive });

    let revokedSessions = 0;
    if (!wantsActive) {
      for (const session of this.auth.sessions) {
        if (session.userId === updated.id && !session.revokedAt) {
          session.revokedAt = new Date();
          revokedSessions += 1;
        }
      }
    }

    return {
      kind: 'changed',
      account: this.accountOf(updated),
      revokedSessions,
    };
  }

  async recover(input: RecoveryInput): Promise<RecoveryOutcome> {
    const row = this.auth.users.find((user) => user.email === input.email.toLowerCase());
    if (!row) return { kind: 'unknown_email' };
    if (row.role !== 'admin') return { kind: 'not_an_administrator' };
    if (!row.isActive) return { kind: 'account_disabled', account: this.accountOf(row) };

    this.write(row, { passwordHash: await hashPassword(input.password) });

    let revoked = 0;
    for (const session of this.auth.sessions) {
      if (session.userId === row.id && !session.revokedAt) {
        session.revokedAt = new Date();
        revoked += 1;
      }
    }

    return { kind: 'recovered', account: this.accountOf(row), revokedSessions: revoked };
  }
}
