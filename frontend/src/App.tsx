import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { AppShell } from './components/layout/AppShell';
import { ADMIN_ENROLLMENT_PATH, ProtectedRoute } from './components/auth/ProtectedRoute';
import { LoadingPanel } from './components/ui/feedback';
import { homePathFor, useSession } from './features/auth/session';
import {
  GATE_PATH_BY_KEY,
  gateFromPathname,
  type GateDefinition,
} from './features/campus/gate-display';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { RegisterPage } from './pages/RegisterPage';
import { AccountManagementPage } from './pages/admin/AccountManagementPage';
import { AdminAccountsPage } from './pages/admin/AdminAccountsPage';
import { CampusMonitorPage } from './pages/admin/CampusMonitorPage';
import { DashboardPage } from './pages/admin/DashboardPage';
import { EnrollAuthenticatorPage } from './pages/admin/EnrollAuthenticatorPage';
import { ForReleasePage } from './pages/admin/ForReleasePage';
import { ManualApplicationPage } from './pages/admin/ManualApplicationPage';
import { PrintIdPage } from './pages/admin/PrintIdPage';
import { RecentlyDeletedPage } from './pages/admin/RecentlyDeletedPage';
import { ReleasedIdsPage } from './pages/admin/ReleasedIdsPage';
import { ReviewDetailPage } from './pages/admin/ReviewDetailPage';
import { ReviewQueuePage } from './pages/admin/ReviewQueuePage';
import { RfidPage } from './pages/admin/RfidPage';
import { VisitorBookPage } from './pages/admin/VisitorBookPage';
import { GateMonitorPage } from './pages/gate/GateMonitorPage';
import { VisitorKioskPage } from './pages/gate/VisitorKioskPage';
import { VISITOR_KIOSK_PATH, isVisitorKioskPath } from './features/visitors/kiosk-model';
import { StudentCampusLogPage } from './pages/StudentCampusLogPage';
import { StudentIdApplicationPage } from './pages/StudentIdApplicationPage';
import { StudentProfilePage } from './pages/StudentProfilePage';
import { StudentRequestsPage } from './pages/StudentRequestsPage';
import { WelcomePage } from './pages/WelcomePage';

/**
 * Signed out, the root is a landing page. Signed in, it is the screen your role works from,
 * and the redirect uses the same `homePathFor` the route guard redirects to.
 */
function RootScreen(): ReactNode {
  const { status, user } = useSession();

  if (status === 'bootstrapping') return <LoadingPanel label="Loading." />;
  if (user) return <Navigate to={homePathFor(user.role)} replace />;

  return <WelcomePage />;
}

/**
 * The two gate kiosks, and the only screens in this system without the office's chrome.
 *
 * They are answered before `AppShell` rather than inside it because the shell is what they must not
 * have: a header with a signed-in administrator's name in it, the section rail, a sign-out button. A
 * monitor bolted above a door is looked at by whoever is standing there, and everything the shell draws
 * is somebody else's business. `gateFromPathname` is the whole of the routing decision, so a kiosk
 * address cannot acquire nav links by accident later - there is no tree here for them to be added to.
 *
 * What stays is the guard and the read: the page asks the admin-only feed, so it is reachable only to a
 * signed-in administrator's session, and anybody else is sent to sign in with the kiosk address in
 * `next` - which is also how the screen recovers after a night with an expired session.
 */
function GateScreen({ gate }: { gate: GateDefinition }): ReactNode {
  return (
    <Routes>
      <Route
        path={GATE_PATH_BY_KEY[gate.key]}
        element={
          <ProtectedRoute role="admin">
            <GateMonitorPage gate={gate} />
          </ProtectedRoute>
        }
      />
    </Routes>
  );
}

/**
 * The visitor kiosk, chromeless for the same reason the door monitors are - and guarded for the same
 * reason the book is.
 *
 * The address lives under `/gate-display` because it is the third wall screen, but it is not a third
 * gate: it books passes rather than watching them, so it reads nothing and carries the admin guard the
 * booking write needs. A queue stands in front of it under an officer's sign-in, and the visitor who
 * types into it never sees the office's name, rail, or the book's other rows.
 */
function VisitorKioskScreen(): ReactNode {
  return (
    <Routes>
      <Route
        path={VISITOR_KIOSK_PATH}
        element={
          <ProtectedRoute role="admin">
            <VisitorKioskPage />
          </ProtectedRoute>
        }
      />
    </Routes>
  );
}

export function App(): ReactNode {
  const { pathname } = useLocation();
  const gate = gateFromPathname(pathname);

  if (gate !== null) return <GateScreen gate={gate} />;
  if (isVisitorKioskPath(pathname)) return <VisitorKioskScreen />;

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
        {/* The fourth student section: the gate's own ledger about one learner, read the way the campus
            desk reads it. The guard is the whole of the privacy rule on the browser side - the API takes
            the subject from the session, so there is no address that asks for somebody else's day. */}
        <Route
          path="/campus-log"
          element={
            <ProtectedRoute role="student">
              <StudentCampusLogPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin"
          element={
            <ProtectedRoute role="admin">
              <DashboardPage />
            </ProtectedRoute>
          }
        />
        {/* The one administrator address that carries no guard: every other section sends an account with no
            device bound here, so wrapping it the same way would put the key inside the room it opens. The page
            reads the session for itself - signed out it goes to the sign-in form, a student goes home, and an
            account that already has a device goes to the dashboard. */}
        <Route path={ADMIN_ENROLLMENT_PATH} element={<EnrollAuthenticatorPage />} />
        <Route
          path="/admin/accounts"
          element={
            <ProtectedRoute role="admin">
              <AccountManagementPage />
            </ProtectedRoute>
          }
        />
        {/* The card worklist that used to live here was folded into the print desk on 2026-11-24 when
            the Released IDs register took over the closed cards. The path still answers, because a
            bookmark from an earlier demo is the office's, not a broken app. */}
        <Route
          path="/admin/id-requests"
          element={
            <ProtectedRoute role="admin">
              <Navigate to="/admin/print-id" replace />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/print-id"
          element={
            <ProtectedRoute role="admin">
              <PrintIdPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/rfid"
          element={
            <ProtectedRoute role="admin">
              <RfidPage />
            </ProtectedRoute>
          }
        />
        {/* The three sections below carry the office's flow forward - the tray at the counter, the
            register of cards that left it, and the colleagues allowed to sign in - and are named here
            before they do anything. Each refuses a student the same way its neighbours do. */}
        <Route
          path="/admin/for-release"
          element={
            <ProtectedRoute role="admin">
              <ForReleasePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/released"
          element={
            <ProtectedRoute role="admin">
              <ReleasedIdsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/admins"
          element={
            <ProtectedRoute role="admin">
              <AdminAccountsPage />
            </ProtectedRoute>
          }
        />
        {/* The tenth section, and the only one nobody types into: a monitor bolted to the office wall.
            The feed it reads is admin-only in the service as well as behind this guard, because the
            page is a running list of student names and faces. */}
        <Route
          path="/admin/campus-monitor"
          element={
            <ProtectedRoute role="admin">
              <CampusMonitorPage />
            </ProtectedRoute>
          }
        />
        {/* The eleventh section, and the desk the monitor does not have: the book a visitor's pass is
            written into. The guard carries the same weight as the routes above it, because the page
            takes a card out of the register and gives it to somebody who has no account. */}
        <Route
          path="/admin/visitors"
          element={
            <ProtectedRoute role="admin">
              <VisitorBookPage />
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
        <Route
          path="/admin/recently-deleted"
          element={
            <ProtectedRoute role="admin">
              <RecentlyDeletedPage />
            </ProtectedRoute>
          }
        />
        {/* Reached from the ID applications header rather than the rail: it is a way into the same
            queue, not another section of the office. */}
        <Route
          path="/admin/manual-application"
          element={
            <ProtectedRoute role="admin">
              <ManualApplicationPage />
            </ProtectedRoute>
          }
        />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </AppShell>
  );
}
