import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';

import { AppShell } from '../components/layout/AppShell';
import { ADMIN_ENROLLMENT_PATH, ProtectedRoute } from '../components/auth/ProtectedRoute';
import { useSession } from '../features/auth/session';
import {
  GATE_PATH_BY_KEY,
  gateFromPathname,
  type GateDefinition,
} from '../features/campus/gate-display';
import { LoginPage } from '../pages/LoginPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { AccountManagementPage } from '../pages/admin/AccountManagementPage';
import { AdminAccountsPage } from '../pages/admin/AdminAccountsPage';
import { CampusMonitorPage } from '../pages/admin/CampusMonitorPage';
import { DashboardPage } from '../pages/admin/DashboardPage';
import { EnrollAuthenticatorPage } from '../pages/admin/EnrollAuthenticatorPage';
import { ForReleasePage } from '../pages/admin/ForReleasePage';
import { ManualApplicationPage } from '../pages/admin/ManualApplicationPage';
import { PrintIdPage } from '../pages/admin/PrintIdPage';
import { RecentlyDeletedPage } from '../pages/admin/RecentlyDeletedPage';
import { ReleasedIdsPage } from '../pages/admin/ReleasedIdsPage';
import { ReviewDetailPage } from '../pages/admin/ReviewDetailPage';
import { ReviewQueuePage } from '../pages/admin/ReviewQueuePage';
import { RfidPage } from '../pages/admin/RfidPage';
import { VisitorBookPage } from '../pages/admin/VisitorBookPage';
import { GateMonitorPage } from '../pages/gate/GateMonitorPage';
import { VisitorKioskPage } from '../pages/gate/VisitorKioskPage';
import { VISITOR_KIOSK_PATH, isVisitorKioskPath } from '../features/visitors/kiosk-model';

/**
 * The office on its own - the build the hosted administrator is given.
 *
 * The mirror of `root-student.tsx`, and the reason it exists is the same one with the direction reversed.
 * Until now `npm run build:admin` fell through to `root-full.ts` and so shipped the whole application,
 * which made an administrator's host a second public copy of the portal: the sign-up form, a learner's
 * application and the landing page were all reachable on the address that holds the office's authority.
 * This module is what the mode was always meant to select. The split is still a build-time fact rather
 * than a runtime check - the student's five pages and the sign-up form are not imported here, so the
 * bundler never reads them and no address on this host can reach them.
 *
 * Every office address is kept, in the order `App.tsx` writes them: the eleven rail sections, the review
 * detail, the manual application, the retired `/admin/id-requests` door, the authenticator enrollment
 * screen, and the three wall kiosks answered outside the shell. Nothing about a guard, a request or a
 * cookie changes - a student is refused by the API on this host exactly as on any other, and an
 * administrator's session here is the same session the office laptop uses.
 *
 * What is deliberately absent: `WelcomePage`. It is the portal's own front door - it advertises student
 * sign-up, and its setup notes are the developer's, not an office's - so the root of this host goes
 * straight to the sign-in form. `LoginPage` already sends a signed-in account to its own home, so the
 * one screen answers both states honestly.
 */

/**
 * A student on the office host, which has nothing for them to open.
 *
 * The same turn-away `root-student.tsx` gives an administrator, facing the other way, and drawn for the
 * same reason: the office's rail would be a menu of dead doors for somebody whose four sections are on
 * another host. Two addresses reach it - a student's session anywhere on this host, and `/register`,
 * which the shared header and sign-in form still offer as a link they cannot be removed from without
 * editing the portal's chrome. The page itself is not in this bundle, so what a click gets is the
 * sentence, not the form.
 */
function PortalOnlyScreen(): ReactNode {
  const { user, signOut } = useSession();
  const navigate = useNavigate();

  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-10">
      <section className="w-full max-w-md rounded-xl border border-hairline bg-surface p-6 shadow-sm">
        <h1 className="text-lg font-semibold text-ink">Student accounts live on the portal</h1>
        <p className="mt-3 text-sm text-ink-muted">
          This address is the office application: account verification, ID review, card printing,
          the RFID register, the visitor book and campus monitoring. A learner&apos;s sign-up and
          their own application belong to the student portal, which runs somewhere else.
        </p>
        {user ? (
          <>
            <p className="mt-2 text-sm text-ink-muted">
              Nothing about your account is changed by signing in here; this host simply has no
              screens for this role.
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
          </>
        ) : null}
      </section>
    </div>
  );
}

/**
 * The two gate monitors, chromeless here for exactly the reason they are chromeless at the desk.
 *
 * Copied from `App.tsx` rather than imported: the shell is the office's name, rail and sign-out, and a
 * screen bolted above a door shows all three to whoever stands there. `gateFromPathname` remains the
 * whole routing decision, and the guard stays - the feed is admin-only in the service as well.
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

/** The visitor kiosk: the third wall screen, and the one that writes rather than watches. */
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
  const { status, user } = useSession();
  const { pathname } = useLocation();

  // Before any route is read: a student's session on this host is answered by the signpost, not by a
  // redirect into the student pages that are not in this bundle.
  if (status === 'signedIn' && user?.role === 'student') return <PortalOnlyScreen />;

  const gate = gateFromPathname(pathname);

  if (gate !== null) return <GateScreen gate={gate} />;
  if (isVisitorKioskPath(pathname)) return <VisitorKioskScreen />;

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<LoginPage />} />
        <Route path="/login" element={<LoginPage />} />
        {/* Registration stays a door the office's chrome points at, answered by the signpost above: the
            student's form is not in this build, and a typed address should learn that rather than 404. */}
        <Route path="/register" element={<PortalOnlyScreen />} />
        <Route
          path="/admin"
          element={
            <ProtectedRoute role="admin">
              <DashboardPage />
            </ProtectedRoute>
          }
        />
        {/* The one administrator address that carries no guard, for the reason `App.tsx` gives: wrapping it
            would put the key inside the room it opens. */}
        <Route path={ADMIN_ENROLLMENT_PATH} element={<EnrollAuthenticatorPage />} />
        <Route
          path="/admin/accounts"
          element={
            <ProtectedRoute role="admin">
              <AccountManagementPage />
            </ProtectedRoute>
          }
        />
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
        <Route
          path="/admin/campus-monitor"
          element={
            <ProtectedRoute role="admin">
              <CampusMonitorPage />
            </ProtectedRoute>
          }
        />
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
