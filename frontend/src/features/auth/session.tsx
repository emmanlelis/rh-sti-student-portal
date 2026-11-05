import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import type { StudentAccountStatus, UserRole } from '@rh-sti/shared';

import { apiGet, apiPost, setAccessToken, setTokenRejectedHandler } from '../../lib/api';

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
  readonly isActive: boolean;
  readonly lastLoginAt: string | null;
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
  readonly accountStatus: StudentAccountStatus;
};

type AuthSessionResponse = {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly user: PublicUser;
};

type CurrentUserResponse = {
  readonly user: PublicUser;
  readonly student: PublicStudent | null;
};

export type SessionStatus = 'bootstrapping' | 'signedOut' | 'signedIn';

type SessionCore = {
  readonly status: SessionStatus;
  readonly user: PublicUser | null;
  readonly student: PublicStudent | null;
};

export type Session = SessionCore & {
  readonly signIn: (email: string, password: string) => Promise<PublicUser>;
  readonly signOut: () => Promise<void>;
};

const SIGNED_OUT: SessionCore = { status: 'signedOut', user: null, student: null };

export function homePathFor(role: UserRole | undefined): string {
  return role === 'admin' ? '/admin/review' : '/application';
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
    return { status: 'signedIn', user: me.user, student: me.student };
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
  const [core, setCore] = useState<SessionCore>({
    status: 'bootstrapping',
    user: null,
    student: null,
  });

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

  const signIn = useCallback(
    async (email: string, password: string): Promise<PublicUser> => {
      const session = await apiPost<AuthSessionResponse>(
        '/api/v1/auth/login',
        { email, password },
        {
          anonymous: true,
        },
      );
      setAccessToken(session.accessToken);

      const me = await apiGet<CurrentUserResponse>('/api/v1/auth/me');
      queryClient.clear();
      setCore({ status: 'signedIn', user: me.user, student: me.student });
      return me.user;
    },
    [queryClient],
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

  const value = useMemo<Session>(() => ({ ...core, signIn, signOut }), [core, signIn, signOut]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const context = useContext(SessionContext);
  if (!context) {
    throw new Error('useSession must be used inside a SessionProvider.');
  }
  return context;
}
