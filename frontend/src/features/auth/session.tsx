import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import type { EmergencyContact, StudentAccountStatus, UserRole } from '@rh-sti/shared';

import { apiGet, apiPost, setAccessToken, setTokenRejectedHandler } from '../../lib/api';
import type { RegisterRequest } from './register-form-model';

/**
 * The signed-in session, held in memory.
 *
 * The backend decides who may see what; this provider only decides which request to make. It
 * exists so that a page refresh does not sign the user out: the refresh cookie is sent,
 * `/auth/refresh` mints a new access token, and memory is the only place that token lives.
 */

export type PublicUser = {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly role: UserRole;
  readonly isMasterAdmin: boolean;
  readonly isActive: boolean;
  readonly lastLoginAt: string | null;
  /** Whether this account must answer with an authenticator code before the API opens it. */
  readonly totpEnabled: boolean;
};

/** Null for an administrator - the student record is a property of a student account. */
export type PublicStudent = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly gradeLevel: string | null;
  readonly yearLevel: string | null;
  /**
   * The contact the school holds on the account. Null for an account opened before registration
   * asked for it.
   */
  readonly emergencyContact: EmergencyContact;
  readonly accountStatus: StudentAccountStatus;
};

type AuthSessionResponse = {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly user: PublicUser;
};

/** What `/auth/login` answers instead of a session when the account is an administrator with a device bound. */
type MfaChallengeResponse = {
  readonly mfaRequired: true;
  readonly challenge: string;
  readonly expiresInSeconds: number;
};

type LoginResponse = AuthSessionResponse | MfaChallengeResponse;

type CurrentUserResponse = {
  readonly user: PublicUser;
  readonly student: PublicStudent | null;
  /**
   * Whether *this deployment* requires an administrator to have an authenticator bound before it will honour
   * an administrator request. Read from the server rather than a build flag so the screen and the API cannot
   * disagree about whether a given account is blocked - and so an administrator on a portal that enforces it
   * is never handed a sign-in that works, a menu of refusals and no explanation.
   */
  readonly adminTotpRequired: boolean;
};

export type SessionStatus = 'bootstrapping' | 'signedOut' | 'signedIn';

/**
 * The two ways a password can end.
 *
 * `codeRequired` is not a failure and not a half-open session: the server holds no refresh token and no
 * bearer token for it, only a short-lived ticket that says the password was right. The caller's job is to
 * ask for the code and hand the ticket back, which is why the challenge is returned to the screen rather
 * than kept here - a challenge that is never completed needs no cleanup.
 */
export type SignInOutcome =
  | { readonly kind: 'signedIn'; readonly user: PublicUser }
  | {
      readonly kind: 'codeRequired';
      readonly challenge: string;
      readonly expiresInSeconds: number;
    };

type SessionCore = {
  readonly status: SessionStatus;
  readonly user: PublicUser | null;
  readonly student: PublicStudent | null;
  /** The deployment's rule, carried with the session that read it, and false until a server says otherwise. */
  readonly adminTotpRequired: boolean;
};

export type Session = SessionCore & {
  readonly signIn: (credential: string, password: string) => Promise<SignInOutcome>;
  readonly completeSignIn: (challenge: string, code: string) => Promise<PublicUser>;
  readonly signUp: (form: RegisterRequest) => Promise<PublicUser>;
  readonly signOut: () => Promise<void>;
  readonly refresh: () => Promise<void>;
};

const SIGNED_OUT: SessionCore = {
  status: 'signedOut',
  user: null,
  student: null,
  adminTotpRequired: false,
};

export function homePathFor(role: UserRole | undefined): string {
  return role === 'admin' ? '/admin' : '/id-application';
}

/**
 * Silent sign-in, at most once per page load, however many times the tree mounts.
 *
 * StrictMode mounts, cleans up and mounts again, so without this the first render would send
 * two refreshes carrying the same cookie. A refresh token presented twice is read by the
 * backend as theft, and the whole family is revoked - which would sign every developer out
 * on reload.
 */
let bootstrapAttempt: Promise<SessionCore> | null = null;

async function silentSignIn(): Promise<SessionCore> {
  try {
    const session = await apiPost<AuthSessionResponse | undefined>(
      '/api/v1/auth/refresh',
      undefined,
      { anonymous: true },
    );
    if (!session?.accessToken) return SIGNED_OUT;

    setAccessToken(session.accessToken);
    const me = await apiGet<CurrentUserResponse>('/api/v1/auth/me');
    return {
      status: 'signedIn',
      user: me.user,
      student: me.student,
      adminTotpRequired: me.adminTotpRequired,
    };
  } catch {
    // A refused or unreachable refresh is simply "not signed in yet": the cookie is untouched,
    // so signing in properly, or reloading, can still succeed.
    setAccessToken(null);
    return SIGNED_OUT;
  }
}

function bootstrapOnce(): Promise<SessionCore> {
  bootstrapAttempt ??= silentSignIn();
  return bootstrapAttempt;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }): ReactNode {
  const queryClient = useQueryClient();
  const [core, setCore] = useState<SessionCore>({ ...SIGNED_OUT, status: 'bootstrapping' });

  useEffect(() => {
    // The client module asks this when a request is refused for a dead token. True only when
    // a replacement is in hand; every other answer ends the session and empties the caches,
    // so the next person to use this browser cannot read the previous one's queries.
    setTokenRejectedHandler(async () => {
      try {
        const session = await apiPost<AuthSessionResponse | undefined>(
          '/api/v1/auth/refresh',
          undefined,
          { anonymous: true },
        );
        if (session?.accessToken) {
          setAccessToken(session.accessToken);
          return true;
        }
      } catch {
        // A refresh the server refused is the same answer as a refresh that returned nothing.
      }
      setAccessToken(null);
      setCore(SIGNED_OUT);
      queryClient.clear();
      return false;
    });

    let stale = false;
    void bootstrapOnce().then((result) => {
      if (!stale) setCore(result);
    });

    return () => {
      stale = true;
    };
  }, [queryClient]);

  /** The point where a token exists: read who it belongs to and put the tree behind it. */
  const adopt = useCallback(
    async (accessToken: string): Promise<PublicUser> => {
      setAccessToken(accessToken);
      const me = await apiGet<CurrentUserResponse>('/api/v1/auth/me');
      queryClient.clear();
      setCore({
        status: 'signedIn',
        user: me.user,
        student: me.student,
        adminTotpRequired: me.adminTotpRequired,
      });
      return me.user;
    },
    [queryClient],
  );

  const signIn = useCallback(
    async (credential: string, password: string): Promise<SignInOutcome> => {
      // One field for either door: the API decides from the shape of the value whether it is
      // an address or a student number, so this client never has to know which one was typed.
      const response = await apiPost<LoginResponse>(
        '/api/v1/auth/login',
        { identifier: credential, password },
        {
          anonymous: true,
        },
      );
      if ('mfaRequired' in response) {
        return {
          kind: 'codeRequired',
          challenge: response.challenge,
          expiresInSeconds: response.expiresInSeconds,
        };
      }

      return { kind: 'signedIn', user: await adopt(response.accessToken) };
    },
    [adopt],
  );

  /**
   * The second half of an administrator's sign-in.
   *
   * The challenge travels back untouched and the code is the only new fact: the server re-reads the
   * account, the binding and the clock, so nothing here is trusted from the first call. A refused code
   * throws rather than returning a shape to test, which keeps the screen's error path the same one it
   * already has for a wrong password.
   */
  const completeSignIn = useCallback(
    async (challenge: string, code: string): Promise<PublicUser> => {
      const session = await apiPost<AuthSessionResponse>(
        '/api/v1/auth/totp/verify',
        { challenge, code },
        { anonymous: true },
      );
      return adopt(session.accessToken);
    },
    [adopt],
  );

  const signUp = useCallback(
    async (form: RegisterRequest): Promise<PublicUser> => {
      // Registration is a credential endpoint like sign-in, so it goes out without a bearer
      // token and receives one back: the API answers 201 with a live session and the same
      // cookie, which is why the sign-up screen has no "confirm your email" step to wait on.
      const session = await apiPost<AuthSessionResponse>('/api/v1/auth/register', form, {
        anonymous: true,
      });
      return adopt(session.accessToken);
    },
    [adopt],
  );

  const signOut = useCallback(async (): Promise<void> => {
    try {
      await apiPost<void>('/api/v1/auth/logout', undefined, { anonymous: true });
    } finally {
      // The stored row is gone and the cookie is being dropped in this response, so whatever
      // the call itself answered, nothing here may keep a token that still opens the API.
      setAccessToken(null);
      setCore(SIGNED_OUT);
      queryClient.clear();
    }
  }, [queryClient]);

  /**
   * Re-read who is signed in.
   *
   * The session is read once, at sign-in, and then trusted - which is what makes the header and the
   * profile form able to answer without a request. A student who corrects their own name or address
   * moves exactly those cached facts, so the write that moved them calls this: without it the page
   * introduces the student by the name they have just replaced, and the form seeds itself from an
   * email address that is no longer the account's.
   *
   * A refusal leaves the session as it was. The write that asked for this has already landed, the
   * token still opens the API, and the next reload or silent sign-in brings the names back up to
   * date - which is a stale header, not a broken login.
   */
  const refresh = useCallback(async (): Promise<void> => {
    try {
      const me = await apiGet<CurrentUserResponse>('/api/v1/auth/me');
      setCore({
        status: 'signedIn',
        user: me.user,
        student: me.student,
        adminTotpRequired: me.adminTotpRequired,
      });
    } catch {
      // Deliberately silent, for the reason above.
    }
  }, []);

  const value = useMemo<Session>(
    () => ({ ...core, signIn, completeSignIn, signUp, signOut, refresh }),
    [core, signIn, completeSignIn, signUp, signOut, refresh],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const context = useContext(SessionContext);
  if (!context) {
    throw new Error('useSession must be used inside a SessionProvider.');
  }
  return context;
}
