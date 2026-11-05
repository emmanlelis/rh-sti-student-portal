import type { ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';

import { AppShell } from './components/layout/AppShell';
import { ProtectedRoute } from './components/auth/ProtectedRoute';
import { LoadingPanel } from './components/ui/feedback';
import { homePathFor, useSession } from './features/auth/session';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { ReviewDetailPage } from './pages/admin/ReviewDetailPage';
import { ReviewQueuePage } from './pages/admin/ReviewQueuePage';
import { StudentApplicationPage } from './pages/StudentApplicationPage';
import { WelcomePage } from './pages/WelcomePage';

/**
 * Signed out, the root is a landing page. Signed in, it is the screen your role works from -
 * which is also why there is no dashboard to guess at: the redirect uses the same
 * `homePathFor` the route guard redirects to.
 */
function RootScreen(): ReactNode {
  const { status, user } = useSession();

  if (status === 'bootstrapping') return <LoadingPanel label="Loading." />;
  if (user) return <Navigate to={homePathFor(user.role)} replace />;

  return <WelcomePage />;
}

export function App(): ReactNode {
  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<RootScreen />} />
        <Route path="/login" element={<LoginPage />} />
        <Route
          path="/application"
          element={
            <ProtectedRoute role="student">
              <StudentApplicationPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/review"
          element={
            <ProtectedRoute role="admin">
              <ReviewQueuePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/review/:applicationId"
          element={
            <ProtectedRoute role="admin">
              <ReviewDetailPage />
            </ProtectedRoute>
          }
        />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </AppShell>
  );
}
