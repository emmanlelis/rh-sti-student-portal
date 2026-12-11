import type { EmergencyContact, SexValue, StudentAccountStatus } from '@rh-sti/shared';

/** The admin roster list and the verification decision, as the API returns and accepts them. */

export type WireAccountItem = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  /** Null when the roster row has no login yet, because nobody has registered against it. */
  readonly email: string | null;
  /** Null for the same reason: a row with no login is neither active nor disabled. */
  readonly isActive: boolean | null;
  readonly accountStatus: StudentAccountStatus | null;
  /**
   * The picture the student set for their own account, or null.
   *
   * Not the photograph an ID card is printed from, and not the bytes: `contentPath` is an API path
   * the authorized read walks with a bearer token.
   */
  readonly profilePhoto: WireProfilePhoto | null;
  readonly createdAt: string;
};

export type WireAccountList = {
  readonly items: readonly WireAccountItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** What `PATCH /students/:id/account` answers with: the record, and the decision just made. */
export type WireAccountRecord = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly account: {
    readonly id: string;
    readonly status: StudentAccountStatus;
    readonly verifiedAt: string | null;
  } | null;
};

/**
 * What `POST /students/:id/reset-password` answers with.
 *
 * A count and nothing else: the response deliberately carries no session and no trace of the
 * secret, because the person who typed it is not the person who will sign in with it.
 */
export type WirePasswordResetResult = {
  readonly revokedSessions: number;
};

/**
 * What `DELETE /students/:id/purge` answers with.
 *
 * One number per table, not a total, for the reason the route gives: the office reads this after the rows
 * are gone and cannot check it itself, so `cards: 2` is a claim that can be weighed against what they know
 * of the student where `records: 41` cannot. The photograph and document bytes are counted by the row that
 * named them - `documents` and, for the picture on the profile, the row in `student_documents`' neighbour
 * column - and a refusal arrives as an ordinary error instead of this shape.
 */
export type WireAccountPurgeResult = {
  readonly purged: true;
  readonly sessionsEnded: number;
  readonly applications: number;
  readonly documents: number;
  readonly statusHistory: number;
  readonly cards: number;
  readonly printEvents: number;
  readonly replacementRequests: number;
  readonly rfidCards: number;
  readonly rfidAssignments: number;
  readonly visits: number;
  readonly gateEvents: number;
};

/**
 * One entry of the deletion ledger, as `GET /account-deletions` returns it.
 *
 * What the ledger *recorded*, not what the account is: the name, number and email are the values the
 * row held when the account was withdrawn, and `accountStatus` is the status it had at that moment.
 * `deletedByFullName` is null when the administrator who ordered the deletion has since left the
 * school - the deletion stands and their name does not.
 *
 * The row's own `id` is the only stable key here. The ids the ledger names are dangling by design,
 * and a student who re-registers under the same number repeats `studentId`, so two rows of one
 * person's history would collide on anything taken from the account.
 *
 * `studentId` and `restorable` arrived with the soft delete on 2026-11-30. The shelf's two buttons act
 * on the student's row, not on the ledger entry, so the id has to travel with it; `restorable` is the
 * server's answer to "is there a row left to bring back", and a pre-2026-11-30 entry - or one whose
 * erasure has since been carried out - says no. The client cannot derive it: the roster read hides a
 * withdrawn student, which is the very fact the flag reports.
 */
export type WireDeletedAccountItem = {
  readonly id: string;
  readonly studentId: string;
  readonly fullName: string;
  readonly studentNumber: string;
  readonly email: string;
  readonly accountStatus: StudentAccountStatus;
  readonly deletedByFullName: string | null;
  readonly deletedAt: string;
  readonly restorable: boolean;
};

export type WireDeletedAccountList = {
  readonly items: readonly WireDeletedAccountItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** The picture the student chose for their account. Not the photograph a card is printed from. */
export type WireProfilePhoto = {
  readonly mimeType: string;
  readonly updatedAt: string;
  /** An API path that re-runs the ownership check, never a URL an `<img src>` may reach. */
  readonly contentPath: string;
};

/**
 * One student's official record, as `GET /students/:studentId` returns it.
 *
 * The roster row rather than the application snapshot: this is what the school holds, including for a
 * student who never registered and never asked for anything, which is the case the print desk has to
 * be able to read. Dates cross the wire as ISO strings, as everywhere else in these types.
 */
export type WireStudentRecord = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly gradeLevel: string | null;
  readonly yearLevel: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
  readonly emergencyContact: EmergencyContact;
  readonly schoolEmail: string | null;
  readonly dateOfBirth: string | null;
  readonly sex: SexValue | null;
  readonly profilePhoto: WireProfilePhoto | null;
  readonly createdAt: string;
  readonly account: {
    readonly id: string;
    readonly status: StudentAccountStatus;
    readonly verifiedAt: string | null;
  } | null;
};
