import type { AdministratorStatus } from '@rh-sti/shared';

import { ERROR_CODES, NotFoundError, conflict, forbidden } from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import type { AdministratorAccount, AdministratorAccountStore } from '../users/admin-accounts.js';
import type { AdministratorCreateForm } from './schemas.js';

/**
 * The screen's view of the office's own accounts.
 *
 * `status` is spelled the way the request that changes it spells it, so the row the list returns is the
 * row the action sends back: a client that reads `isActive: true` and has to translate it into a word is
 * a client that can get the translation wrong on the one button that locks somebody out.
 *
 * There is nothing here about a credential - no hash, no length, no hint of one - and nothing about the
 * authenticator beyond whether a device is bound, which is the fact the office needs in order to know
 * whose sign-in will ask for a code.
 */
export type AdministratorAccountView = {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly status: AdministratorStatus;
  readonly isMasterAdmin: boolean;
  readonly totpEnabled: boolean;
  readonly lastLoginAt: Date | null;
  readonly createdAt: Date;
};

function toView(account: AdministratorAccount): AdministratorAccountView {
  return {
    id: account.id,
    email: account.email,
    fullName: account.fullName,
    status: account.isActive ? 'active' : 'disabled',
    isMasterAdmin: account.isMasterAdmin,
    totpEnabled: account.totpEnabled,
    lastLoginAt: account.lastLoginAt,
    createdAt: account.createdAt,
  };
}

export type SetAccessResult = {
  readonly admin: AdministratorAccountView;
  /** How many sessions the shutdown ended. Zero for a restatement and zero for an activation. */
  readonly revokedSessions: number;
  readonly changed: boolean;
};

export type AdminAccountsService = {
  list(actor: Actor): Promise<{ admins: AdministratorAccountView[] }>;
  create(actor: Actor, form: AdministratorCreateForm): Promise<AdministratorAccountView>;
  setStatus(
    actor: Actor,
    administratorId: string,
    status: AdministratorStatus,
  ): Promise<SetAccessResult>;
};

export function createAdminAccountsService(deps: {
  store: AdministratorAccountStore;
}): AdminAccountsService {
  const { store } = deps;

  /**
   * The route gate, applied again here.
   *
   * `requireRole('admin')` has already run for every route below, so this is not what keeps a student
   * out - it is what keeps the service honest if a test or a future caller hands it an actor directly,
   * which is the same reasoning as `requireAdministrator` in the auth service.
   */
  function requireAdministrator(actor: Actor): void {
    if (actor.role !== 'admin') {
      throw forbidden('Only an administrator account manages administrator accounts.');
    }
  }

  async function requireMasterAdministrator(actor: Actor): Promise<void> {
    requireAdministrator(actor);
    if (!(await store.isMasterAdministrator(actor.userId))) {
      throw forbidden('Only the Master Administrator can manage administrator accounts.');
    }
  }

  return {
    async list(actor) {
      requireAdministrator(actor);
      return { admins: (await store.list()).map(toView) };
    },

    /**
     * Add a colleague.
     *
     * The answer is the new row, never a session: this creates an account for somebody else to sign in
     * with, and the person who typed the password is not going to be the person who uses it. Minting a
     * session here would also hand the caller a token for an account they have not proven they control.
     *
     * The mechanism refuses twice and both refusals are conflicts rather than validation failures: the
     * request was well-formed and the database is what said no.
     */
    async create(actor, form) {
      await requireMasterAdministrator(actor);

      const outcome = await store.add(form);
      switch (outcome.kind) {
        case 'added':
          return toView(outcome.account);
        case 'email_taken':
          throw conflict(
            'That email address already belongs to another account.',
            ERROR_CODES.emailInUse,
          );
        case 'no_administrator_yet':
          throw conflict(
            'This system has no administrator yet, so accounts cannot be added from here.',
            ERROR_CODES.administratorNotProvisioned,
          );
      }
    },

    /**
     * Shut an account off, or put it back.
     *
     * The two guards come back as their own machine codes rather than as one conflict, because the
     * screen answers them differently: one says the button on your own row is not available, and the
     * other says add or restore a colleague before it becomes available anywhere.
     *
     * A target that does not exist and a target that is not an administrator are the same 404. Both are
     * true statements about what the caller named, and the difference between them is a fact about a
     * student account that an administrator has no need to learn.
     */
    async setStatus(actor, administratorId, status) {
      await requireMasterAdministrator(actor);

      const outcome = await store.setAccess({
        administratorId,
        status,
        actorId: actor.userId,
      });

      switch (outcome.kind) {
        case 'changed':
          return {
            admin: toView(outcome.account),
            revokedSessions: outcome.revokedSessions,
            changed: true,
          };
        case 'unchanged':
          return { admin: toView(outcome.account), revokedSessions: 0, changed: false };
        case 'self_action':
          throw conflict(
            'You cannot deactivate the account you are signed in as.',
            ERROR_CODES.administratorSelfAction,
          );
        case 'last_active_administrator':
          throw conflict(
            'This is the only administrator account that can sign in. Add or restore another one first.',
            ERROR_CODES.administratorLastActive,
          );
        case 'master_protected':
          throw forbidden('The Master Administrator account cannot be changed.');
        case 'unknown_account':
        case 'not_an_administrator':
          throw new NotFoundError('Administrator account');
      }
    },
  };
}
