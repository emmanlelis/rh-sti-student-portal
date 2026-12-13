import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { AdministratorStatus } from '@rh-sti/shared';

import { apiGet, apiPatch, apiPost } from '../../lib/api';

/**
 * The office's own accounts, read and switched.
 *
 * One key for one list, because the whole set is one query: the roster of administrators is short, and a
 * screen that added a row or moved one to `disabled` without re-reading would be showing a state the
 * server has already refused. The key sits apart from the students' `['accounts']` on purpose - these are
 * different tables, and a roster search must not invalidate the office's own rows.
 */
export const administratorKeys = {
  list: ['administrator-accounts'] as const,
};

/**
 * The office's own credential, replaced from inside the session it protects.
 *
 * `POST /auth/admin/reset-password` is the one write in this API that changes a password without ever
 * being given the previous value, and it takes no target: the account it writes is whoever's token
 * opened the request. So there is nothing to pass but the new secret.
 *
 * Nothing is invalidated here on purpose. The response says the session is gone, and the screen acts on
 * that by signing the client out, which clears the whole cache under it - a list refresh would be a
 * request made with a token that no longer opens anything.
 */
export function useAdminPasswordReset() {
  return useMutation({
    mutationFn: (password: string) =>
      apiPost<{ revokedSessions: number; reauthRequired: boolean }>(
        '/api/v1/auth/admin/reset-password',
        { password },
      ),
  });
}

/** One administrator, as the office's own screen is told about it. */
export type WireAdministrator = {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly status: AdministratorStatus;
  readonly isMasterAdmin: boolean;
  readonly totpEnabled: boolean;
  readonly lastLoginAt: string | null;
  readonly createdAt: string;
};

/**
 * Who may sign in as an administrator.
 *
 * Polled at the same rate the roster uses: the row that matters most on this screen is the one a
 * colleague changed from another desk, and an office that acts on a stale copy of its own list can shut
 * the wrong colleague off. The answer carries no credential field at all - the API will not send one - so
 * there is nothing here for a screen to leak by rendering it.
 *
 * `enabled` is not consulted. Every caller of this hook is already inside an administrator's session, and
 * the deployment that has the surface switched off answers 404, which the panel shows as what it is.
 */
export function useAdministratorList() {
  return useQuery({
    queryKey: administratorKeys.list,
    queryFn: () => apiGet<{ admins: WireAdministrator[] }>('/api/v1/admins'),
    refetchInterval: 20_000,
  });
}

/**
 * Add an administrator.
 *
 * The password is the one value this screen sends that the office then hands to another person, which is
 * why the answer is only ever the new row: no token, no cookie. The two refusals that come back as 409
 * are switched on by `ApiRequestError.code` - `EMAIL_IN_USE` and `ADMINISTRATOR_NOT_PROVISIONED` need
 * different sentences, and a screen that reads the message would be quoting the server's prose at the
 * operator instead of telling them what to do.
 */
export function useAdministratorAdd() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (form: {
      readonly email: string;
      readonly fullName: string;
      readonly password: string;
    }) => apiPost<{ admin: WireAdministrator }>('/api/v1/admins', form),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: administratorKeys.list });
    },
  });
}

/**
 * Switch a colleague off, or back on.
 *
 * The status word is what the request says and what the list row says, so the button cannot send the
 * opposite of what it shows. A refusal that the screen must not shrug off is 409 on one of two codes:
 * `ADMINISTRATOR_SELF_ACTION` for the caller's own row, and `ADMINISTRATOR_LAST_ACTIVE` for the account
 * whose shutdown would leave the building with nobody holding a key. Both are decided by the server under
 * a lock, so nothing here predicts them by hiding a button the API would refuse anyway.
 */
export function useAdministratorStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      adminId,
      status,
    }: {
      readonly adminId: string;
      readonly status: AdministratorStatus;
    }) =>
      apiPatch<{ admin: WireAdministrator; revokedSessions: number; changed: boolean }>(
        `/api/v1/admins/${adminId}/status`,
        { status },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: administratorKeys.list });
    },
  });
}
