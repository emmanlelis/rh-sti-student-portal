import { useMutation } from '@tanstack/react-query';

import { apiPost } from '../../lib/api';

/**
 * Binding the office's phone to the office's login.
 *
 * Three calls, in the order the screen uses them. `setup` writes nothing - it hands back a key and the
 * URI an authenticator reads, and the account stays unbound until a code from that key matches.
 * `enable` is the only place the secret is stored, and `disable` is the only place it is removed, which
 * is what makes a half-finished enrollment a non-event rather than a locked account.
 *
 * All three answer 401/403/409 through the normal typed error, so the panels read failures the way the
 * password reset does; nothing is cached or invalidated here because the only list these calls change is
 * the caller's own account, and the session layer re-reads that on request.
 */

export type TotpSetup = {
  readonly secret: string;
  readonly uri: string;
  readonly issuer: string;
  readonly accountName: string;
  readonly digits: number;
  readonly periodSeconds: number;
};

export function useTotpSetup() {
  return useMutation({
    mutationFn: () => apiPost<TotpSetup>('/api/v1/auth/totp/setup'),
  });
}

/** Persists the key, but only after the server has seen a code that this key produces right now. */
export function useTotpEnable() {
  return useMutation({
    mutationFn: (input: { secret: string; code: string }) =>
      apiPost<{ totpEnabled: boolean }>('/api/v1/auth/totp/enable', input),
  });
}

/**
 * Removes the device and, with it, every session the account has open.
 *
 * The caller passes the response straight to `signOut` - see the password reset beside it for the same
 * shape. Turning two-factor off is the moment an account is most exposed, so it does not get to keep
 * sessions that were opened under the stronger rule.
 */
export function useTotpDisable() {
  return useMutation({
    mutationFn: (code: string) =>
      apiPost<{ revokedSessions: number; reauthRequired: boolean }>('/api/v1/auth/totp/disable', {
        code,
      }),
  });
}
