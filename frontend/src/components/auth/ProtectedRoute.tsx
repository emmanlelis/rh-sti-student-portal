import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';

import type { UserRole } from '@rh-sti/shared';

import { homePathFor, useSession } from '../../features/auth/session';
import { LoadingPanel } from '../ui/feedback';

/**
 * Gate a route behind a role.
 *
 * This is presentation, not protection: the API refuses a student's request for the review
 * queue with a 403 whether or not the URL was ever offered to them. What is decided here is
 * which of the three honest answers a visitor gets - a screen still resolving the session, a
 * sign-in page that remembers where they were going, or their own home page when they are
 * signed in as somebody else.
 */
export function ProtectedRoute({
  role,
  children,
}: {
  role: UserRole;
  children: ReactNode;
}): ReactNode {
  const { status, user } = useSession();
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

  return children;
}
