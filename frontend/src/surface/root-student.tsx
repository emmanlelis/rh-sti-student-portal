import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';

import { AppShell } from '../components/layout/AppShell';
import { ProtectedRoute } from '../components/auth/ProtectedRoute';
import { LoadingPanel } from '../components/ui/feedback';
import { homePathFor, useSession } from '../features/auth/session';
import { LoginPage } from '../pages/LoginPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { RegisterPage } from '../pages/RegisterPage';
import { StudentCampusLogPage } from '../pages/StudentCampusLogPage';
import { StudentIdApplicationPage } from '../pages/StudentIdApplicationPage';
import { StudentProfilePage } from '../pages/StudentProfilePage';
import { StudentRequestsPage } from '../pages/StudentRequestsPage';
import { WelcomePage } from '../pages/WelcomePage';

/**
 * The student portal on its own - the build a hosting provider is given.
 *
 * This is the whole of the split, and it is a build-time fact rather than a runtime check: the
 * bundler reaches the office's screens through this file's one sibling (`root-full.ts`), so a
 * student build never reads `App.tsx`, never pulls in an administrator's page, and cannot be asked
 * for one by a typed-in address. There is no route here whose element is an admin screen, so
 * `/admin`, `/admin/review` and the three wall kiosks all land on the not-found page - which is the
 * same answer a bookmark to a removed section gets, and the only honest one for a screen that is not
 * in this bundle.
 *
 * The guard on each route is unchanged from the office's tree, because it is not what keeps an
 * administrator out: the absence of the routes is. A student who is not verified, not signed in, or
 * not a student is answered by `ProtectedRoute` and the API exactly as they are at the desk.
 */

function RootScreen(): ReactNode {
  const { status, user } = useSession();

  if (status === 'bootstrapping') return <LoadingPanel label="Loading." />;
  if (user) return <Navigate to={homePathFor(user.role)} replace />;

  return <WelcomePage />;
}

/**
 * An administrator's session on the hosted portal, which has nothing for them to open.
 *
 * The office's screens are not in this build, so a signed-in administrator would otherwise be handed
 * the full eleven-section menu with every link pointing at the not-found page - a menu of dead doors
 * in front of the one person who has real work to do elsewhere. This screen says where the work is,
 * and gives back the sign-in they are owed. It is drawn without `AppShell` for the same reason the
 * wall kiosks are: the shell's header is the office's name and rail, and neither belongs on a screen
 * that is telling somebody to go to the laptop.
 *
 * The API is still the boundary. Every read and write this account could make is refused by role, so
 * what is missing here is the office's screens, not any of its authority.
 */
function OfficeOnlyScreen(): ReactNode {
  const { signOut } = useSession();
  const navigate = useNavigate();

  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-10">
      <section className="w-full max-w-md rounded-xl border border-hairline bg-surface p-6 shadow-sm">
        <h1 className="text-lg font-semibold text-ink">The office app runs on the desk</h1>
        <p className="mt-3 text-sm text-ink-muted">
          This address is the student portal. Account management, ID applications, card printing,
          the RFID register, the visitor book and campus monitoring are the administrator&apos;s own
          application, which runs on the office laptop.
        </p>
        <p className="mt-2 text-sm text-ink-muted">
          Nothing about your account is changed by signing in here; the portal simply has no screens
          for this role.
        </p>
        <button
          type="button"
          onClick={() => {
            void signOut();
            navigate('/login');
          }}
          className="mt-5 rounded-md border border-brand-700 px-3 py-1.5 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50"
        >
          Sign out
        </button>
      </section>
    </div>
  );
}

export function App(): ReactNode {
  const { status, user } = useSession();

  if (status === 'signedIn' && user?.role === 'admin') return <OfficeOnlyScreen />;

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<RootScreen />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route
          path="/id-application"
          element={
            <ProtectedRoute role="student">
              <StudentIdApplicationPage />
            </ProtectedRoute>
          }
        />
        {/* The form moved, and a saved address should follow it rather than meet a 404. */}
        <Route path="/application" element={<Navigate to="/id-application" replace />} />
        <Route
          path="/profile"
          element={
            <ProtectedRoute role="student">
              <StudentProfilePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/requests"
          element={
            <ProtectedRoute role="student">
              <StudentRequestsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/campus-log"
          element={
            <ProtectedRoute role="student">
              <StudentCampusLogPage />
            </ProtectedRoute>
          }
        />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </AppShell>
  );
}
