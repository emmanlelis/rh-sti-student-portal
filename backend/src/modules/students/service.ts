import { randomUUID } from 'node:crypto';

import type {
  EmergencyContact,
  EmergencyContactInput,
  SexValue,
  StudentAccountStatus,
} from '@rh-sti/shared';

import { conflict, ERROR_CODES, NotFoundError, AppError } from '../../http/errors.js';
import { logger } from '../../config/logger.js';
import { validateImage } from '../documents/image-validation.js';
import { profilePhotoStorageKey } from '../../services/storage/index.js';
import {
  StorageObjectMissingError,
  type StorageProvider,
} from '../../services/storage/provider.js';
import { hashPassword } from '../auth/password.js';
import type {
  AccountDeletionListRow,
  AccountPurgeCounts,
  StudentAccountRow,
  StudentListRow,
  StudentRow,
  StudentsRepository,
} from './repository.js';
import type { DeletedAccountListQuery, StudentListQuery, UpdateProfileForm } from './schemas.js';

/**
 * Reading the roster and confirming that a self-registered account really belongs to
 * the student number it claims.
 *
 * Nobody creates student records here. Manual registration and editing arrive with
 * Phase 2's record-management screens; this surface exists so an administrator can
 * find a pending account and verify it, which is the gate every later phase depends on.
 */

export type StudentSummary = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly gradeLevel: string | null;
  readonly yearLevel: string | null;
};

/**
 * The account's avatar, as the record describes it.
 *
 * No storage key. What the browser needs is a path that re-runs the ownership check and a type to
 * decode by; what would break if it had the key is the promise that a bearer token is the only thing
 * standing between a student's photograph and anybody who has a URL.
 */
export type ProfilePhotoView = {
  readonly mimeType: string;
  readonly updatedAt: Date;
  readonly contentPath: string;
};

/**
 * What Delete forever answers with: the counts, and the fact that the account is gone.
 *
 * The name and the email are absent on purpose. The erasure destroys the person's rows and keeps one
 * ledger line; echoing back the identity the caller already had would be a copy of data the office
 * asked to have destroyed, which is the same reason the delete route answers with no body at all.
 */
export type AccountPurgeView = AccountPurgeCounts & {
  readonly purged: true;
  readonly sessionsEnded: number;
};

/** One read of the volume, in the shape a response needs. */
export type ProfilePhotoContent = {
  readonly body: Buffer;
  readonly mimeType: string;
  readonly fileName: string;
};

/** The full record: only ever returned to its own student or to an administrator. */
export type StudentRecord = StudentSummary & {
  readonly address: string | null;
  readonly contactNumber: string | null;
  /**
   * Who to call if the student cannot be reached - the number the school holds.
   *
   * On the record and not on the summary, because the summary is what a roster row is: an
   * administrator reads a contact when they have decided to open one student, and never while they
   * are paging through a list of them. Null for an account opened before the field was asked for.
   */
  readonly emergencyContact: EmergencyContact;
  readonly schoolEmail: string | null;
  readonly dateOfBirth: string | null;
  readonly sex: SexValue | null;
  /** The picture the student chose for their account, or null. Not the photograph on the card. */
  readonly profilePhoto: ProfilePhotoView | null;
  readonly createdAt: Date;
  readonly account: StudentAccountView | null;
};

export type StudentAccountView = {
  readonly id: string;
  readonly status: StudentAccountStatus;
  readonly verifiedAt: Date | null;
};

/**
 * One row of the admin roster: the summary an administrator reads, plus the state of the login
 * attached to it.
 *
 * All three are nullable because a roster row can exist before anyone signs up as it - the office
 * types the class list in first - and the honest answer for that student is nulls, not a row the
 * list drops. `isActive` is the login lock, which is a different question from `accountStatus` and
 * is shown beside it rather than merged into it: only `is_active` decides whether a password works.
 */
export type StudentListItem = StudentSummary & {
  readonly email: string | null;
  readonly isActive: boolean | null;
  readonly accountStatus: StudentAccountStatus | null;
  /**
   * The student's own picture, so a roster row can show a face without a second read per row.
   *
   * The same `ProfilePhotoView` the record answers with, and for the same reasons: a path that
   * re-runs the access check, never a storage key. Twenty rows of a page is twenty picture fetches,
   * which is why the client keeps them behind one cache keyed by that path.
   */
  readonly profilePhoto: ProfilePhotoView | null;
  readonly createdAt: Date;
};

export type StudentListResult = {
  readonly items: readonly StudentListItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/**
 * One account the office withdrew, as the ledger still describes it.
 *
 * `userId` is absent on purpose. It names a login the shelf cannot act on - there is no route under a
 * user id here - and handing it out would invite a client to build an action on a row it cannot reach.
 *
 * `studentId` is present since 2026-11-30 because the shelf now has two acts that need it. Deletion
 * stopped being the destruction of a row and became the hiding of one, so the id on the ledger is no
 * longer a dangling pointer for most entries: it is the roster row sitting withdrawn on the table, and
 * Restore and Delete forever are both addressed to it.
 *
 * `restorable` is the column that says which of the two worlds the entry comes from. Rows written
 * before the soft delete named rows that are physically gone, and the shelf shows those as history with
 * nothing to click; a row written after it names a row that can be brought back.
 */
export type DeletedAccountItem = {
  readonly id: string;
  readonly studentId: string;
  readonly fullName: string;
  readonly studentNumber: string;
  readonly email: string;
  readonly accountStatus: StudentAccountStatus;
  readonly deletedByFullName: string | null;
  readonly deletedAt: Date;
  readonly restorable: boolean;
};

export type DeletedAccountListResult = {
  readonly items: readonly DeletedAccountItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type StudentsService = {
  list(query: StudentListQuery): Promise<StudentListResult>;
  record(studentId: string): Promise<StudentRecord>;
  studentIdOfUser(userId: string): Promise<string | null>;
  recordAccountDecision(
    studentId: string,
    status: StudentAccountStatus,
    administratorId: string,
  ): Promise<StudentRecord>;
  resetStudentPassword(
    studentId: string,
    password: string,
    administratorId: string,
  ): Promise<{ revokedSessions: number }>;
  /**
   * Replace the emergency contact on the account, and hand back the record as it now reads.
   *
   * Nothing else moves: no status, no verdict, no application. The contact is a detail of who the
   * student is, and the decision of whether that student may have a card is made elsewhere.
   */
  updateEmergencyContact(
    studentId: string,
    contact: EmergencyContactInput,
    actorUserId: string,
  ): Promise<StudentRecord>;
  /**
   * The whole profile, restated: the three name parts, the login and the four details.
   *
   * One call, one transaction, and the record as the database now holds it - so the form that asked
   * can render what was stored rather than what was typed.
   */
  updateProfile(
    studentId: string,
    form: UpdateProfileForm,
    actorUserId: string,
  ): Promise<StudentRecord>;
  /** The avatar a student chose. Replaces any picture already on the account. */
  uploadProfilePhoto(studentId: string, bytes: Buffer, actorUserId: string): Promise<StudentRecord>;
  /** Take the avatar away. A student with no picture is a successful no-op, not an error. */
  removeProfilePhoto(studentId: string, actorUserId: string): Promise<StudentRecord>;
  /** The bytes behind the record's `profilePhoto.contentPath`, for the route that streams them. */
  profilePhotoContent(studentId: string): Promise<ProfilePhotoContent>;
  /**
   * Withdraw an account: off the roster, out of the sign-in, onto the Recently Deleted shelf.
   *
   * Nothing is destroyed and nothing is refused for what the student has on file, so the answer is the
   * one number the office cannot recover afterwards - how many live sessions the click ended.
   */
  deleteAccount(studentId: string, administratorId: string): Promise<{ sessionsEnded: number }>;
  /**
   * Bring a withdrawn account back, and say whether there was anything to bring back.
   *
   * Resolves for the account now on the roster; a student who is not withdrawn is a conflict rather
   * than a silent success, because the shelf that offered the button was describing a state that has
   * since moved.
   */
  restoreAccount(studentId: string, administratorId: string): Promise<{ restored: true }>;
  /**
   * Destroy an account and every record the student owns, whatever is on file.
   *
   * The answer counts what went, because the office cannot check it afterwards: the rows it would
   * have counted are the rows that were destroyed.
   */
  purgeAccount(studentId: string, administratorId: string): Promise<AccountPurgeView>;
  /**
   * Read the deletion ledger back: the accounts withdrawn, newest removal first.
   *
   * The only way a deleted account can be spoken of afterwards. It is admin-only for the same
   * reason the delete route is, and it answers for an account that is hidden from the roster rather
   * than one the office cannot find.
   */
  deletedAccounts(query: DeletedAccountListQuery): Promise<DeletedAccountListResult>;
};

function toSummary(row: StudentRow): StudentSummary {
  return {
    id: row.id,
    studentNumber: row.studentNumber,
    firstName: row.firstName,
    middleName: row.middleName,
    lastName: row.lastName,
    course: row.course,
    gradeLevel: row.gradeLevel,
    yearLevel: row.yearLevel,
  };
}

function toAccountView(account: StudentAccountRow | null): StudentAccountView | null {
  if (!account) return null;
  return { id: account.id, status: account.status, verifiedAt: account.verifiedAt };
}

/**
 * The avatar as every read that joins `students` describes it.
 *
 * One function because the record, the roster list and the review queue must answer the same path for
 * the same picture: two copies of the template is a future where one screen points at the bytes and
 * the other 404s.
 */
export function toProfilePhotoView(
  row: Pick<StudentRow, 'id' | 'profilePhoto'>,
): ProfilePhotoView | null {
  if (!row.profilePhoto) return null;

  return {
    mimeType: row.profilePhoto.mimeType,
    updatedAt: row.profilePhoto.updatedAt,
    contentPath: `/api/v1/students/${row.id}/profile-photo/content`,
  };
}

function toListItem(row: StudentListRow): StudentListItem {
  return {
    ...toSummary(row),
    email: row.email,
    isActive: row.isActive,
    accountStatus: row.accountStatus,
    profilePhoto: toProfilePhotoView(row),
    createdAt: row.createdAt,
  };
}

/**
 * The ledger row minus the pointer the shelf cannot use, plus what its two buttons need.
 *
 * `deletedByRole` is not mapped because it cannot carry information the reader does not already
 * have: the table's CHECK admits one value, and the route that writes it sits behind
 * `requireRole('admin')`. The name is nullable and the screen has to say "administrator gone" for
 * the null rather than render a blank where a person's name belongs.
 */
function toDeletedItem(row: AccountDeletionListRow): DeletedAccountItem {
  return {
    id: row.id,
    studentId: row.studentId,
    fullName: row.fullName,
    studentNumber: row.studentNumber,
    email: row.email,
    accountStatus: row.accountStatus,
    deletedByFullName: row.deletedByFullName,
    deletedAt: row.deletedAt,
    restorable: row.restorable,
  };
}

export type StudentsServiceDependencies = {
  readonly repository: StudentsRepository;
  /**
   * The volume the avatars live on.
   *
   * The roster service is not usually a storage caller, and this is the reason it is one here: the
   * picture belongs to the account, so the module that owns the account owns its bytes too. Handing
   * the same provider the documents module uses is what keeps a future move to object storage a
   * one-file change rather than two.
   */
  readonly storage: StorageProvider;
};

export function createStudentsService(deps: StudentsServiceDependencies): StudentsService {
  const { repository, storage } = deps;

  /**
   * The compensating delete, for the bytes that got to the volume before the row refused them.
   *
   * It swallows its own failure and logs the key, because an object nothing points at is unreachable
   * through the API and the orphan sweep is the backstop - while a student whose upload was refused
   * must not be shown a server error caused by the cleanup meant to spare them one.
   */
  async function removeStoredFile(storageKey: string): Promise<void> {
    await storage.delete(storageKey).catch((cleanupError: unknown) => {
      logger.error(
        { storageKey, err: cleanupError },
        'Could not delete an orphaned profile photo after the row failed.',
      );
    });
  }

  /** The old picture, deleted only once the row has stopped pointing at it. */
  async function releasePrevious(previousKey: string | null): Promise<void> {
    if (previousKey !== null) await removeStoredFile(previousKey);
  }

  async function recordOrThrow(studentId: string): Promise<StudentRecord> {
    const row = await repository.findById(studentId);
    if (!row) throw new NotFoundError('Student');

    const account = await repository.accountByStudentId(studentId);

    return {
      ...toSummary(row),
      address: row.address,
      contactNumber: row.contactNumber,
      emergencyContact: row.emergencyContact,
      schoolEmail: row.schoolEmail,
      dateOfBirth: row.dateOfBirth,
      sex: row.sex,
      profilePhoto: toProfilePhotoView(row),
      createdAt: row.createdAt,
      account: toAccountView(account),
    };
  }

  return {
    async list(query) {
      const offset = (query.page - 1) * query.perPage;
      const { items, total } = await repository.list({
        search: query.search,
        accountStatus: query.accountStatus,
        card: query.card,
        limit: query.perPage,
        offset,
      });

      return {
        items: items.map(toListItem),
        page: query.page,
        perPage: query.perPage,
        total,
        totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
      };
    },

    record: recordOrThrow,

    async studentIdOfUser(userId) {
      const account = await repository.accountByUserId(userId);
      return account?.studentId ?? null;
    },

    async recordAccountDecision(studentId, status, administratorId) {
      const account = await repository.accountByStudentId(studentId);
      if (!account) throw new NotFoundError('Student account');

      const { revokedSessions } = await repository.recordAccountDecision(
        account.id,
        status,
        administratorId,
      );

      // The Phase 6 audit table becomes the system of record for this; the log line is what makes
      // the action traceable until then. It is written after the transaction, because a decision
      // that rolled back must not appear in the trail as a decision that happened - and the two
      // fields the trail cannot otherwise recover are recorded here: whether the login went shut,
      // and how many sign-ins the office ended by doing it.
      logger.info(
        {
          action: 'student_account.decision',
          studentId,
          accountId: account.id,
          from: account.status,
          to: status,
          accessLocked: status === 'disabled',
          revokedSessions,
          administratorId,
        },
        'Student account decision recorded.',
      );

      return recordOrThrow(studentId);
    },

    async resetStudentPassword(studentId, password, administratorId) {
      const account = await repository.accountByStudentId(studentId);
      if (!account) throw new NotFoundError('Student account');

      // Hashed out here, before the transaction opens: argon2 is meant to be slow, and a slow
      // function inside a lock is a lock the next request waits on. The plain secret exists only
      // in these three lines - it is never returned, never logged, and never stored.
      const passwordHash = await hashPassword(password);
      const revoked = await repository.resetStudentPassword(account.id, passwordHash);
      if (!revoked) throw new NotFoundError('Student account');

      // The who-and-when of a secret change is exactly what the audit table will not recover,
      // because no audit row writes a password. `revokedSessions` is the other half: it is the
      // number that says whether the student was signed in somewhere when the office changed the
      // key to their account.
      logger.info(
        {
          action: 'student_password.reset',
          studentId,
          accountId: account.id,
          userId: account.userId,
          revokedSessions: revoked.revokedSessions,
          administratorId,
        },
        'Student password reset by an administrator.',
      );

      return { revokedSessions: revoked.revokedSessions };
    },

    /**
     * The number the school holds for this student, corrected by the person who knows it.
     *
     * The whole method is one write and one re-read, because there is nothing here to decide: the
     * schema has already refused a contact with a part missing, and the CHECK refuses one the
     * schema let through, so no combination reaching this function can leave a half contact on the
     * row. `recordOrThrow` afterwards rather than a projection of the values just typed, so what the
     * caller sees is what the database holds - including for the legacy account whose blank contact
     * this is the first answer to.
     *
     * The log carries who changed it and when, and no part of the contact itself. A name, a
     * relationship and a phone number are somebody's family, and an operator reading a log line has
     * no need of them.
     */
    async updateEmergencyContact(studentId, contact, actorUserId) {
      const row = await repository.updateEmergencyContact(studentId, contact);
      if (!row) throw new NotFoundError('Student');

      logger.info(
        {
          action: 'student.emergency_contact.update',
          studentId,
          actorUserId,
        },
        'Emergency contact updated on a student record.',
      );

      return recordOrThrow(studentId);
    },

    /**
     * The profile as the student now states it.
     *
     * The record is re-read afterwards rather than assembled from the body, for the same reason the
     * contact above does it: what the form renders then cannot be a claim about the write, only the
     * database's own answer. It is also what shows a student who cleared their address that the
     * address is now empty, in the same words every other screen uses for a blank.
     *
     * `email_taken` is the one outcome the schema could not have predicted, and it is deliberately
     * the same sentence and the same code sign-up gives: an address belongs to a person, and the
     * student who is refused needs to know that somebody else already has an account, not that a
     * column had an index on it.
     */
    async updateProfile(studentId, form, actorUserId) {
      // The name and the birthday are what the office verified the account against, so the student who
      // restates them is not correcting a detail - they are re-issuing the fact the verdict rested on.
      // Writing their own row leaves those three columns alone; the office, reaching the same route for
      // somebody else's record, still holds the pen.
      const login = await repository.accountByUserId(actorUserId);
      const outcome = await repository.updateProfile({
        studentId,
        lockedIdentity: login?.studentId === studentId,
        firstName: form.firstName,
        middleName: form.middleName,
        lastName: form.lastName,
        // The same two-part join sign-up stores. `users.full_name` is what the header of every screen
        // reads, so a name corrected on the profile has to move it or the student keeps being
        // introduced by the name they just replaced.
        fullName: [form.firstName, form.lastName].join(' '),
        email: form.email,
        course: form.course,
        yearLevel: form.yearLevel,
        dateOfBirth: form.dateOfBirth,
        address: form.address,
        contactNumber: form.contactNumber,
      });

      if (outcome.kind === 'email_taken') {
        throw conflict('That email is already registered.', ERROR_CODES.emailInUse);
      }
      if (outcome.kind === 'no_login') throw new NotFoundError('Student account');
      if (outcome.kind === 'missing') throw new NotFoundError('Student');

      // Which boxes moved is not logged. The name, the address and the login are the file, and a
      // trail that carries them turns every log reader into somebody with access to a student.
      logger.info(
        { action: 'student.profile.update', studentId, actorUserId },
        'Student profile updated.',
      );

      return recordOrThrow(studentId);
    },

    /**
     * The avatar, with the bytes judged before any of them are kept.
     *
     * `validateImage` is the card photograph's own inspector, imported rather than paraphrased: an
     * image the printer would choke on is not made acceptable by being smaller on the screen, and a
     * second validator is a second set of rules for the same upload.
     *
     * The new object is written before the old one is removed, and the old one is removed only after
     * the row has moved. Any other order has a moment in which the student's own page is blank:
     * delete-first shows an empty avatar to anybody looking while the write is in flight, and
     * deleting inside the transaction means a rollback that rolled the bytes back with it leaves the
     * row pointing at a picture that no longer exists.
     */
    async uploadProfilePhoto(studentId, bytes, actorUserId) {
      const image = validateImage(bytes, 'The profile photo');

      const storageKey = profilePhotoStorageKey(randomUUID(), image.extension);
      await storage.put(storageKey, bytes);

      let outcome;
      try {
        outcome = await repository.writeProfilePhoto({
          studentId,
          storageKey,
          mimeType: image.mimeType,
        });
      } catch (error) {
        await removeStoredFile(storageKey);
        throw error;
      }

      if (outcome.kind === 'missing') {
        await removeStoredFile(storageKey);
        throw new NotFoundError('Student');
      }

      await releasePrevious(outcome.previousKey);

      logger.info(
        {
          action: 'student.profile_photo.upload',
          studentId,
          actorUserId,
          sizeBytes: image.sizeBytes,
          mimeType: image.mimeType,
        },
        'Profile photo uploaded.',
      );

      return recordOrThrow(studentId);
    },

    /**
     * Take the avatar away.
     *
     * Idempotent by construction: the row that already has no picture reports `previousKey: null` and
     * nothing is deleted, so a student who presses Remove twice, or whose second tab finishes after
     * the first, gets the same record rather than an error about a file that is already gone.
     */
    async removeProfilePhoto(studentId, actorUserId) {
      const outcome = await repository.clearProfilePhoto(studentId);
      if (outcome.kind === 'missing') throw new NotFoundError('Student');

      await releasePrevious(outcome.previousKey);

      logger.info(
        { action: 'student.profile_photo.remove', studentId, actorUserId },
        'Profile photo removed.',
      );

      return recordOrThrow(studentId);
    },

    /**
     * The bytes, behind the same ownership check the record itself is behind.
     *
     * A missing object is a 500 and not a 404, for the reason the documents module gives: the row
     * promises a picture, the volume does not have it, and nothing the student types or uploads from
     * this screen can be the cause. The browser is not handed a path - there is no path to hand.
     */
    async profilePhotoContent(studentId) {
      const row = await repository.findById(studentId);
      if (!row) throw new NotFoundError('Student');

      const photo = row.profilePhoto;
      if (!photo) throw new NotFoundError('Profile photo');

      let body: Buffer;
      try {
        body = await storage.get(photo.storageKey);
      } catch (error) {
        if (error instanceof StorageObjectMissingError) {
          logger.error({ studentId, err: error }, 'Stored profile photo bytes are missing.');
          throw new AppError({
            status: 500,
            code: ERROR_CODES.internal,
            message: 'Stored profile photo could not be read.',
          });
        }
        throw error;
      }

      return {
        body,
        mimeType: photo.mimeType,
        fileName: `profile-photo.${photo.mimeType === 'image/png' ? 'png' : 'jpg'}`,
      };
    },

    /**
     * Withdraw an account, or say that it is already withdrawn.
     *
     * The pre-read answers the one question the route cannot ask the transaction cheaply - is there
     * an account at all - and its 404 matches the decision route's, so a roster row the office typed
     * in and nobody has registered is the same "no account here" from either door.
     *
     * Everything past that line is the repository's decision, made under the student lock. It no
     * longer inspects what the student has on file, because the withdrawal destroys nothing: an
     * application, a card or a tag behind the account stays on the table and simply stops being
     * reachable until somebody restores the row. That is also why the answer carries no summary of
     * what was kept - the office's next question is on the Recently Deleted shelf, not here.
     */
    async deleteAccount(studentId, administratorId) {
      const account = await repository.accountByStudentId(studentId);
      if (!account) throw new NotFoundError('Student account');

      const result = await repository.deleteAccount({
        accountId: account.id,
        studentId,
        administratorId,
      });

      if (result.outcome === 'missing') throw new NotFoundError('Student account');

      // The row is on the shelf already. A second administrator pressed the same button, or this one
      // did it twice against a list that has not refreshed; either way the account is hidden and the
      // ledger holds one entry for it, so the honest answer is that there was nothing left to do.
      if (result.outcome === 'already_deleted') {
        throw conflict('This account is already in Recently Deleted.');
      }

      // After the transaction, for the reason the decision writer gives: a deletion that rolled back
      // must not read as a deletion that happened. The authoritative copy of who-and-what is the
      // ledger row committed inside it; this line is the one an operator greps for, and it carries
      // the fact the ledger has no column for - how many sign-ins the click ended.
      logger.info(
        {
          action: 'student_account.delete',
          studentId,
          accountId: account.id,
          userId: account.userId,
          status: account.status,
          sessionsEnded: result.sessionsEnded,
          administratorId,
        },
        'Student account withdrawn by an administrator.',
      );

      return { sessionsEnded: result.sessionsEnded };
    },

    /**
     * Put a withdrawn account back on the roster.
     *
     * There is no ledger entry for the act, which is the shelf's own rule read the other way:
     * `account_deletions` records what the office removed, and a restoration removes nothing. The
     * deletion row stays and the read hides it, so a student deleted, restored and deleted again is
     * two rows of a history rather than one row that was edited.
     *
     * `not_deleted` is a conflict and not a success. The screen that offered the button read a shelf
     * that said the row was hidden; if it is not hidden, somebody else restored it, and answering 200
     * would let this operator believe their click is what returned the student.
     */
    async restoreAccount(studentId, administratorId) {
      const account = await repository.accountByStudentId(studentId);
      if (!account) throw new NotFoundError('Student account');

      const result = await repository.restoreAccount({
        accountId: account.id,
        studentId,
        administratorId,
      });

      if (result.outcome === 'missing') throw new NotFoundError('Student account');

      if (result.outcome === 'not_deleted') {
        throw conflict('This account is not deleted, so there is nothing to restore.');
      }

      logger.info(
        {
          action: 'student_account.restore',
          studentId,
          accountId: account.id,
          userId: account.userId,
          status: account.status,
          administratorId,
        },
        'Student account restored by an administrator.',
      );

      return { restored: true };
    },

    /**
     * Erase an account and everything the student owns, and say how much that turned out to be.
     *
     * `deleteAccount` hides the account and keeps the file; this is the office's answer when the file
     * is what they want gone, so it asks no question about what is on file and the counts are the
     * receipt rather than the gate. The one thing it still refuses is a link running outward - a
     * newer card or credential belonging to the chain but not to this student's set - because erasing
     * through it would rewrite a record the school has not agreed to destroy.
     *
     * The bytes go after the transaction, for the reason the request purge gives: an erasure that
     * rolled back must not have taken a student's photograph with it. The row is the authority on which
     * keys were theirs, which is why the repository hands them back rather than deleting files itself.
     */
    async purgeAccount(studentId, administratorId): Promise<AccountPurgeView> {
      const account = await repository.accountByStudentId(studentId);
      if (!account) throw new NotFoundError('Student account');

      const result = await repository.purgeAccount({
        accountId: account.id,
        studentId,
        administratorId,
      });

      if (result.outcome === 'missing') throw new NotFoundError('Student account');

      if (result.outcome === 'refused') {
        throw conflict(
          result.which === 'card_successor'
            ? 'A card issued after one of this student’s was cut as its replacement, so the older card stays on file while the newer one is on the record. Erase the newer card’s request first.'
            : 'An RFID credential issued after one of this student’s chains back through their assignment history. Erase the newer card from the RFID shelf first.',
          ERROR_CODES.accountEraseHasSuccessor,
        );
      }

      for (const storageKey of result.storageKeys) await removeStoredFile(storageKey);

      logger.info(
        {
          action: 'student_account.hard_erase',
          studentId,
          accountId: account.id,
          userId: account.userId,
          status: account.status,
          sessionsEnded: result.sessionsEnded,
          ...result.counts,
          administratorId,
        },
        'Student account and every record they owned erased by an administrator.',
      );

      return { purged: true, sessionsEnded: result.sessionsEnded, ...result.counts };
    },

    /**
     * The ledger, one page at a time.
     *
     * The same arithmetic the roster list uses, because the same promise is being made: `total`
     * describes the set the rows come from, and a page past the end is an empty list with an honest
     * `totalPages` rather than an error. There is no such thing as reading a deletion.
     */
    async deletedAccounts(query) {
      const offset = (query.page - 1) * query.perPage;
      const { items, total } = await repository.deletedAccounts({
        limit: query.perPage,
        offset,
      });

      return {
        items: items.map(toDeletedItem),
        page: query.page,
        perPage: query.perPage,
        total,
        totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
      };
    },
  };
}
