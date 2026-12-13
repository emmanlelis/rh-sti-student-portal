import { randomUUID } from 'node:crypto';
import type { StudentAccountStatus } from '@rh-sti/shared';

import {
  AuthConflictError,
  SessionAlreadySpentError,
  type AuthRepository,
  type NewSessionInput,
  type RefreshTokenRow,
  type RegisterStudentInput,
  type RegisterStudentResult,
  type TotpBindingOutcome,
} from '../../src/modules/auth/repository.js';
import { NO_PURGE_COUNTS } from '../../src/modules/students/repository.js';
import type {
  AccountDeletionListRow,
  AccountDeletionRecord,
  AccountPurgeCounts,
  AccountPurgeRefusal,
  NewStudentInput,
  StudentAccountRow,
  StudentProfilePatch,
  StudentRow,
  StudentsRepository,
} from '../../src/modules/students/repository.js';
import type { UserRow } from '../../src/modules/users/repository.js';

/**
 * In-memory stand-in for the identity tables.
 *
 * The rotation rules are the reason this exists. Reuse detection, "one live token per
 * family position" and "revoking a family kills that lineage" are behaviours of the
 * service, not of SQL, and they cannot be proven against a database that most
 * development machines here do not have. The fake enforces the same uniqueness the
 * migration declares, so a service that passes here has a real chance of passing there.
 */

/** Mutable on purpose: tests rewind expiry and inspect revocation in place. */
export type FakeSession = {
  id: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedById: string | null;
};

/**
 * A canonical key, for the binding that arrives from a call other than the one under test.
 *
 * Exported because a test that loses the race has to be able to say *whose* key is now on the row - the one
 * it was handed, or the rival's - and a claim that only checks "something is bound" passes on its own write.
 */
export const RIVAL_TOTP_SECRET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function toRow(session: FakeSession): RefreshTokenRow {
  return {
    id: session.id,
    userId: session.userId,
    familyId: session.familyId,
    expiresAt: session.expiresAt,
    revokedAt: session.revokedAt,
  };
}

/** The stand-in for a student's dependent rows, as `purgeAccount` is told about them. */
export type FakePurgePlan = {
  counts?: Partial<AccountPurgeCounts>;
  storageKeys?: readonly string[];
  refusal?: AccountPurgeRefusal | null;
};

function newAccount(
  userId: string,
  student: StudentRow,
  status: StudentAccountStatus = 'pending',
): StudentAccountRow {
  return {
    id: randomUUID(),
    userId,
    studentId: student.id,
    status,
    verifiedBy: null,
    verifiedAt: null,
  };
}

/**
 * `students.applyProfile`: the typed names go in outright, and each optional column takes the typed
 * value only where there is one - a box the form left empty keeps the recorded answer.
 */
function withProfileApplied(student: StudentRow, profile: StudentProfilePatch): StudentRow {
  return {
    ...student,
    firstName: profile.firstName,
    lastName: profile.lastName,
    middleName: profile.middleName ?? student.middleName ?? null,
    dateOfBirth: profile.dateOfBirth ?? student.dateOfBirth ?? null,
    address: profile.address ?? student.address ?? null,
    contactNumber: profile.contactNumber ?? student.contactNumber ?? null,
    // Not boxes the sign-up form has, so not columns a registration may move.
    course: student.course ?? profile.course ?? null,
    yearLevel: student.yearLevel ?? profile.yearLevel ?? null,
    // One object, so one coalesce: the real column trio moves together because the CHECK says it
    // must, and a half-filled contact is not a state this fake may invent.
    emergencyContact: student.emergencyContact ?? profile.emergencyContact ?? null,
  };
}

export class FakeAuthRepository implements AuthRepository {
  readonly users: UserRow[] = [];
  readonly students: StudentRow[] = [];
  readonly accounts: StudentAccountRow[] = [];
  readonly sessions: FakeSession[] = [];

  /**
   * `users.totp_secret`, held beside the row rather than on it.
   *
   * The domain `UserRow` has no such field on purpose - every read that returns one must not be able to
   * serialise a key - and the fake keeps that shape by putting the binding somewhere only
   * `findTotpSecret` can reach. Tests that need to see a binding read `totpEnabled` off the user, which is
   * what the API does.
   */
  readonly totpSecrets = new Map<string, string>();

  /**
   * `students.deleted_at`, held beside the row rather than on it.
   *
   * The domain `StudentRow` has no such column because no read that returns it is meant to see a
   * withdrawn row - `students()` filters in SQL - and the fake keeps that shape. Issuance is the
   * exception: it reads the locked roster row unfiltered and refuses it on purpose, so it needs the
   * withdrawal to exist somewhere the fake can answer from.
   */
  readonly withdrawnStudents = new Map<string, Date>();

  /** Test hook: withdraw a roster row, the state `students.deleted_at` holds. */
  deleteStudent(studentId: string): void {
    this.withdrawnStudents.set(studentId, new Date());
  }

  /** The date the row was withdrawn, or null while the roster still counts it live. */
  deletedAtFor(studentId: string): Date | null {
    return this.withdrawnStudents.get(studentId) ?? null;
  }

  /**
   * The roster row read without the hide - what the issuance join sees.
   *
   * `findIssueCandidate` and `createFirstIssue` reach `students` by join and by lock, and neither
   * filters `deleted_at`: one of them selects the column precisely so the gate can refuse on it. The
   * fake's `findById` filters because the SQL it stands for is built on the hidden-rows-off base query,
   * so the issuance tiers need this accessor to answer "withdrawn" instead of "not found".
   */
  rosterRowFor(studentId: string): StudentRow | null {
    return this.students.find((student) => student.id === studentId) ?? null;
  }

  /**
   * `rfid_assignments` reduced to the one fact the roster list asks about: who holds a card right now.
   *
   * The list's `card=none` filter exists to find students waiting for plastic, and it reads the
   * assignment table only as an existence test on `status = 'assigned'`. Modelling the whole lifecycle
   * here would duplicate the RFID module's fake; a set of student ids is what the query needs.
   */
  readonly liveCardStudents = new Set<string>();

  /** Test hook: give or take the live credential that `card=none` excludes. */
  setLiveCard(studentId: string, hasLiveCard = true): void {
    if (hasLiveCard) this.liveCardStudents.add(studentId);
    else this.liveCardStudents.delete(studentId);
  }

  /** `student_accounts.status` for a student, or null when they have never registered one. */
  accountStatusFor(studentId: string): StudentAccountStatus | null {
    return this.accounts.find((account) => account.studentId === studentId)?.status ?? null;
  }

  /**
   * Test hook: take a verified account back to `pending`, which no route can do.
   *
   * `accountStatusUpdateSchema` offers three statuses and `pending` is not one of them, so the row a
   * migration leaves behind - paperwork approved, judgement reset - is a state a test has to name
   * rather than reach. The three columns move together, as `recordAccountDecision` moves them: the
   * verifier and the moment belong to a verdict that is no longer there.
   */
  unverifyAccount(studentId: string): void {
    const index = this.accounts.findIndex((account) => account.studentId === studentId);
    if (index < 0) {
      throw new Error(`No account row for student ${studentId} to move back to pending.`);
    }
    const account = this.accounts[index]!;
    this.accounts[index] = { ...account, status: 'pending', verifiedBy: null, verifiedAt: null };
  }

  /**
   * What a hard erase finds in the tables this fake does not model.
   *
   * `storageKeys` stands in for the `student_documents` rows themselves, because the erasure's answer
   * is not only a count but the list of files to take off the disk - and `documents` defaults to its
   * length, so a fixture cannot state a number the keys do not support. `refusal` is the one outcome
   * that is not a count: a link running outward from the student (a card or a credential issued later
   * that chains back through their rows) is what the SQL repository looks for and refuses.
   */
  readonly purgePlanByStudent = new Map<string, FakePurgePlan>();

  /** Test hook: name what the student owned, or which link the erasure must refuse. */
  setPurgePlan(studentId: string, plan: FakePurgePlan): void {
    this.purgePlanByStudent.set(studentId, plan);
  }

  /**
   * `account_deletions` as the ledger describes it: the identity only, written before the rows it
   * names disappear.
   */
  readonly deletions: AccountDeletionRecord[] = [];

  /** Recorded so a test can assert the service asked for the write, not only its effect. */
  readonly passwordUpdates: { userId: string; passwordHash: string }[] = [];
  readonly loginTimes: Record<string, Date> = {};

  /** Test hook: make the next rotation lose the race against a concurrent request. */
  simulateConcurrentRotation = false;

  /**
   * Test hook: make the next enrollment find the row already bound by the call that raced it.
   *
   * The real guard is the WHERE clause of the UPDATE, so a loser is a transaction that matched no row; there
   * is no half-written binding to inspect. This flag reaches the same answer without a second connection, and
   * the write it stands in for carries a key the test never sees, which is the point of the constant below.
   */
  simulateConcurrentBinding = false;

  /**
   * Test hook: make the account stop being an administrator at the instant the enrollment writes.
   *
   * The service checks the role before it calls, so the only way the write's own role guard is reachable is a
   * demotion that lands between the two - which is exactly what a second connection does to the real
   * transaction. The check outside the write is a courtesy; the check inside it is the one that holds.
   */
  simulateConcurrentDemotion = false;

  addUser(user: UserRow): UserRow {
    this.users.push(user);
    return user;
  }

  /** Attaches an existing student row to an existing login, as registration would. */
  linkAccount(
    userId: string,
    student: StudentRow,
    status: StudentAccountRow['status'] = 'pending',
  ): StudentAccountRow {
    const account = newAccount(userId, student, status);
    this.accounts.push(account);
    return account;
  }

  liveSessionCount(userId = ''): number {
    return this.sessions.filter(
      (session) => !session.revokedAt && (userId === '' || session.userId === userId),
    ).length;
  }

  /**
   * The same arrays seen through the students repository, so one fixture can stand up
   * an entire app. Writes are not transactional here; no test in this file depends on
   * a rollback, and the fake says so rather than pretending to be PostgreSQL.
   */
  asStudentsRepository(): StudentsRepository {
    // Both views read and write these exact arrays, so a row created through one is
    // visible through the other.
    const {
      students,
      accounts,
      users,
      sessions,
      passwordUpdates,
      purgePlanByStudent,
      deletions,
      withdrawnStudents,
      liveCardStudents,
    } = this;

    /** The one place a roster row is built, so `create` and the counter's claim cannot drift. */
    function insertStudent(input: NewStudentInput): StudentRow {
      const student = studentRow({
        id: randomUUID(),
        studentNumber: input.studentNumber,
        firstName: input.firstName,
        lastName: input.lastName,
        middleName: input.middleName ?? null,
        course: input.course ?? null,
        yearLevel: input.yearLevel ?? null,
        dateOfBirth: input.dateOfBirth ?? null,
        address: input.address ?? null,
        contactNumber: input.contactNumber ?? null,
        emergencyContact: input.emergencyContact ?? null,
      });
      students.push(student);
      return student;
    }

    /** A profile written onto a row that already exists, and the array updated in place. */
    function applyOnto(student: StudentRow, profile: StudentProfilePatch): StudentRow {
      const updated = withProfileApplied(student, profile);
      students[students.indexOf(student)] = updated;
      return updated;
    }

    return {
      /**
       * The two roster reads the SQL builds through `students()`, which filters `deleted_at`.
       *
       * A withdrawn row is therefore invisible here, as it is there: the account detail a hidden
       * student used to open answers 404 rather than rendering a record the roster no longer holds.
       */
      async findById(studentId) {
        if (withdrawnStudents.has(studentId)) return null;
        return students.find((student) => student.id === studentId) ?? null;
      },
      async findByNumber(studentNumber) {
        const row = students.find((student) => student.studentNumber === studentNumber);
        return row && !withdrawnStudents.has(row.id) ? row : null;
      },
      async create(input) {
        return insertStudent(input);
      },
      /**
       * `students.ensureForOffice`: reuse the live row this number holds, create one, or say the
       * number belongs to a withdrawn record.
       *
       * The real repository reaches the third answer through `students_number_unique`, which is not
       * partial and therefore still refuses an insert beside a soft-deleted row, and then finds
       * nothing live when it re-reads. `withdrawnStudents` is this fake's `deleted_at`, so the same
       * three answers are here without the 23505 in the middle. No race hook: a test that wants the
       * lost-race branch is an integration test against PostgreSQL.
       */
      async ensureForOffice(input) {
        const live = students.find(
          (row) => row.studentNumber === input.studentNumber && !withdrawnStudents.has(row.id),
        );
        if (live) return { kind: 'claimed', student: applyOnto(live, input) };

        if (students.some((row) => row.studentNumber === input.studentNumber)) {
          return { kind: 'withdrawn' };
        }
        return { kind: 'created', student: insertStudent(input) };
      },
      /**
       * The typed names written outright, `coalesce(?, col)` for the optional ones: a box that was
       * filled moves the column, a box that was left empty does not. The rules are the whole point of
       * the method, so the fake enforces them too rather than letting a test pass here on a write
       * PostgreSQL would not have made.
       */
      async applyProfile(studentId, profile) {
        const student = students.find((row) => row.id === studentId);
        if (!student) throw new Error('The fake has no such student row.');

        const updated = withProfileApplied(student, profile);
        students[students.indexOf(student)] = updated;
        return updated;
      },
      /**
       * `students.updateEmergencyContact`: the three parts move together, over what was there.
       *
       * The parameter type is the whole enforcement here, and that is the difference worth naming:
       * `applyProfile` above had to re-implement a rule because the fake is allowed to be handed a
       * partial profile, while a half contact cannot be expressed as an `EmergencyContactInput`. The
       * real database still refuses one written past the API; no fake stands in for that check.
       */
      async updateEmergencyContact(studentId, contact) {
        const student = students.find((row) => row.id === studentId);
        if (!student) return null;

        const updated: StudentRow = { ...student, emergencyContact: contact };
        students[students.indexOf(student)] = updated;
        return updated;
      },
      /**
       * `students.updateProfile`: eight roster columns plus the login's email and display name.
       *
       * Both refusals the SQL can raise are reproduced rather than simulated, in the order the
       * transaction reaches them: the account is found before anything is written, so a roster row
       * nobody has registered leaves no half-edit behind, and an email another login already holds
       * answers the way `users_email_unique` does. A service that maps these three kinds correctly
       * here has a real chance of mapping them correctly against PostgreSQL.
       *
       * `lockedIdentity` is honoured the way the SQL honours it - the three verified columns are simply
       * not among the ones assigned - so a fake that let a student's body rename them would pass a
       * suite that the database then refuses. The display name follows the row that survives.
       */
      async updateProfile(patch) {
        const account = accounts.find((row) => row.studentId === patch.studentId);
        if (!account) return { kind: 'no_login' } as const;

        const userIndex = users.findIndex((row) => row.id === account.userId);
        if (userIndex === -1) return { kind: 'no_login' } as const;

        if (users.some((row) => row.email === patch.email && row.id !== account.userId)) {
          return { kind: 'email_taken' } as const;
        }

        const student = students.find((row) => row.id === patch.studentId);
        if (!student) return { kind: 'missing' } as const;

        const updated: StudentRow = {
          ...student,
          middleName: patch.middleName,
          course: patch.course,
          yearLevel: patch.yearLevel,
          address: patch.address,
          contactNumber: patch.contactNumber,
          ...(patch.lockedIdentity
            ? null
            : {
                firstName: patch.firstName,
                lastName: patch.lastName,
                dateOfBirth: patch.dateOfBirth,
              }),
        };
        students[students.indexOf(student)] = updated;
        users[userIndex] = {
          ...users[userIndex]!,
          email: patch.email,
          fullName: patch.lockedIdentity
            ? [updated.firstName, updated.lastName].join(' ')
            : patch.fullName,
        };

        return { kind: 'updated', row: updated };
      },
      /** The avatar moves; the picture it displaced is reported so the caller can delete it. */
      async writeProfilePhoto({ studentId, storageKey, mimeType }) {
        const student = students.find((row) => row.id === studentId);
        if (!student) return { kind: 'missing' } as const;

        const previousKey = student.profilePhoto?.storageKey ?? null;
        const updated: StudentRow = {
          ...student,
          profilePhoto: { storageKey, mimeType, updatedAt: new Date() },
        };
        students[students.indexOf(student)] = updated;
        return { kind: 'written', row: updated, previousKey };
      },
      async clearProfilePhoto(studentId) {
        const student = students.find((row) => row.id === studentId);
        if (!student) return { kind: 'missing' } as const;

        const previousKey = student.profilePhoto?.storageKey ?? null;
        students[students.indexOf(student)] = { ...student, profilePhoto: null };
        return { kind: 'cleared', previousKey };
      },
      /**
       * The joined list the SQL builds: roster row, its account, its login. One-to-one on both
       * sides, so no student appears twice, and a student nobody has signed up as yet appears with
       * nulls instead of disappearing.
       *
       * The base is `students()` over again, withdrawn rows and all: an account the office deleted
       * leaves the roster the moment the click commits, and the shelf rather than this list is where
       * it is still visible.
       */
      async list({ search, accountStatus, card, limit, offset }) {
        const joined = students
          .filter((student) => !withdrawnStudents.has(student.id))
          .map((student) => {
            const account = accounts.find((row) => row.studentId === student.id) ?? null;
            const user = account ? (users.find((row) => row.id === account.userId) ?? null) : null;
            return {
              ...student,
              email: user?.email ?? null,
              isActive: user?.isActive ?? null,
              accountStatus: account?.status ?? null,
            };
          })
          .sort((a, b) => a.studentNumber.localeCompare(b.studentNumber));

        const searched = search
          ? joined.filter(
              (student) =>
                student.studentNumber.includes(search) ||
                `${student.firstName} ${student.lastName}`.includes(search) ||
                (student.email ?? '').includes(search),
            )
          : joined;

        const filtered = accountStatus
          ? searched.filter((student) => student.accountStatus === accountStatus)
          : searched;

        // The same set `total` describes: not-live-card students, then the count, then the page.
        const cardless =
          card === 'none' ? filtered.filter((s) => !liveCardStudents.has(s.id)) : filtered;

        return {
          items: cardless.slice(offset, offset + limit),
          total: cardless.length,
        };
      },
      async accountByUserId(userId) {
        return accounts.find((account) => account.userId === userId) ?? null;
      },
      async accountByStudentId(studentId) {
        return accounts.find((account) => account.studentId === studentId) ?? null;
      },
      async createAccount(userId, studentId) {
        const student = students.find((row) => row.id === studentId);
        if (!student) throw new Error('The fake has no such student row.');

        const account = newAccount(userId, student);
        accounts.push(account);
        return account;
      },
      async recordAccountDecision(accountId, status, administratorId) {
        const index = accounts.findIndex((row) => row.id === accountId);
        if (index === -1) return { account: null, revokedSessions: 0 };

        // The tier-1 refusal the SQL transaction makes: `student_accounts` is read unfiltered, so
        // without this a verdict on a withdrawn student would write `isActive: true` back onto the
        // login and hand a hidden account its sign-in.
        if (withdrawnStudents.has(accounts[index]!.studentId)) {
          return { account: null, revokedSessions: 0 };
        }

        // Same coherence rule the migration's CHECK enforces: only a verification
        // carries a who-and-when, everything else erases them.
        const updated: StudentAccountRow = {
          ...accounts[index]!,
          status,
          verifiedBy: status === 'verified' ? administratorId : null,
          verifiedAt: status === 'verified' ? new Date() : null,
        };
        accounts[index] = updated;

        // The lock the SQL derives in the same transaction: `disabled` is the only status that
        // shuts a login, and any other status opens it again. A fake that only moved the badge
        // would let a test pass on a sign-in PostgreSQL had already refused.
        const userIndex = users.findIndex((row) => row.id === updated.userId);
        if (userIndex !== -1) {
          users[userIndex] = { ...users[userIndex]!, isActive: status !== 'disabled' };
        }

        const revokedSessions =
          status === 'disabled'
            ? revokeAll(sessions.filter((session) => session.userId === updated.userId))
            : 0;

        return { account: updated, revokedSessions };
      },
      async resetStudentPassword(accountId, passwordHash) {
        const account = accounts.find((row) => row.id === accountId);
        if (!account) return null;

        const userIndex = users.findIndex((row) => row.id === account.userId);
        if (userIndex === -1) return null;

        users[userIndex] = { ...users[userIndex]!, passwordHash };
        // The same recorder the auth repository writes to, so a test that wants to assert the
        // service asked for this hash - and not some other one - has one place to read.
        passwordUpdates.push({ userId: account.userId, passwordHash });

        return {
          revokedSessions: revokeAll(sessions.filter((row) => row.userId === account.userId)),
        };
      },
      /**
       * The withdrawal, in the order the SQL transaction takes its locks.
       *
       * No row is removed: the roster entry is marked in `withdrawnStudents` (this fake's
       * `deleted_at`) and the login is switched off, which is what makes the shelf's Restore able to
       * answer. The ledger is still written first, because it is the record the office reads back
       * rather than a report of the update - and a test that asserts the entry exists cannot tell the
       * two paths apart unless both write it in the same place in the sequence.
       *
       * Sessions are revoked, not spliced: `refresh_tokens` keeps its rows in PostgreSQL with
       * `revoked_at` set, and a test that wants to prove the student was signed in when the account
       * went reads them back.
       */
      async deleteAccount({ accountId, studentId, administratorId }) {
        const account = accounts.find((row) => row.id === accountId);
        const student = students.find((row) => row.id === studentId);
        const user = users.find((row) => row.id === account?.userId);
        if (!account || !student || !user) {
          return { outcome: 'missing', sessionsEnded: 0 };
        }
        if (withdrawnStudents.has(studentId)) {
          return { outcome: 'already_deleted', sessionsEnded: 0 };
        }

        const sessionsEnded = revokeAll(sessions.filter((row) => row.userId === user.id));

        deletions.push({
          userId: user.id,
          studentId: student.id,
          email: user.email,
          fullName: user.fullName,
          studentNumber: student.studentNumber,
          accountStatus: account.status,
          deletedBy: administratorId,
          deletedByRole: 'admin',
          // The SQL column carries `DEFAULT now()`; the fake has no defaults, and the read orders by
          // this, so a ledger written here without a moment is a ledger that cannot be listed.
          deletedAt: new Date(),
        });

        withdrawnStudents.set(studentId, new Date());
        users[users.indexOf(user)] = { ...user, isActive: false };

        return { outcome: 'deleted', sessionsEnded };
      },

      /**
       * The inverse: the mark cleared and the login put back as the account's status has it.
       *
       * `is_active` comes from `account.status` and not from what the delete found, for the reason the
       * SQL gives - a restore is the office changing its mind about hiding a student, not about the
       * verdict on them, so a disabled account comes back disabled.
       */
      async restoreAccount({ accountId, studentId }) {
        const account = accounts.find((row) => row.id === accountId);
        const student = students.find((row) => row.id === studentId);
        const user = users.find((row) => row.id === account?.userId);
        if (!account || !student || !user) return { outcome: 'missing' };
        if (!withdrawnStudents.has(studentId)) return { outcome: 'not_deleted' };

        withdrawnStudents.delete(studentId);
        users[users.indexOf(user)] = { ...user, isActive: account.status !== 'disabled' };

        return { outcome: 'restored' };
      },

      /**
       * The erasure, answered from the plan rather than from rows.
       *
       * The real transaction reads seven tables this fake has no stand-in for and deletes them under
       * three per-row tickets; what a service unit test needs from that is the receipt - the counts,
       * the keys to sweep, or the link that made the office stop. Everything the fake *does* model
       * moves the way the withdrawal does not: the ledger first, then the login, the link, the roster
       * row and the sessions all go, which is the whole difference between the two buttons.
       */
      async purgeAccount({ accountId, studentId, administratorId }) {
        const account = accounts.find((row) => row.id === accountId);
        const student = students.find((row) => row.id === studentId);
        const user = users.find((row) => row.id === account?.userId);
        if (!account || !student || !user) return { outcome: 'missing' };

        const plan = purgePlanByStudent.get(studentId);
        const storageKeys = [
          ...(plan?.storageKeys ?? []),
          ...(student.profilePhoto ? [student.profilePhoto.storageKey] : []),
        ];
        const counts: AccountPurgeCounts = {
          ...NO_PURGE_COUNTS,
          documents: (plan?.storageKeys ?? []).length,
          ...plan?.counts,
        };

        if (plan?.refusal) return { outcome: 'refused', which: plan.refusal, counts };

        const sessionsEnded = sessions.filter(
          (row) => row.userId === user.id && !row.revokedAt,
        ).length;

        deletions.push({
          userId: user.id,
          studentId: student.id,
          email: user.email,
          fullName: user.fullName,
          studentNumber: student.studentNumber,
          accountStatus: account.status,
          deletedBy: administratorId,
          deletedByRole: 'admin',
          deletedAt: new Date(),
        });

        users.splice(users.indexOf(user), 1);
        accounts.splice(accounts.indexOf(account), 1);
        students.splice(students.indexOf(student), 1);
        withdrawnStudents.delete(studentId);
        purgePlanByStudent.delete(studentId);
        liveCardStudents.delete(studentId);
        sessions
          .filter((row) => row.userId === user.id)
          .forEach((row) => sessions.splice(sessions.indexOf(row), 1));

        return { outcome: 'purged', counts, sessionsEnded, storageKeys };
      },

      /**
       * The ledger, newest first, with the actor resolved against the logins that remain.
       *
       * `id` is minted here rather than stored: the fake's `AccountDeletionRecord` has no such field
       * and the write path never supplies one, so minting it at read time keeps the ledger's real
       * shape - an identity the writer does not choose - without pretending the deletion carries it.
       *
       * The name lookup is a `find`, not a map built at construction, because this runs after a purge
       * has already spliced rows out of `users`. That is also what makes the null reachable: delete
       * the administrator who signed a deletion and this answers the way the LEFT JOIN does on
       * PostgreSQL once `ON DELETE SET NULL` has fired.
       *
       * The two filters are the SQL read's two `NOT EXISTS` clauses: an entry whose roster row came
       * back off the shelf, and only the newest entry for a student deleted twice. `restorable` is the
       * third question - a row from before the soft delete names a student no longer on any table,
       * and the shelf shows that as history with nothing to click.
       */
      async deletedAccounts({ limit, offset }) {
        const newest = new Map<string, AccountDeletionRecord>();
        for (const row of deletions) {
          const held = newest.get(row.studentId);
          if (!held || row.deletedAt.getTime() > held.deletedAt.getTime()) {
            newest.set(row.studentId, row);
          }
        }

        const onShelf = [...newest.values()]
          .filter((row) => {
            const index = students.findIndex((student) => student.id === row.studentId);
            return index === -1 || withdrawnStudents.has(row.studentId);
          })
          .sort((a, b) => b.deletedAt.getTime() - a.deletedAt.getTime());

        return {
          items: onShelf.slice(offset, offset + limit).map((row): AccountDeletionListRow => ({
            id: randomUUID(),
            userId: row.userId,
            studentId: row.studentId,
            email: row.email,
            fullName: row.fullName,
            studentNumber: row.studentNumber,
            accountStatus: row.accountStatus,
            deletedBy: row.deletedBy,
            deletedByRole: row.deletedByRole,
            deletedAt: row.deletedAt,
            deletedByFullName: users.find((user) => user.id === row.deletedBy)?.fullName ?? null,
            restorable:
              students.some((student) => student.id === row.studentId) &&
              withdrawnStudents.has(row.studentId),
          })),
          total: onShelf.length,
        };
      },
    };
  }

  async findUserByEmail(email: string): Promise<UserRow | null> {
    const needle = email.toLowerCase();
    return this.users.find((user) => user.email === needle) ?? null;
  }

  /**
   * The student-number door, walked the way the repository walks it: roster row, then link,
   * then login. A withdrawn row is skipped because `students.findByNumber` filters
   * `deleted_at` in SQL, and a roster number nobody has registered answers null - which is
   * the unlinked case, not an error.
   */
  async findUserByStudentNumber(studentNumber: string): Promise<UserRow | null> {
    const student = this.students.find(
      (row) => row.studentNumber === studentNumber && !this.withdrawnStudents.has(row.id),
    );
    if (!student) return null;

    const account = this.accounts.find((row) => row.studentId === student.id);
    if (!account) return null;

    return this.users.find((user) => user.id === account.userId) ?? null;
  }

  async findUserById(userId: string): Promise<UserRow | null> {
    return this.users.find((user) => user.id === userId) ?? null;
  }

  async findStudentByUserId(userId: string): Promise<StudentRow | null> {
    const account = await this.findAccountByUserId(userId);
    if (!account) return null;
    return this.students.find((student) => student.id === account.studentId) ?? null;
  }

  async findAccountByUserId(userId: string): Promise<StudentAccountRow | null> {
    return this.accounts.find((account) => account.userId === userId) ?? null;
  }

  async registerStudent(input: RegisterStudentInput): Promise<RegisterStudentResult> {
    const email = input.email.toLowerCase();
    if (this.users.some((user) => user.email === email)) {
      throw new AuthConflictError('email');
    }

    const existing = this.students.find((row) => row.studentNumber === input.student.studentNumber);
    if (existing && this.accounts.some((account) => account.studentId === existing.id)) {
      throw new AuthConflictError('studentNumber');
    }

    let student: StudentRow;
    if (existing) {
      // Same rule the repository enforces in one UPDATE: the typed names go in outright, and an
      // optional column takes the typed answer only where there is one.
      student = withProfileApplied(existing, input.student);
      this.students[this.students.indexOf(existing)] = student;
    } else {
      student = studentRow({
        id: randomUUID(),
        studentNumber: input.student.studentNumber,
        firstName: input.student.firstName,
        lastName: input.student.lastName,
        middleName: input.student.middleName,
        // No course and no year level: sign-up stopped asking, so a created row holds the nulls
        // `studentRow` defaults to, exactly as an unenriched import row does.
        dateOfBirth: input.student.dateOfBirth ?? null,
        address: input.student.address,
        contactNumber: input.student.contactNumber,
        emergencyContact: input.student.emergencyContact ?? null,
      });
      this.students.push(student);
    }

    const user = this.addUser({
      id: randomUUID(),
      email,
      passwordHash: input.passwordHash,
      role: 'student',
      isMasterAdmin: false,
      fullName: input.fullName,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date(),
      // Registration cannot bind a device: `users_totp_admin_only` is the schema's word for it.
      totpEnabled: false,
    });

    const account = this.linkAccount(user.id, student);
    return { user, student, account };
  }

  async setPasswordHash(userId: string, passwordHash: string): Promise<void> {
    this.passwordUpdates.push({ userId, passwordHash });
    const index = this.users.findIndex((user) => user.id === userId);
    if (index !== -1) this.users[index] = { ...this.users[index]!, passwordHash };
  }

  async recordSuccessfulLogin(userId: string): Promise<void> {
    this.loginTimes[userId] = new Date();
  }

  async findTotpSecret(userId: string): Promise<string | null> {
    return this.totpSecrets.get(userId) ?? null;
  }

  /**
   * The guarded binding, with the sessions it costs.
   *
   * The three rules the SQL enforces are enforced here rather than waved through, because the service's guard
   * for them is the check this fake exists to catch the absence of: a bind onto a student row, a bind onto a
   * row that already has a device, and the revocation of every session the account holds - all of them inside
   * one write, since that is what the real repository does inside one transaction.
   *
   * The real guard is `UPDATE users ... WHERE totp_enabled_at IS NULL`, which cannot report a partial state:
   * either both tables moved or neither did. So when this returns a refusal, it has touched nothing, and a test
   * that finds a session revoked beside an `already_bound` answer is looking at a bug the fake would have to
   * have invented.
   */
  async bindTotpAndRevokeSessions(userId: string, secret: string): Promise<TotpBindingOutcome> {
    // One-shot each, so the caller can make the follow-up enrollment succeed afterwards and prove the account is
    // not stuck: each rival is this fake standing in for the other transaction that reached the row first.
    if (this.simulateConcurrentBinding) {
      this.simulateConcurrentBinding = false;
      this.bindByRival(userId);
    }
    if (this.simulateConcurrentDemotion) {
      this.simulateConcurrentDemotion = false;
      this.demoteByRival(userId);
    }

    const index = this.users.findIndex((user) => user.id === userId);
    const user = index === -1 ? undefined : this.users[index];

    // `users_totp_admin_only`, and the `deleted_at IS NULL` the base query adds: neither row may be bound, and
    // the service's answer for both is the sentence it uses for a caller who is not an administrator.
    if (!user || user.role !== 'admin') return { kind: 'not_an_administrator' };
    if (user.totpEnabled) return { kind: 'already_bound' };

    this.totpSecrets.set(userId, secret);
    this.users[index] = { ...user, totpEnabled: true };

    return {
      kind: 'bound',
      revokedSessions: revokeAll(this.sessions.filter((session) => session.userId === userId)),
    };
  }

  /** An authenticator arriving from somewhere other than the call under test: the winner of the race. */
  bindByRival(userId: string): void {
    const index = this.users.findIndex((user) => user.id === userId);
    const user = index === -1 ? undefined : this.users[index];
    if (!user || user.role !== 'admin') {
      throw new Error(`There is no administrator login ${userId} for a rival to bind.`);
    }

    this.totpSecrets.set(userId, RIVAL_TOTP_SECRET);
    this.users[index] = { ...user, totpEnabled: true };
  }

  /** The other transaction in the suite: an office that moved this login off the administrator role. */
  demoteByRival(userId: string): void {
    const index = this.users.findIndex((user) => user.id === userId);
    const user = index === -1 ? undefined : this.users[index];
    if (!user || user.role !== 'admin') {
      throw new Error(`There is no administrator login ${userId} to demote.`);
    }

    this.users[index] = { ...user, role: 'student' };
  }

  async clearTotp(userId: string): Promise<void> {
    const index = this.users.findIndex((user) => user.id === userId);
    const user = index === -1 ? undefined : this.users[index];

    this.totpSecrets.delete(userId);
    if (user) this.users[index] = { ...user, totpEnabled: false };
  }

  async insertSession(input: NewSessionInput): Promise<void> {
    this.sessions.push({
      id: randomUUID(),
      userId: input.userId,
      familyId: input.familyId,
      expiresAt: input.expiresAt,
      revokedAt: null,
      tokenHash: input.tokenHash,
      replacedById: null,
    });
  }

  async rotateSession(previousSessionId: string, input: NewSessionInput): Promise<void> {
    const previous = this.sessions.find((session) => session.id === previousSessionId);

    // Mirrors the real transaction: the UPDATE is guarded by `revoked_at IS NULL`, so a
    // token that is already spent - or a caller that lost the race - issues nothing.
    if (!previous || previous.revokedAt || this.simulateConcurrentRotation) {
      throw new SessionAlreadySpentError();
    }

    const next: FakeSession = {
      id: randomUUID(),
      userId: input.userId,
      familyId: input.familyId,
      expiresAt: input.expiresAt,
      revokedAt: null,
      tokenHash: input.tokenHash,
      replacedById: null,
    };

    this.sessions.push(next);
    previous.revokedAt = new Date();
    previous.replacedById = next.id;
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RefreshTokenRow | null> {
    const found = this.sessions.find((session) => session.tokenHash === tokenHash);
    return found ? toRow(found) : null;
  }

  async revokeSession(sessionId: string): Promise<void> {
    const session = this.sessions.find((row) => row.id === sessionId);
    if (session && !session.revokedAt) session.revokedAt = new Date();
  }

  async revokeSessionFamily(familyId: string): Promise<number> {
    return revokeAll(this.sessions.filter((session) => session.familyId === familyId));
  }

  async revokeAllSessions(userId: string): Promise<number> {
    return revokeAll(this.sessions.filter((session) => session.userId === userId));
  }
}

function revokeAll(sessions: readonly FakeSession[]): number {
  let count = 0;
  for (const session of sessions) {
    if (!session.revokedAt) {
      session.revokedAt = new Date();
      count += 1;
    }
  }
  return count;
}

export function userRow(overrides: Partial<UserRow> & { id: string; email: string }): UserRow {
  return {
    // Real argon2 digests are produced by the tests that care about verification; the
    // placeholder only has to be non-blank for the rows nobody logs into.
    passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$placeholder',
    role: 'student',
    isMasterAdmin: false,
    fullName: 'Test Student',
    isActive: true,
    lastLoginAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    totpEnabled: false,
    ...overrides,
  };
}

export function studentRow(
  overrides: Partial<StudentRow> & {
    id: string;
    studentNumber: string;
    firstName: string;
    lastName: string;
  },
): StudentRow {
  return {
    middleName: null,
    course: null,
    gradeLevel: null,
    yearLevel: null,
    address: null,
    contactNumber: null,
    emergencyContact: null,
    schoolEmail: null,
    dateOfBirth: null,
    sex: null,
    profilePhoto: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}
