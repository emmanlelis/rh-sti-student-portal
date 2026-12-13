import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';

import type { UserRole } from '@rh-sti/shared';

import { homePathFor, useSession } from '../../features/auth/session';
import { LoadingPanel } from '../ui/feedback';

/**
 * Where an administrator goes when the portal requires a device this account has not bound.
 *
 * A path rather than a component import, and the distinction is load-bearing: the student portal's build
 * reaches this module (every surface needs a guard) but must never reach an administrator's screen, and an
 * import here would put the enrollment panel - and through it the whole admin module graph - into the public
 * bundle. `App.tsx` registers the address and names the page.
 */
export const ADMIN_ENROLLMENT_PATH = '/admin/enroll-authenticator';

/**
 * Gate a route behind a role.
 *
 * This is presentation, not protection: the API refuses a student's request for the review
 * queue with a 403 whether or not the URL was ever offered to them. What is decided here is
 * which of the three honest answers a visitor gets - a screen still resolving the session, a
 * sign-in page that remembers where they were going, or their own home page when they are
 * signed in as somebody else.
 *
 * The fourth answer is for the deployment that requires a device: an administrator signed in with a password
 * alone is sent to bind one instead of being shown a menu whose every section answers 403. It is presentation
 * for the same reason the rest of this file is - the gate in `router.ts` refuses the requests whether or not
 * this screen ever drew - and it exists because a refusal nobody can act on is a locked office. The address is
 * self-exempt by construction: nothing on it is wrapped in this component, so the redirect has nowhere left to
 * loop to.
 */
export function ProtectedRoute({
  role,
  children,
}: {
  role: UserRole;
  children: ReactNode;
}): ReactNode {
  const { status, user, adminTotpRequired } = useSession();
  const location = useLocation();

  if (status === 'bootstrapping') {
    return <LoadingPanel label="Checking your session." />;
  }

  if (status === 'signedOut' || !user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }

  if (user.role !== role) {
    return <Navigate to={homePathFor(user.role)} replace />;
  }

  if (role === 'admin' && adminTotpRequired && !user.totpEnabled) {
    return <Navigate to={ADMIN_ENROLLMENT_PATH} replace />;
  }

  return children;
}
