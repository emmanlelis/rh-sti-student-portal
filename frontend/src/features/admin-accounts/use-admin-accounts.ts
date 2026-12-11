import { useMutation } from '@tanstack/react-query';

import { apiPost } from '../../lib/api';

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
