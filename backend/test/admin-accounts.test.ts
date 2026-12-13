import { describe, expect, it } from 'vitest';

import { AppError } from '../src/http/errors.js';
import { createAdminAccountsService } from '../src/modules/admins/service.js';
import { FakeAdministratorAccountStore } from './support/fake-administrator-accounts.js';
import { FakeAuthRepository, userRow } from './support/fake-auth-repository.js';

const ACTOR = '11111111-1111-4111-8111-111111111111';
const COLLEAGUE = '22222222-2222-4222-8222-222222222222';

function fixture(users: Partial<Parameters<typeof userRow>[0]>[] = []) {
  const auth = new FakeAuthRepository();
  for (const user of users) {
    auth.addUser(userRow({ id: 'unset', email: 'unset@rh-sti.edu.ph', ...user }));
  }
  const store = new FakeAdministratorAccountStore(auth);
  return { auth, service: createAdminAccountsService({ store }) };
}

async function refusal(run: () => Promise<unknown>) {
  const error = await run().then(
    () => {
      throw new Error('Expected the request to be refused, and it was answered.');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

describe('Master Administrator account permissions', () => {
  it.each(['create', 'setStatus'] as const)('refuses regular Admins at %s', async (operation) => {
    const { auth, service } = fixture([
      { id: ACTOR, email: 'registrar@rh-sti.edu.ph', role: 'admin', isActive: true },
      { id: COLLEAGUE, email: 'colleague@rh-sti.edu.ph', role: 'admin', isActive: true },
    ]);
    const regularAdmin = { userId: ACTOR, role: 'admin' as const, studentId: null };
    const run =
      operation === 'create'
        ? () => service.create(regularAdmin, {
            email: 'new@rh-sti.edu.ph',
            fullName: 'New Admin',
            password: 'a-long-enough-passphrase',
          })
        : () => service.setStatus(regularAdmin, COLLEAGUE, 'disabled');

    const error = await refusal(run);
    expect(error.status).toBe(403);
    expect(error.code).toBe('FORBIDDEN');
    expect(auth.users.find((user) => user.id === COLLEAGUE)).toMatchObject({ isActive: true });
  });

  it('protects the Master Administrator from a status change', async () => {
    const { auth, service } = fixture([
      {
        id: ACTOR,
        email: 'master@rh-sti.edu.ph',
        role: 'admin',
        isActive: true,
        isMasterAdmin: true,
      },
    ]);
    const master = { userId: ACTOR, role: 'admin' as const, studentId: null };

    const error = await refusal(() => service.setStatus(master, ACTOR, 'disabled'));

    expect(error.status).toBe(403);
    expect(auth.users.find((user) => user.id === ACTOR)).toMatchObject({
      isActive: true,
      isMasterAdmin: true,
    });
  });
});
