import type { Knex } from 'knex';
import type {
  EmergencyContact,
  EmergencyContactInput,
  SexValue,
  StudentAccountStatus,
} from '@rh-sti/shared';

import { isUniqueViolation } from '../users/repository.js';

/**
 * Data access for student records and their linked logins.
 *
 * The interface exists so the auth and authorization layers can be unit tested with
 * an in-memory fake; PostgreSQL is not available on every machine that runs the test
 * suite, and an ownership check that can only be proven against a live database is
 * not proven at all.
 */

export type StudentRow = {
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
  /** The account's avatar, or null when the student has never chosen one. */
  readonly profilePhoto: ProfilePhotoRef | null;
  readonly createdAt: Date;
};

/**
 * What `students` holds about the avatar: enough to fetch the bytes, not the bytes.
 *
 * The key is opaque and never leaves the backend - the API answers with a path that re-runs the
 * ownership check, because a storage key is a fact about the volume, not a URL the browser may be
 * handed. `mimeType` is what the response header will say; `updatedAt` is what makes a replaced
 * picture a different cache entry.
 */
export type ProfilePhotoRef = {
  readonly storageKey: string;
  readonly mimeType: string;
  readonly updatedAt: Date;
};

export type StudentAccountRow = {
  readonly id: string;
  readonly userId: string;
  readonly studentId: string;
  readonly status: StudentAccountStatus;
  readonly verifiedBy: string | null;
  readonly verifiedAt: Date | null;
};

export type NewStudentInput = {
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName?: string | null;
  readonly lastName: string;
  readonly course?: string | null;
  readonly gradeLevel?: string | null;
  readonly yearLevel?: string | null;
  readonly address?: string | null;
  readonly contactNumber?: string | null;
  readonly emergencyContact?: EmergencyContactInput | null;
  readonly schoolEmail?: string | null;
  readonly dateOfBirth?: string | null;
  readonly sex?: SexValue | null;
};

export type StudentListFilter = {
  readonly search?: string;
  readonly accountStatus?: StudentAccountStatus;
  /** `none` = no live credential. The only value the question has; anything else is a 422. */
  readonly card?: 'none';
  readonly limit: number;
  readonly offset: number;
};

/**
 * A roster row together with the login attached to it, which is what an administrator lists.
 *
 * `email`, `isActive` and `accountStatus` are null rather than absent when a roster row has never
 * been claimed: the school can type a student in before anyone signs up as them, and the roster is
 * still honest about that student. Keeping them nullable is what lets the list answer "who has not
 * registered yet" without a second query.
 */
export type StudentListRow = StudentRow & {
  readonly email: string | null;
  readonly isActive: boolean | null;
  readonly accountStatus: StudentAccountStatus | null;
};

/**
 * The answers a student brings to a record the school wrote first.
 *
 * Two rules, because the boxes are not alike. The names are what the sign-up form cannot be sent
 * without, so they are the student's own say-so and go in outright. Everything below them is
 * optional there, which makes a blank not an answer but an absence of one - so a blank box leaves
 * the recorded value standing rather than erasing it.
 *
 * Deliberately not every nullable column: `school_email` and `sex` belong to the roster, not to
 * signing up. The emergency contact left this list when sign-up stopped asking for it - it is written
 * by the application, and by `updateEmergencyContact` for a correction. Course and year level are
 * asked on the application too, so sign-up leaves them as it found them. The date of birth is in it
 * because signing up is the only door the student has onto that column.
 */
export type StudentProfilePatch = {
  readonly firstName: string;
  readonly lastName: string;
  readonly middleName?: string | null;
  readonly course?: string | null;
  readonly yearLevel?: string | null;
  readonly dateOfBirth?: string | null;
  readonly address?: string | null;
  readonly contactNumber?: string | null;
  readonly emergencyContact?: EmergencyContactInput | null;
};

export type StudentListResult = {
  readonly items: readonly StudentListRow[];
  readonly total: number;
};

/**
 * The whole profile, restated by its own student.
 *
 * Every field on every request rather than only the ones that moved, which is what lets `null` mean
 * "the student cleared this box" and there be no third state to argue about. The student number is
 * absent because nothing in this type may touch it.
 *
 * `fullName` is the two name parts sign-up joined, and it is here because `users.full_name` is a copy
 * of the same fact: the top bar of every screen reads that column, so a corrected name that stopped
 * at `students` would leave the student's own header spelling them the way they no longer are.
 *
 * `lockedIdentity` is the same ruling one layer down: the three columns the account was verified
 * against - the two name parts and the birthday - are left out of the write entirely rather than
 * written back with the body's answer. A student cannot rename themselves, and neither a blank nor an
 * edit in the payload can take the birthday away.
 */
export type StudentIdentityPatch = {
  readonly studentId: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly fullName: string;
  readonly email: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly dateOfBirth: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
  readonly lockedIdentity: boolean;
};

/**
 * What the counter did with a student number.
 *
 * `claimed` and `created` both end with a roster row the office may file for; which of the two it was
 * is the answer to a question the desk asked out loud ("do you already have a record?"), so it is
 * returned rather than swallowed. `withdrawn` is the third: the number exists on a row the school put
 * in Recently Deleted and has not purged, and reviving a record with a decision behind it is not
 * something a walk-in form can decide.
 */
export type RosterClaimResult =
  | { readonly kind: 'claimed' | 'created'; readonly student: StudentRow }
  | { readonly kind: 'withdrawn' };

/** `missing` - no such row; `no_login` - a roster row nobody has signed up as, so the email has no home. */
export type ProfileUpdateResult =
  | { readonly kind: 'updated'; readonly row: StudentRow }
  | { readonly kind: 'missing' }
  | { readonly kind: 'no_login' }
  | { readonly kind: 'email_taken' };

/** The avatar about to be stored: the key the bytes were written under, and what they turned out to be. */
export type ProfilePhotoWrite = {
  readonly studentId: string;
  readonly storageKey: string;
  readonly mimeType: string;
};

/**
 * A replacement, and the object it displaced.
 *
 * `previousKey` is read under the same lock that writes the new one, so exactly one upload can own a
 * given predecessor; the caller deletes that object once this transaction commits, which is the only
 * ordering in which a student can never be shown a picture that has been removed from the volume.
 */
export type ProfilePhotoWriteResult =
  | { readonly kind: 'written'; readonly row: StudentRow; readonly previousKey: string | null }
  | { readonly kind: 'missing' };

export type ProfilePhotoClearResult =
  { readonly kind: 'cleared'; readonly previousKey: string | null } | { readonly kind: 'missing' };

/** What an access decision cost: the row it wrote, and how many sign-ins it ended. */
export type AccountDecisionResult = {
  readonly account: StudentAccountRow | null;
  readonly revokedSessions: number;
};

/**
 * What the delete did, and what the office is told afterwards.
 *
 * Since 2026-11-30 the delete hides rather than destroys, so the one question it used to ask - does
 * this student have paperwork - has no answer any more. A card or a filing does not block a withdrawal
 * (nothing referencing it is removed), and the alternative the refusal offered, "disable it instead",
 * became almost the same act as the button itself. The five counts and the `holdsPaperwork` rule that
 * read them went with the guard; the card table's missing foreign key is still documented where it was
 * decided, in `20261107000001_id_records.ts`.
 *
 * `already_deleted` is the state the office reaches by clicking twice, and the route answers it the way
 * a hard delete used to answer a row that had gone: 404, nothing left here.
 */
export type AccountDeletionOutcome = 'deleted' | 'already_deleted' | 'missing';

export type AccountDeletionResult = {
  readonly outcome: AccountDeletionOutcome;
  readonly sessionsEnded: number;
};

/**
 * What the restore found, in the same three shapes.
 *
 * `not_deleted` is a 409 and not a success: a shelf holding a row that has already been brought back is
 * two windows on one ledger, and the second click must say the account is already on the roster rather
 * than quietly re-writing a row that was never hidden.
 */
export type AccountRestoreOutcome = 'restored' | 'not_deleted' | 'missing';

export type AccountRestoreResult = {
  readonly outcome: AccountRestoreOutcome;
};

/**
 * What one erasure destroyed, counted by the table it came out of.
 *
 * Per table rather than one total because the office reads this number after the rows are gone and
 * cannot check it themselves: `applications: 3` is a claim a person can weigh against what they know
 * of the student, where `records: 41` is not.
 */
export type AccountPurgeCounts = {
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
 * The link an erasure refuses to cut through, named by the table it lives in.
 *
 * Both kinds are the same shape of problem - a row outside the student's own set pointing *into* it -
 * and the office's move differs only in which shelf to go to first, so one union names them and the
 * refusal message quotes which.
 */
export type AccountPurgeRefusal = 'card_successor' | 'assignment_successor';

/**
 * The erasure of an account and everything it owns.
 *
 * `refused` is the one thing this path will not do quietly: a row *outside* the student's own set
 * chains into the set - a card cut as the replacement of one of theirs, or a newer credential whose
 * ledger row runs through theirs - and erasing through that link would rewrite somebody else's
 * history. `which` names the link so the refusal can say what to erase first.
 */
export type AccountPurgeResult =
  | {
      readonly outcome: 'purged';
      readonly counts: AccountPurgeCounts;
      readonly sessionsEnded: number;
      readonly storageKeys: readonly string[];
    }
  | { readonly outcome: 'missing' }
  | {
      readonly outcome: 'refused';
      readonly which: AccountPurgeRefusal;
      readonly counts: AccountPurgeCounts;
    };

/** Every count at zero, which is what a student who only ever signed up owns. */
export const NO_PURGE_COUNTS: AccountPurgeCounts = {
  applications: 0,
  documents: 0,
  statusHistory: 0,
  cards: 0,
  printEvents: 0,
  replacementRequests: 0,
  rfidCards: 0,
  rfidAssignments: 0,
  visits: 0,
  gateEvents: 0,
};

/** What the deletion ledger keeps, and the only thing that will be left of the account. */
export type AccountDeletionInput = {
  readonly accountId: string;
  readonly studentId: string;
  readonly administratorId: string;
};

export interface StudentsRepository {
  findById(studentId: string): Promise<StudentRow | null>;
  findByNumber(studentNumber: string): Promise<StudentRow | null>;
  create(input: NewStudentInput): Promise<StudentRow>;
  /**
   * The roster row a walk-in at the counter needs: found by number and corrected, or written.
   *
   * `applyProfile` and `create` are the two writes this chooses between, and it chooses with the same
   * key registration does - the student number - so a student the office typed in who later signs up
   * themselves gets this row rather than a second one. See the implementation for the third answer,
   * `withdrawn`, which is a number the roster still holds a deleted row against.
   */
  ensureForOffice(input: NewStudentInput): Promise<RosterClaimResult>;
  applyProfile(studentId: string, profile: StudentProfilePatch): Promise<StudentRow>;
  /**
   * Replace the emergency contact outright, and return null when there is no such student.
   *
   * The counterpart of `applyProfile`: that method refuses to let a box the student left empty speak
   * for the office, this one is the student correcting what they typed about themselves and means it.
   * A `coalesce` here would be the wrong rule - it would keep the old contact and refuse to store the
   * new one.
   */
  updateEmergencyContact(
    studentId: string,
    contact: EmergencyContactInput,
  ): Promise<StudentRow | null>;
  /**
   * The name, the login and the five corrected details, written together or not at all.
   *
   * Two tables, one transaction: a save that moved the name and lost the email would leave a student
   * whose header says one thing and whose sign-in says another, with no request to press again.
   */
  updateProfile(patch: StudentIdentityPatch): Promise<ProfileUpdateResult>;
  /** Point the account at bytes already on the volume, and say which picture this displaced. */
  writeProfilePhoto(write: ProfilePhotoWrite): Promise<ProfilePhotoWriteResult>;
  /** Take the avatar away, and say which picture this displaced. Idempotent: none is `previousKey: null`. */
  clearProfilePhoto(studentId: string): Promise<ProfilePhotoClearResult>;
  list(filter: StudentListFilter): Promise<StudentListResult>;
  accountByUserId(userId: string): Promise<StudentAccountRow | null>;
  accountByStudentId(studentId: string): Promise<StudentAccountRow | null>;
  createAccount(userId: string, studentId: string): Promise<StudentAccountRow>;
  recordAccountDecision(
    accountId: string,
    status: StudentAccountStatus,
    administratorId: string,
  ): Promise<AccountDecisionResult>;
  /**
   * Replace a login's secret with a hash the caller already computed, and end the sessions that
   * secret was holding open. Returns how many, or null when the account is gone.
   */
  resetStudentPassword(
    accountId: string,
    passwordHash: string,
  ): Promise<{ revokedSessions: number } | null>;
  /**
   * Withdraw a student's login and roster row, and record that it happened.
   *
   * Both rows stay in the database with `deleted_at` set, which is what makes the shelf's Restore
   * possible; the login also loses `is_active`, so the sign-in closes on the click and not on the next
   * token expiry. Nothing refuses on paperwork any more - a withdrawal destroys no row, so an
   * application, a card or a tag behind the account is kept rather than stranded.
   *
   * `missing` means no roster row at that id, which another transaction can only have removed with an
   * erasure; `already_deleted` means the row is here and already withdrawn, which is the office clicking
   * the same button twice.
   */
  deleteAccount(input: AccountDeletionInput): Promise<AccountDeletionResult>;
  /**
   * Put a withdrawn account back on the roster, and re-open the login the decision last set.
   *
   * The inverse of `deleteAccount` and nothing else: the same two rows, the same `deleted_at` columns
   * cleared, and `is_active` derived from the account's status rather than remembered, because the
   * status is the school's verdict and a restore is not a way to overrule one. Sessions are not
   * re-issued - the delete revoked them, and the student signs in again.
   */
  restoreAccount(input: AccountDeletionInput): Promise<AccountRestoreResult>;
  /**
   * Destroy a student's login, their roster row and every record that names them.
   *
   * The same ledger row as `deleteAccount`, and the act that delete no longer is: where a withdrawal
   * hides the account and keeps the file, the erasure takes the file too. That is only possible because
   * `20261130000001_record_erasure` and `20261121000002_request_deletion` gave the four append-only
   * tables a door each, opened one row at a time - so this method holds a ticket per erased row and
   * never one blanket permission.
   */
  purgeAccount(input: AccountDeletionInput): Promise<AccountPurgeResult>;
  /**
   * The deletion ledger, newest first - the only read of a table whose rows describe gone accounts.
   *
   * No filter, because there is nothing to filter: the set is the accounts this office removed, and
   * it is short. Ordered by the moment rather than the name because the screen answers "who did we
   * delete last", and the name on a ledger row is a snapshot that no longer resolves to anybody.
   *
   * Since 2026-11-30 a withdrawal is reversible, so the read has to decide which rows still describe
   * something the office can act on: an entry whose roster row came back is not a deleted account, and
   * an entry superseded by a later one for the same student is the same account listed twice.
   */
  deletedAccounts(filter: AccountDeletionFilter): Promise<AccountDeletionListResult>;
}

type StudentDbRow = {
  id: string;
  student_number: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  course: string | null;
  grade_level: string | null;
  year_level: string | null;
  address: string | null;
  contact_number: string | null;
  emergency_contact_name: string | null;
  emergency_contact_relation: string | null;
  emergency_contact_number: string | null;
  school_email: string | null;
  date_of_birth: string | Date | null;
  sex: string | null;
  profile_photo_key: string | null;
  profile_photo_mime: string | null;
  profile_photo_updated_at: Date | null;
  created_at: Date;
};

type AccountDbRow = {
  id: string;
  user_id: string;
  student_id: string;
  status: string;
  verified_by: string | null;
  verified_at: Date | null;
};

/** `students` plus the two columns the list reads through the joins. */
type StudentListDbRow = StudentDbRow & {
  email: string | null;
  is_active: boolean | null;
  account_status: string | null;
};

/** The identity the deletion ledger copies out of the login before it is destroyed. */
type LoginSnapshotDbRow = {
  id: string;
  email: string;
  full_name: string;
};

/**
 * The roster row as the two reversible paths read it: the number for the ledger, and the withdrawal.
 *
 * `deleted_at` is absent from `StudentDbRow` on purpose. Every other read in this module goes through
 * `students()`, which already filters the column away, so a row type that carried it would invite those
 * mappers to test a condition their query had already guaranteed. These two paths are the exception -
 * they are the ones that *set* it, and the shelf that reads it back - so they ask for it by name.
 */
type StudentWithdrawalDbRow = {
  id: string;
  student_number: string;
  deleted_at: Date | string | null;
};

/**
 * The ledger row plus the actor's name, read through the id that may no longer name anybody.
 *
 * `deleted_by_full_name` is the one column not in the table. Every other field is what the write
 * path stored, which is the point of the ledger: the names on it were snapshotted, but the
 * administrator who signed a deletion is a live reference PostgreSQL may have nulled.
 */
type AccountDeletionDbRow = {
  id: string;
  user_id: string;
  student_id: string;
  email: string;
  full_name: string;
  student_number: string;
  account_status: string;
  deleted_by: string | null;
  deleted_by_role: string;
  deleted_at: Date;
  deleted_by_full_name: string | null;
  /**
   * Whether the roster row this ledger row names is still on file and still withdrawn.
   *
   * Read as an `EXISTS`, so node-postgres hands back a boolean in the application's own session and a
   * string under some drivers - the same shape the Recently Deleted requests carry for their three
   * flags, and coerced the same way.
   */
  restorable: boolean | string;
};

type CountDbRow = { count: string | number };

/**
 * What `account_deletions` keeps, and the last word on an account the office removed.
 *
 * The identity only: the name, the number and the email the login carried, the status the account
 * had reached, and who ordered it in what capacity and when. The address, the contact numbers and the
 * emergency contact are deliberately absent - they were the file, and a ledger whose purpose is to say
 * an account existed does not need the data that made it useful.
 */
export type AccountDeletionRecord = {
  readonly userId: string;
  readonly studentId: string;
  readonly email: string;
  readonly fullName: string;
  readonly studentNumber: string;
  readonly accountStatus: StudentAccountStatus;
  readonly deletedBy: string;
  readonly deletedByRole: 'admin';
  readonly deletedAt: Date;
};

/**
 * One ledger row as the office reads it back: the record, the actor widened, and the name joined.
 *
 * `deletedBy` becomes nullable here and not in the record above because the difference is the
 * referential action: the write always names an administrator, and only PostgreSQL's
 * `ON DELETE SET NULL` takes the id away afterwards. The name is read through that id when the list is
 * asked for, so an administrator who has left the school is a row with a capacity and no name - which
 * the screen says out loud rather than a row it drops.
 *
 * `id` is the ledger row's own identity and the only stable one on it. The two ids it names are
 * dangling by design, and a student deleted, restored and deleted again produces two rows with the
 * same `studentId`, so nothing downstream can key on them - which is also why the read keeps only the
 * newest entry per student.
 *
 * `restorable` is the difference between this shelf and the applications one: a request that left is a
 * row in a table, an account that left may be a row in a *gone* table. The flag says which, and the
 * screen offers Restore only where there is something to bring back.
 */
export type AccountDeletionListRow = Omit<AccountDeletionRecord, 'deletedBy'> & {
  readonly id: string;
  readonly deletedBy: string | null;
  readonly deletedByFullName: string | null;
  readonly restorable: boolean;
};

/** The ledger has no filter to offer: it is a short list, read newest order first. */
export type AccountDeletionFilter = {
  readonly limit: number;
  readonly offset: number;
};

export type AccountDeletionListResult = {
  readonly items: readonly AccountDeletionListRow[];
  readonly total: number;
};

/**
 * How many rows of `table` name one of `ids` - and zero when there is nothing to name.
 *
 * The empty guard is not decoration: Knex renders `WHERE col IN ()`, PostgreSQL rejects it, and an
 * erasure of a student who never had a card would fail on the count rather than erase nothing.
 */
async function countIn(
  trx: Knex.Transaction,
  table: string,
  column: string,
  ids: readonly string[],
): Promise<number> {
  if (ids.length === 0) return 0;

  const row = await trx(table).whereIn(column, ids).count('id as count').first<CountDbRow>();
  return Number(row?.count ?? 0);
}

/** The same question for a table reached by more than one column. */
async function countWhere(
  trx: Knex.Transaction,
  table: string,
  build: (query: Knex.QueryBuilder) => void,
): Promise<number> {
  const row = await trx(table)
    .where((query) => build(query))
    .count('id as count')
    .first<CountDbRow>();
  return Number(row?.count ?? 0);
}

/**
 * The student's plastic, in the order the ledger allows it to be erased.
 *
 * `replacement_of_assignment_id` points from the newer credential at the older one and RESTRICTs its
 * removal, so the card holding the *successor* goes first and the card being replaced waits. Cycles
 * cannot occur (a replacement always moves to fresh stock), and a chain that left the student's set
 * was already refused by the caller, so the loop always finds a ready card.
 */
function orderCardsForErasure(rows: readonly AssignmentLinkDbRow[]): string[] {
  const byId = new Map(rows.map((row) => [row.id, row]));

  const waitsFor = new Map<string, Set<string>>();
  for (const row of rows) {
    const predecessor = row.replacement_of_assignment_id
      ? byId.get(row.replacement_of_assignment_id)
      : undefined;
    if (!predecessor || predecessor.rfid_card_id === row.rfid_card_id) continue;

    const blocked = waitsFor.get(predecessor.rfid_card_id) ?? new Set<string>();
    blocked.add(row.rfid_card_id);
    waitsFor.set(predecessor.rfid_card_id, blocked);
  }

  const ordered: string[] = [];
  const erased = new Set<string>();
  let rest = [...new Set(rows.map((row) => row.rfid_card_id))];

  while (rest.length > 0) {
    const next =
      rest.find((card) => [...(waitsFor.get(card) ?? [])].every((wait) => erased.has(wait))) ??
      rest[0];
    if (!next) break;

    ordered.push(next);
    erased.add(next);
    rest = rest.filter((card) => card !== next);
  }

  return ordered;
}

/** The three ledger columns the erasure orders itself by. */
type AssignmentLinkDbRow = {
  id: string;
  rfid_card_id: string;
  replacement_of_assignment_id: string | null;
};

/**
 * The three columns, back into one object.
 *
 * `students_emergency_contact_coherent` makes the three move together, so a stored contact always
 * has all three. The test below is not a policy and refuses nothing a real row can do - it is the
 * narrowing the nullable column types demand, and its one answer for a row the constraint says
 * cannot exist is "no contact", which is what every reader already shows for an account that
 * predates the columns.
 */
function toEmergencyContact(row: StudentDbRow): EmergencyContact {
  const {
    emergency_contact_name: name,
    emergency_contact_relation: relation,
    emergency_contact_number: number,
  } = row;
  if (name === null || relation === null || number === null) return null;

  return { name, relation, number };
}

/**
 * The three avatar columns back into one value.
 *
 * `students_profile_photo_coherent` moves them together, so the test below refuses nothing a real row
 * can do - it is the narrowing the nullable column types demand, and its answer for a row the
 * constraint says cannot exist is "no picture", which is what a student who never uploaded one has.
 *
 * Exported, and narrow on purpose: the review queue joins `students` for its own reasons and reads the
 * same three columns, and a second copy of this three-way check is a future where one screen shows a
 * student a picture with no bytes behind it.
 */
export function toProfilePhoto(
  row: Pick<StudentDbRow, 'profile_photo_key' | 'profile_photo_mime' | 'profile_photo_updated_at'>,
): ProfilePhotoRef | null {
  const {
    profile_photo_key: storageKey,
    profile_photo_mime: mimeType,
    profile_photo_updated_at: updatedAt,
  } = row;
  if (storageKey === null || mimeType === null || updatedAt === null) return null;

  return { storageKey, mimeType, updatedAt };
}

/**
 * The calendar day a `date` column holds.
 *
 * The driver hands a bare `date` to JavaScript as a Date at *local* midnight, so `toISOString()`
 * reports the day before for anyone east of UTC - a student born on the 2nd reads back the 1st, and
 * the day is the whole point of the column. The local accessors name the same day the database
 * stored, whichever offset the server happens to run under.
 */
function toCalendarDay(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);

  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${value.getFullYear()}-${month}-${day}`;
}

function toStudent(row: StudentDbRow): StudentRow {
  return {
    id: row.id,
    studentNumber: row.student_number,
    firstName: row.first_name,
    middleName: row.middle_name,
    lastName: row.last_name,
    course: row.course,
    gradeLevel: row.grade_level,
    yearLevel: row.year_level,
    address: row.address,
    contactNumber: row.contact_number,
    emergencyContact: toEmergencyContact(row),
    schoolEmail: row.school_email,
    dateOfBirth: row.date_of_birth === null ? null : toCalendarDay(row.date_of_birth),
    sex: (row.sex as SexValue | null) ?? null,
    profilePhoto: toProfilePhoto(row),
    createdAt: row.created_at,
  };
}

function toAccount(row: AccountDbRow): StudentAccountRow {
  return {
    id: row.id,
    userId: row.user_id,
    studentId: row.student_id,
    status: row.status as StudentAccountStatus,
    verifiedBy: row.verified_by,
    verifiedAt: row.verified_at,
  };
}

function toListRow(row: StudentListDbRow): StudentListRow {
  return {
    ...toStudent(row),
    email: row.email,
    isActive: row.is_active,
    accountStatus: (row.account_status as StudentAccountStatus | null) ?? null,
  };
}

/**
 * The ledger row back into the record, with the actor named if the actor still exists.
 *
 * `deleted_by_role` narrows to the literal the CHECK enforces rather than being validated here: the
 * constraint is the rule, and a row that somehow carries another value is a migration problem, not
 * one this read can fix by refusing to render.
 */
function toDeletionRow(row: AccountDeletionDbRow): AccountDeletionListRow {
  return {
    id: row.id,
    userId: row.user_id,
    studentId: row.student_id,
    email: row.email,
    fullName: row.full_name,
    studentNumber: row.student_number,
    accountStatus: row.account_status as StudentAccountStatus,
    deletedBy: row.deleted_by,
    deletedByRole: row.deleted_by_role as 'admin',
    deletedAt: row.deleted_at,
    deletedByFullName: row.deleted_by_full_name,
    restorable: Boolean(row.restorable),
  };
}

export function createStudentsRepository(db: Knex): StudentsRepository {
  const students = () => db('students').whereNull('deleted_at');

  /** `students.create`, as a statement the claim below can also run. */
  async function insertStudent(input: NewStudentInput): Promise<StudentRow> {
    const row = await db('students')
      .insert({
        student_number: input.studentNumber,
        first_name: input.firstName,
        middle_name: input.middleName ?? null,
        last_name: input.lastName,
        course: input.course ?? null,
        grade_level: input.gradeLevel ?? null,
        year_level: input.yearLevel ?? null,
        address: input.address ?? null,
        contact_number: input.contactNumber ?? null,
        emergency_contact_name: input.emergencyContact?.name ?? null,
        emergency_contact_relation: input.emergencyContact?.relation ?? null,
        emergency_contact_number: input.emergencyContact?.number ?? null,
        school_email: input.schoolEmail ?? null,
        date_of_birth: input.dateOfBirth ?? null,
        sex: input.sex ?? null,
      })
      .returning('*')
      .then((result) => (Array.isArray(result) ? result[0] : result) as StudentDbRow);

    return toStudent(row);
  }

  /**
   * Write what somebody typed onto a record the school wrote first.
   *
   * One statement, because the rules are properties of the write rather than of the code around it.
   * The two names go in outright - the form cannot be sent without them, so they are the student's
   * own say-so and the profile page has to show them. Each optional column reads
   * `coalesce(?, col)`: the typed answer when there is one, the recorded answer when the box was
   * left empty, which is the difference between a student correcting the spelling of their own
   * address and a student erasing a fact they were never asked about.
   *
   * A blank patch therefore changes nothing, and two registrations racing for one roster row still
   * cannot both fill the same blank. The row is locked by the UPDATE itself, which is what
   * serialises a concurrent rewrite of it; no separate read lock is taken, so this cannot invert the
   * tier order registration keeps (`students`, then `users`, then `student_accounts`).
   *
   * `students.applyProfile` is this function, and so is the write behind {@link
   * StudentsRepository.ensureForOffice}: the office correcting the spelling on a walk-in's roster row
   * and the walk-in later signing up as themselves are the same act on the same columns, and one rule
   * governs both.
   */
  async function writeProfileOnto(
    studentId: string,
    profile: StudentProfilePatch,
  ): Promise<StudentRow> {
    const row = await db('students')
      .where({ id: studentId })
      .whereNull('deleted_at')
      .update({
        first_name: profile.firstName,
        last_name: profile.lastName,
        middle_name: db.raw('coalesce(?, middle_name)', [profile.middleName ?? null]),
        date_of_birth: db.raw('coalesce(?, date_of_birth)', [profile.dateOfBirth ?? null]),
        address: db.raw('coalesce(?, address)', [profile.address ?? null]),
        contact_number: db.raw('coalesce(?, contact_number)', [profile.contactNumber ?? null]),
        // Not boxes this form has, so nothing a registration may decide: a sign-up cannot blank the
        // school's course, its year level or the contact the application speaks for.
        course: db.raw('coalesce(course, ?)', [profile.course ?? null]),
        year_level: db.raw('coalesce(year_level, ?)', [profile.yearLevel ?? null]),
        // Three coalesces with one condition, which is what keeps the coherence rule satisfiable:
        // either the account had a contact and all three columns keep what is there, or it had none
        // and all three take what was typed. A patch with no contact passes three NULLs, which
        // coalesce onto the columns that are already there.
        emergency_contact_name: db.raw('coalesce(emergency_contact_name, ?)', [
          profile.emergencyContact?.name ?? null,
        ]),
        emergency_contact_relation: db.raw('coalesce(emergency_contact_relation, ?)', [
          profile.emergencyContact?.relation ?? null,
        ]),
        emergency_contact_number: db.raw('coalesce(emergency_contact_number, ?)', [
          profile.emergencyContact?.number ?? null,
        ]),
      })
      .returning('*')
      .then((result) => (Array.isArray(result) ? result[0] : result) as StudentDbRow);

    return toStudent(row);
  }

  return {
    async findById(studentId) {
      const row = await students().where({ id: studentId }).first<StudentDbRow>();
      return row ? toStudent(row) : null;
    },

    async findByNumber(studentNumber) {
      const row = await students().where({ student_number: studentNumber }).first<StudentDbRow>();
      return row ? toStudent(row) : null;
    },

    create: insertStudent,

    /**
     * The roster row a walk-in at the counter needs, found or written.
     *
     * The office does not know, and should not have to know, whether the student in front of them ever
     * registered. So the number decides: a live roster row is claimed as it stands, and the three names
     * the desk typed are written onto it through `applyProfile` - the same method a self-registration
     * uses against the same row, which is why the rules hold here too. A blank the office left is a
     * blank the registrar's import may still fill later; the typed names are the student's own say-so
     * and go in outright.
     *
     * A number the roster does not hold gets a row. Registration, when it comes, finds this one by the
     * same key and does not create a second.
     *
     * Two refusals, both read from the database rather than assumed:
     *
     * - `withdrawn` - the number is held by a row the office put in Recently Deleted and has not yet
     *   purged. `students.student_number` is unique over the table, not over the live rows, so the
     *   insert cannot land, and reviving the old row is not this method's call to make: the purge is
     *   what frees the number, and a student whose record was withdrawn has a decision behind it.
     * - the re-read after `23505` distinguishes the two. Losing that race to another office claim is
     *   `claimed`, exactly as if the first read had found the row; losing it to a withdrawn row is not.
     */
    async ensureForOffice(input) {
      const found = await students()
        .where({ student_number: input.studentNumber })
        .first<StudentDbRow>();
      if (found) return { kind: 'claimed', student: await writeProfileOnto(found.id, input) };

      try {
        return { kind: 'created', student: await insertStudent(input) };
      } catch (error) {
        if (!isUniqueViolation(error, 'students_number_unique')) throw error;
      }

      const raced = await students()
        .where({ student_number: input.studentNumber })
        .first<StudentDbRow>();

      if (!raced) return { kind: 'withdrawn' };
      return { kind: 'claimed', student: await writeProfileOnto(raced.id, input) };
    },

    applyProfile: writeProfileOnto,

    /**
     * The contact as one value, written as one statement.
     *
     * One UPDATE and three columns, never three UPDATEs: `students_emergency_contact_coherent` is
     * satisfied by the row as it stands after each statement, so a mid-write row that named a
     * person and lost their number would be refused by the database for a state nobody chose. The
     * statement takes the row's own lock, which is what makes two students saving at once resolve
     * as one of the two contacts rather than as a mixture.
     *
     * Plain assignment, not `coalesce`: see the interface note - this is a correction, and the
     * value the student replaced is the one they meant to replace.
     */
    async updateEmergencyContact(studentId, contact) {
      const [row] = await db('students')
        .where({ id: studentId })
        .whereNull('deleted_at')
        .update({
          emergency_contact_name: contact.name,
          emergency_contact_relation: contact.relation,
          emergency_contact_number: contact.number,
        })
        .returning('*');

      return row ? toStudent(row as StudentDbRow) : null;
    },

    /**
     * Two tables, one transaction, in the order registration already uses: `students`, then `users`.
     *
     * The login is looked up first, from an unlocked read that only discovers which row to write. It
     * is a read, so it takes no lock and cannot invert the tier order, and the answer that decides
     * whether anything was written is the students UPDATE below - `RETURNING` with no row means the
     * roster row went away under us, the transaction ends with no statement having changed anything,
     * and the caller is told so.
     *
     * `users` is written unconditionally, including when the email is the same one already stored.
     * Branching on the difference would mean reading the login's current email - an unlocked read of
     * a row this transaction is about to write - and the value it returns is the one a concurrent
     * `POST /auth/change-email` may have moved since. The cost of the extra single-row write is a
     * column nobody reads for its timestamp; the cost of getting it wrong is a student who thinks
     * their login address changed when it did not.
     *
     * The unique violation is caught *outside* the transaction, which is the only place it can be
     * caught usefully: PostgreSQL aborts the whole transaction the moment a statement fails, so a
     * handler inside the callback would commit a name change and report an email refusal. The
     * `users_email_unique` constraint is named rather than matched on code alone because `students`
     * has its own unique index and a `23505` from the wrong one is a bug this function would
     * otherwise report as somebody else's address.
     */
    async updateProfile(patch) {
      try {
        return await db.transaction(async (trx) => {
          const login = await trx('student_accounts')
            .where({ student_id: patch.studentId })
            .first<AccountDbRow>();
          if (!login) return { kind: 'no_login' } as const;

          // The five boxes a student may restate, and the three the office holds: the name and the
          // birthday are what the account was verified against, so on a self-write they are left out
          // of the column list rather than written back with the body's value. A student cannot blank
          // them and cannot rename themselves, whichever of the two the office did last.
          const columns: Partial<StudentDbRow> = {
            middle_name: patch.middleName,
            course: patch.course,
            year_level: patch.yearLevel,
            address: patch.address,
            contact_number: patch.contactNumber,
          };
          if (!patch.lockedIdentity) {
            columns.first_name = patch.firstName;
            columns.last_name = patch.lastName;
            columns.date_of_birth = patch.dateOfBirth;
          }

          const [row] = await trx('students')
            .where({ id: patch.studentId })
            .whereNull('deleted_at')
            .update(columns)
            .returning('*');
          if (!row) return { kind: 'missing' } as const;

          await trx('users')
            .where({ id: login.user_id })
            .update({
              email: patch.email,
              // The copy of the name follows the row that was just written, and when the identity is
              // locked the two name parts are read from it rather than from the body: a header that
              // spelled the student the way the refused request asked would claim a change the roster
              // does not hold.
              full_name: patch.lockedIdentity
                ? [row.first_name, row.last_name].join(' ')
                : patch.fullName,
            });

          return { kind: 'updated', row: toStudent(row as StudentDbRow) } as const;
        });
      } catch (error) {
        if (isUniqueViolation(error, 'users_email_unique')) return { kind: 'email_taken' };
        throw error;
      }
    },

    /**
     * The avatar, replaced under the row's own lock.
     *
     * The `FOR UPDATE` read is not there to protect the write - the UPDATE locks the row by itself.
     * It is there to make `previousKey` mean something: two uploads that both read the same
     * predecessor would both delete it, and the second would remove the picture the first one
     * stored. Locked, the second upload sees the first one's key and displaces it properly, so every
     * object the account stops pointing at is named exactly once by the call that stopped pointing
     * at it.
     *
     * The bytes are already on the volume when this runs, which is the same "file first, row second"
     * order the documents module argues for: a row that points at nothing is read by a browser, a
     * file that points at nothing is only ever found by the sweep.
     */
    async writeProfilePhoto({ studentId, storageKey, mimeType }) {
      return db.transaction(async (trx) => {
        const current = await trx('students')
          .select('profile_photo_key')
          .where({ id: studentId })
          .whereNull('deleted_at')
          .forUpdate()
          .first<{ profile_photo_key: string | null }>();
        if (!current) return { kind: 'missing' } as const;

        const [row] = await trx('students')
          .where({ id: studentId })
          .update({
            profile_photo_key: storageKey,
            profile_photo_mime: mimeType,
            profile_photo_updated_at: trx.fn.now(),
          })
          .returning('*');

        return {
          kind: 'written',
          row: toStudent(row as StudentDbRow),
          previousKey: current.profile_photo_key,
        } as const;
      });
    },

    /**
     * The row is read under its own lock, then cleared, and the key travels out of the transaction
     * rather than out of `RETURNING`.
     *
     * That ordering is forced, not stylistic: an UPDATE's `RETURNING` reports the row *as updated*,
     * so asking it for `profile_photo_key` after setting it to NULL returns the NULL the caller needs
     * to avoid. The locked read gives the real predecessor, and holds off a replacement that was in
     * flight - which matters because the object deleted afterwards is the one named here, and naming
     * the wrong one would delete the picture the student can still see.
     *
     * Clearing an account that has no picture is a successful no-op with `previousKey: null`.
     */
    async clearProfilePhoto(studentId) {
      return db.transaction(async (trx) => {
        const current = await trx('students')
          .select('profile_photo_key')
          .where({ id: studentId })
          .whereNull('deleted_at')
          .forUpdate()
          .first<{ profile_photo_key: string | null }>();
        if (!current) return { kind: 'missing' } as const;

        await trx('students').where({ id: studentId }).update({
          profile_photo_key: null,
          profile_photo_mime: null,
          profile_photo_updated_at: null,
        });

        return { kind: 'cleared', previousKey: current.profile_photo_key } as const;
      });
    },

    /**
     * The admin roster, one row per student, with the login attached.
     *
     * Both joins are LEFT and both relationships are one-to-one in the schema
     * (`student_accounts_student_unique`, `student_accounts_user_unique`), so a page of N students
     * is N rows here rather than N multiplied by something - and a student the school typed in
     * before anyone signed up still appears, with nulls where the login would be.
     *
     * `students.deleted_at` has to be qualified: `users` carries a column of the same name, and an
     * unqualified `whereNull` would either fail as ambiguous or filter the wrong table.
     *
     * `card=none` is the delivery queue, and it lives here rather than in a second query because
     * `total` has to describe the same set the rows come from.
     */
    async list({ search, accountStatus, card, limit, offset }) {
      // One builder for the rows and the count, so `total` always describes the filtered set.
      const base = () => {
        const query = db('students')
          .leftJoin('student_accounts', 'student_accounts.student_id', 'students.id')
          .leftJoin('users', 'users.id', 'student_accounts.user_id')
          .whereNull('students.deleted_at');

        if (search) {
          // ILIKE with escaped wildcards: a search box is not a way to probe for
          // rows containing a literal percent sign.
          const pattern = `%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
          void query.where(function buildSearch(this: Knex.QueryBuilder) {
            void this.where('students.student_number', 'ILIKE', pattern)
              .orWhereRaw("btrim(students.first_name || ' ' || students.last_name) ILIKE ?", [
                pattern,
              ])
              .orWhere('students.school_email', 'ILIKE', pattern)
              .orWhere('users.email', 'ILIKE', pattern);
          });
        }

        if (accountStatus) {
          void query.where('student_accounts.status', accountStatus);
        }

        if (card === 'none') {
          // NOT EXISTS rather than a LEFT JOIN on the live assignment: a student can carry a chain
          // of replaced rows, and the join would multiply the page. The rule is the one the owner
          // set on 2026-11-28 - only `assigned` is a credential - so lost, replaced and retired
          // plastic returns the student to the list they are waiting for a working card.
          void query.whereNotExists(function buildNoLiveCard(this: Knex.QueryBuilder) {
            void this.select('rfid_assignments.id')
              .from('rfid_assignments')
              .whereRaw('rfid_assignments.student_id = students.id')
              .where('rfid_assignments.status', 'assigned');
          });
        }

        return query;
      };

      const [rows, countResult] = await Promise.all([
        base()
          .select(
            'students.*',
            'users.email',
            'users.is_active',
            'student_accounts.status as account_status',
          )
          .orderBy('students.student_number')
          .limit(limit)
          .offset(offset) as Promise<StudentListDbRow[]>,
        base().count('students.id as count').first<{ count: string | number }>(),
      ]);

      return {
        items: rows.map(toListRow),
        total: Number(countResult?.count ?? 0),
      };
    },

    async accountByUserId(userId) {
      const row = await db('student_accounts').where({ user_id: userId }).first<AccountDbRow>();
      return row ? toAccount(row) : null;
    },

    async accountByStudentId(studentId) {
      const row = await db('student_accounts')
        .where({ student_id: studentId })
        .first<AccountDbRow>();
      return row ? toAccount(row) : null;
    },

    async createAccount(userId, studentId) {
      const row = await db('student_accounts')
        .insert({ user_id: userId, student_id: studentId, status: 'pending' })
        .returning('*')
        .then((result) => (Array.isArray(result) ? result[0] : result) as AccountDbRow);

      return toAccount(row);
    },

    /**
     * The whole access decision, in one transaction: the status, the login lock that follows from
     * it, and the sign-ins it ends.
     *
     * `users.is_active` is written from the status rather than accepted as a second argument, so
     * the two columns cannot be argued apart: `disabled` is the only value that locks a login, and
     * any other value releases it. A caller that could set one without the other is the defect this
     * shape removes.
     *
     * The locks are taken in the tier order registration keeps - the roster row, then the login, then
     * the link between them - so a decision concurrent with a signup cannot invert it. `refresh_tokens`
     * is written last, and its lock request on the same login is a re-grant of what is already held. The
     * residual interleaving is a decision racing that student's own token rotation, which wants the
     * login this transaction already holds; PostgreSQL resolves it as `40P01` for one of them and the
     * shared mapping turns that into a retryable `503 dbContention`, never a half-written decision.
     *
     * The pre-read only discovers which login to lock. Every value that reaches the commit is read
     * again under that lock, so nothing decided here rests on an unlocked row.
     */
    async recordAccountDecision(accountId, status, administratorId) {
      return db.transaction(async (trx) => {
        const found = await trx('student_accounts').where({ id: accountId }).first<AccountDbRow>();
        if (!found) return { account: null, revokedSessions: 0 };

        // Tier 1, and the reason it is here: `student_accounts` is read unfiltered, so an account the
        // office withdrew is still a row this transaction could decide. Without this lock a verdict on
        // a hidden student would write `is_active = true` and hand a withdrawn person their login back -
        // and the roster row they no longer appear on would not tell anybody it happened. A row that is
        // gone entirely (erased between the two reads) refuses the same way.
        const roster = await trx('students')
          .select('deleted_at')
          .where({ id: found.student_id })
          .forUpdate()
          .first<{ deleted_at: Date | string | null }>();
        if (!roster || roster.deleted_at !== null) return { account: null, revokedSessions: 0 };

        await trx('users').where({ id: found.user_id }).forUpdate().first();
        const locked = await trx('student_accounts')
          .where({ id: accountId })
          .forUpdate()
          .first<AccountDbRow>();
        if (!locked) return { account: null, revokedSessions: 0 };

        const updated = await trx('student_accounts')
          .where({ id: accountId })
          .update({
            status,
            verified_by: status === 'verified' ? administratorId : null,
            verified_at: status === 'verified' ? trx.fn.now() : null,
          })
          .returning('*')
          .then((result) => (Array.isArray(result) ? result[0] : result) as AccountDbRow);

        const revokedSessions =
          status === 'disabled'
            ? await trx('refresh_tokens')
                .where({ user_id: locked.user_id })
                .whereNull('revoked_at')
                .update({ revoked_at: trx.fn.now() })
            : 0;

        await trx('users')
          .where({ id: locked.user_id })
          .update({ is_active: status !== 'disabled' });

        return { account: toAccount(updated), revokedSessions };
      });
    },

    async resetStudentPassword(accountId, passwordHash) {
      return db.transaction(async (trx) => {
        const found = await trx('student_accounts').where({ id: accountId }).first<AccountDbRow>();
        if (!found) return null;

        // The login is locked before anything is written, in the same position the decision writer
        // takes it, and `refresh_tokens` is still the last table the transaction touches. The
        // account row itself is not re-read under the lock: `user_id` is set when the link is
        // created and no route in this API ever moves it.
        await trx('users').where({ id: found.user_id }).forUpdate().first();

        await trx('users').where({ id: found.user_id }).update({ password_hash: passwordHash });

        // The old secret no longer opens anything. Revoking here rather than leaving the sessions
        // running is what makes the reset mean "the student, and only the student, signs in next".
        const revokedSessions = await trx('refresh_tokens')
          .where({ user_id: found.user_id })
          .whereNull('revoked_at')
          .update({ revoked_at: trx.fn.now() });

        return { revokedSessions };
      });
    },

    /**
     * The whole withdrawal in one transaction, in the tier order registration and the decision writer
     * already keep: the roster row, then the login, then the sessions underneath it.
     *
     * `students(S)` is taken first and every question asked afterwards is asked under that lock, so the
     * `already_deleted` answer describes the state the write happened against rather than a moment that
     * has since moved. It is also enough on its own: nothing that could attach paperwork to the student
     * reaches the database without passing the same row, so a submission or a card cannot arrive between
     * the read and the write.
     *
     * Nothing refuses on paperwork any more, and that reversal is the point of the soft delete. The guard
     * existed because the old path destroyed rows, and applications or plastic left pointing at a
     * deleted student would have been an orphan; a withdrawal deletes no row, so the file behind the
     * account stays intact and simply becomes unreadable until Restore. `purgeAccount` keeps the question
     * in the other direction - it is the path that actually removes the rows, so it is the path that
     * counts them.
     *
     * Two columns change and no row goes:
     *
     * - `students.deleted_at` hides the roster row from `students()`, which every read in this module
     *   filters through, so the student disappears from the roster, the profile and the card desk without
     *   a single query needing to learn about the withdrawal.
     * - `users.is_active` closes the sign-in on the click instead of at the next token expiry, and the
     *   live `refresh_tokens` are revoked underneath it for the same reason.
     *
     * `users.deleted_at` stays NULL, which is the deliberate half of the soft delete. That id is a join
     * target for nine columns the school keeps forever - who reviewed an application, who issued a card,
     * who decided a replacement, who signed a ledger row - and those tables reject update. Writing the
     * column would make PostgreSQL walk into an append-only guard on a row this office never agreed to
     * touch, and the deletion would fail with a 500 on the click. The login is withdrawn by being
     * inactive, not by being gone.
     *
     * What the withdrawal does *not* undo is the reservation. `users_email_unique` is global rather than
     * partial, by the comment on the migration: an address removed from the roster still cannot be
     * re-claimed, and `students_number_unique` holds the number for the same reason. A deleted student
     * who signs up again is told the email is taken, and that is the file saying so.
     *
     * The ledger row is written before either update, from values read under the locks, in the same
     * transaction - a deletion recorded and a deletion that happened have to be one event, or the audit
     * says one thing and the database another.
     */
    async deleteAccount({ accountId, studentId, administratorId }) {
      return db.transaction(async (trx) => {
        const found = await trx('student_accounts').where({ id: accountId }).first<AccountDbRow>();
        if (!found) return { outcome: 'missing', sessionsEnded: 0 } satisfies AccountDeletionResult;

        const student = await trx('students')
          .select('id', 'student_number', 'deleted_at')
          .where({ id: studentId })
          .forUpdate()
          .first<StudentWithdrawalDbRow>();
        if (!student)
          return { outcome: 'missing', sessionsEnded: 0 } satisfies AccountDeletionResult;
        if (student.deleted_at !== null) {
          return { outcome: 'already_deleted', sessionsEnded: 0 } satisfies AccountDeletionResult;
        }

        const login = await trx('users')
          .select('id', 'email', 'full_name')
          .where({ id: found.user_id })
          .forUpdate()
          .first<LoginSnapshotDbRow>();
        if (!login) return { outcome: 'missing', sessionsEnded: 0 } satisfies AccountDeletionResult;

        const account = await trx('student_accounts')
          .where({ id: accountId })
          .forUpdate()
          .first<AccountDbRow>();
        if (!account)
          return { outcome: 'missing', sessionsEnded: 0 } satisfies AccountDeletionResult;

        // Counted before the revocation, because the number is what the office reads afterwards: it is
        // the difference between "nobody was signed in" and "the student was using the system while
        // their account was withdrawn".
        const sessionsEnded = Number(
          (
            await trx('refresh_tokens')
              .where({ user_id: account.user_id })
              .whereNull('revoked_at')
              .count('id as count')
              .first<CountDbRow>()
          )?.count ?? 0,
        );

        await trx('account_deletions').insert({
          user_id: account.user_id,
          student_id: studentId,
          email: login.email,
          full_name: login.full_name,
          student_number: student.student_number,
          account_status: account.status,
          deleted_by: administratorId,
          // The capacity, frozen. This route is reachable only behind `requireRole('admin')`, and the
          // column exists so that stays true of the record even after the administrator's own row is
          // gone and `deleted_by` has been set to NULL beneath it.
          deleted_by_role: 'admin',
        });

        await trx('students').where({ id: studentId }).update({ deleted_at: trx.fn.now() });
        await trx('users').where({ id: account.user_id }).update({ is_active: false });
        await trx('refresh_tokens')
          .where({ user_id: account.user_id })
          .whereNull('revoked_at')
          .update({ revoked_at: trx.fn.now() });

        return { outcome: 'deleted', sessionsEnded } satisfies AccountDeletionResult;
      });
    },

    /**
     * Bring a withdrawn account back, in the same lock order the withdrawal used.
     *
     * Two columns invert and nothing else is written. There is no ledger row for a restoration because
     * there is nothing to record about a destruction that was undone - `account_deletions` lists what
     * the office removed, and the shelf hides an entry whose roster row came back for exactly that
     * reason; the entry survives, one deletion deep in the history, and reappears if the student is
     * withdrawn again.
     *
     * `is_active` is re-derived from the account's status rather than remembered. A restore is the office
     * changing its mind about hiding a student, not about the verdict on them: a `disabled` account came
     * back disabled and still cannot sign in, and the only other status that ever refused a login is one
     * this route has no authority to set.
     *
     * Sessions are not re-issued. The withdrawal revoked them and the student's token is gone; signing
     * in again is the restore working as intended, not a step this transaction owes anybody.
     */
    async restoreAccount({ accountId, studentId }) {
      return db.transaction(async (trx) => {
        const student = await trx('students')
          .select('id', 'student_number', 'deleted_at')
          .where({ id: studentId })
          .forUpdate()
          .first<StudentWithdrawalDbRow>();
        if (!student) return { outcome: 'missing' } satisfies AccountRestoreResult;
        if (student.deleted_at === null) {
          return { outcome: 'not_deleted' } satisfies AccountRestoreResult;
        }

        const account = await trx('student_accounts')
          .where({ id: accountId })
          .forUpdate()
          .first<AccountDbRow>();
        if (!account) return { outcome: 'missing' } satisfies AccountRestoreResult;

        await trx('students').where({ id: studentId }).update({ deleted_at: null });
        await trx('users')
          .where({ id: account.user_id })
          .update({ is_active: account.status !== 'disabled' });

        return { outcome: 'restored' } satisfies AccountRestoreResult;
      });
    },

    /**
     * Erase a student and every record they own, in the order the foreign keys demand.
     *
     * The locks are `deleteAccount`'s and in its order - the roster row, then the login, then the
     * account - because the question this path asks ("what did they own?") has to be answered while
     * nothing else can be mid-flight on those rows. A submission that arrived after the read would be
     * a row left behind; the held `FOR UPDATE` on `students` is what makes that impossible, since every
     * writer of the five dependent tables takes that same lock.
     *
     * The deletions then run from the leaves inward: the gate log and the visit book, then the
     * credential ledger and the register, then the print attempts, the replacement filings, the
     * decisions, the plastic, the requests, the paperwork, and the two identity rows last. `visitors`
     * is deleted rather than left to a referential action on purpose - `reject_visitor_pass_write`
     * guards UPDATE only, so a plain delete is the honest statement of what the office chose.
     *
     * Every append-only table is reached with its own ticket, set one row at a time
     * (`app.erase_rfid_of` per card, `app.purge_card_of` per printed card, `app.purge_of` per request),
     * which is what makes the erasure bounded to this student's rows rather than a session-wide
     * permission. The assignment ledger is walked successor-first: `replacement_of_assignment_id`
     * RESTRICTs the removal of the row it names, so a card whose credential was replaced later is
     * erased after the newer card, and a chain that leaves this student's set is refused instead.
     *
     * The ledger row is written before anything is destroyed, exactly as `deleteAccount` does it, and
     * `account_deletions` keeps no door - the record of the erasure is not itself erasable.
     */
    async purgeAccount({ accountId, studentId, administratorId }) {
      return db.transaction(async (trx) => {
        const student = await trx('students')
          .where({ id: studentId })
          .forUpdate()
          .first<StudentDbRow>();
        if (!student) return { outcome: 'missing' } satisfies AccountPurgeResult;

        const account = await trx('student_accounts')
          .where({ id: accountId })
          .forUpdate()
          .first<AccountDbRow>();
        if (!account) return { outcome: 'missing' } satisfies AccountPurgeResult;

        const login = await trx('users')
          .select('id', 'email', 'full_name')
          .where({ id: account.user_id })
          .forUpdate()
          .first<LoginSnapshotDbRow>();
        if (!login) return { outcome: 'missing' } satisfies AccountPurgeResult;

        // Everything the student owns, read before the first row goes, because the counts in the
        // answer are the receipt for the destruction and a cascade would have already taken them.
        const applicationRows = await trx('id_applications')
          .where({ student_id: studentId })
          .select<{ id: string }[]>('id');
        const applicationIds = applicationRows.map((row) => row.id);

        const documentRows = await trx('student_documents')
          .where({ student_id: studentId })
          .select<{ storage_key: string }[]>('storage_key');

        const cardRows = await trx('id_records')
          .where((query) => {
            query.where({ student_id: studentId });
            if (applicationIds.length > 0) query.orWhereIn('application_id', applicationIds);
          })
          .select<{ id: string }[]>('id');
        const cardIds = cardRows.map((row) => row.id);

        const assignmentRows = await trx('rfid_assignments')
          .where({ student_id: studentId })
          .select<AssignmentLinkDbRow[]>('id', 'rfid_card_id', 'replacement_of_assignment_id');
        const rfidCardIds = [...new Set(assignmentRows.map((row) => row.rfid_card_id))];

        const printEvents = await countIn(trx, 'id_print_events', 'id_record_id', cardIds);
        const filings = await countWhere(trx, 'replacement_requests', (query) => {
          query.where({ student_id: studentId });
          if (cardIds.length > 0) query.orWhereIn('id_record_id', cardIds);
          if (applicationIds.length > 0)
            query.orWhereIn('resulting_application_id', applicationIds);
        });
        const history = await countIn(
          trx,
          'application_status_history',
          'application_id',
          applicationIds,
        );
        const visits = await countIn(trx, 'visitors', 'rfid_card_id', rfidCardIds);
        const gateEvents = await countIn(trx, 'campus_events', 'card_id', rfidCardIds);

        const counts: AccountPurgeCounts = {
          applications: applicationIds.length,
          documents: documentRows.length,
          statusHistory: history,
          cards: cardIds.length,
          printEvents,
          replacementRequests: filings,
          rfidCards: rfidCardIds.length,
          rfidAssignments: assignmentRows.length,
          visits,
          gateEvents,
        };

        // The two things an erasure still refuses, both about a link that runs *outward* from this
        // student. A row owned by somebody else that names one of these as its predecessor is that
        // person's history, and RESTRICT is the schema refusing to move it - so the office is told to
        // erase the newer row first rather than handed a 500 from the constraint.
        if (cardIds.length > 0) {
          const stranded = await trx('id_records')
            .whereIn('replaced_from_record_id', cardIds)
            .whereNotIn('id', cardIds)
            .first('id');
          if (stranded) return { outcome: 'refused', which: 'card_successor', counts };
        }

        if (assignmentRows.length > 0) {
          const chained = await trx('rfid_assignments')
            .whereIn(
              'replacement_of_assignment_id',
              assignmentRows.map((row) => row.id),
            )
            .whereNotIn('rfid_card_id', rfidCardIds)
            .first('id');
          if (chained) return { outcome: 'refused', which: 'assignment_successor', counts };
        }

        const sessionsEnded = Number(
          (
            await trx('refresh_tokens')
              .where({ user_id: account.user_id })
              .whereNull('revoked_at')
              .count('id as count')
              .first<CountDbRow>()
          )?.count ?? 0,
        );

        await trx('account_deletions').insert({
          user_id: account.user_id,
          student_id: studentId,
          email: login.email,
          full_name: login.full_name,
          student_number: student.student_number,
          account_status: account.status,
          deleted_by: administratorId,
          deleted_by_role: 'admin',
        });

        for (const cardId of orderCardsForErasure(assignmentRows)) {
          await trx.raw("select set_config('app.erase_rfid_of', ?, true)", [cardId]);

          // The same dependant-first order `rfid-cards/:id/purge` walks, one ticket at a time: the
          // passage, the booking, the credential, then the plastic itself.
          await trx('campus_events').where({ card_id: cardId }).del();
          await trx('visitors').where({ rfid_card_id: cardId }).del();
          await trx('rfid_assignments').where({ rfid_card_id: cardId }).del();
          await trx('rfid_cards').where({ id: cardId }).del();
        }

        for (const cardId of cardIds) {
          await trx.raw("select set_config('app.purge_card_of', ?, true)", [cardId]);
          await trx('id_print_events').where({ id_record_id: cardId }).del();
        }

        // Un-guarded tables, so one statement each: the filings (which name the student, a card or a
        // request), then the decisions per request under its ticket, then the plastic, the requests and
        // the uploads. `student_documents` goes by name rather than by the application cascade because
        // a picture filed without a request has no parent to fall out with.
        await trx('replacement_requests')
          .where((query) => {
            query.where({ student_id: studentId });
            if (cardIds.length > 0) query.orWhereIn('id_record_id', cardIds);
            if (applicationIds.length > 0)
              query.orWhereIn('resulting_application_id', applicationIds);
          })
          .del();

        for (const applicationId of applicationIds) {
          await trx.raw("select set_config('app.purge_of', ?, true)", [applicationId]);
          await trx('application_status_history').where({ application_id: applicationId }).del();
        }

        if (cardIds.length > 0) await trx('id_records').whereIn('id', cardIds).del();
        if (applicationIds.length > 0) {
          await trx('id_applications').whereIn('id', applicationIds).del();
        }
        await trx('student_documents').where({ student_id: studentId }).del();

        // The identity last, in the order the delete rule expects: the login first so its cascades
        // take `student_accounts` and `refresh_tokens`, and the roster row only once it holds no child.
        await trx('users').where({ id: account.user_id }).del();
        await trx('students').where({ id: studentId }).del();

        return {
          outcome: 'purged',
          counts,
          sessionsEnded,
          storageKeys: [
            ...documentRows.map((row) => row.storage_key),
            ...(student.profile_photo_key ? [student.profile_photo_key] : []),
          ],
        } satisfies AccountPurgeResult;
      });
    },

    /**
     * Read the ledger back.
     *
     * The join is LEFT because `deleted_by` is nullable by design: it is the column an
     * `ON DELETE SET NULL` writes into when the administrator who ordered the deletion is later
     * deleted themselves. An inner join would make that row unreadable, which is the opposite of
     * what an append-only record of destruction is for - so a deletion signed by someone who has
     * left the school is returned with a capacity and no name, and the screen says so.
     *
     * `full_name` is aliased rather than selected bare because both tables have that column and the
     * ledger's copy is the student's, not the administrator's; the unqualified name would be
     * ambiguous, and the row being read would depend on which table PostgreSQL resolved first.
     *
     * Both `whereRaw` clauses are in `base()` rather than on the page, because the same set has to
     * answer both questions. A predicate on the rows only would page an operator past entries the
     * `total` counted, and one on the count only would advertise rows no page contains.
     *
     * - Restored accounts come off the shelf. A ledger entry whose roster row is back on file
     *   describes an act the office undid, and the screen lists accounts that are *not* there. The
     *   entry is not deleted - it cannot be, and should not be - it simply stops being the newest word
     *   about a present student.
     * - Only the newest entry per student survives. Delete, restore, delete again is a legitimate
     *   history and produces two rows for one person; the shelf is a list of accounts, so the older
     *   one waits in the table. The comparison is the row-value form of the same `(deleted_at, id)`
     *   pair the `ORDER BY` below uses, which is what makes "no row here sorts later than me" mean
     *   exactly one row per student rather than one per instant.
     *
     * `restorable` is the third question and the only one with no hard delete to answer it. An entry
     * from before 2026-11-30 names a student whose rows are physically gone, so the shelf shows the
     * fact with no buttons; an entry from after it names a withdrawn row that is still on the table,
     * and Restore and Delete forever are what that row can be turned into.
     */
    async deletedAccounts({ limit, offset }) {
      const base = () =>
        db('account_deletions')
          .leftJoin('users', 'users.id', 'account_deletions.deleted_by')
          .whereRaw(
            `NOT EXISTS (
               SELECT 1 FROM students still_here
                WHERE still_here.id = account_deletions.student_id
                  AND still_here.deleted_at IS NULL
             )`,
          )
          .whereRaw(
            `NOT EXISTS (
               SELECT 1 FROM account_deletions newer
                WHERE newer.student_id = account_deletions.student_id
                  AND (newer.deleted_at, newer.id) >
                      (account_deletions.deleted_at, account_deletions.id)
             )`,
          );

      const [rows, countResult] = await Promise.all([
        base()
          .select(
            'account_deletions.id',
            'account_deletions.user_id',
            'account_deletions.student_id',
            'account_deletions.email',
            'account_deletions.full_name',
            'account_deletions.student_number',
            'account_deletions.account_status',
            'account_deletions.deleted_by',
            'account_deletions.deleted_by_role',
            'account_deletions.deleted_at',
            'users.full_name as deleted_by_full_name',
            db.raw(
              `EXISTS (
                 SELECT 1 FROM students withdrawn
                  WHERE withdrawn.id = account_deletions.student_id
                    AND withdrawn.deleted_at IS NOT NULL
               ) as restorable`,
            ),
          )
          .orderBy('account_deletions.deleted_at', 'desc')
          .orderBy('account_deletions.id', 'desc')
          .limit(limit)
          .offset(offset) as unknown as Promise<AccountDeletionDbRow[]>,
        base().count('account_deletions.id as count').first<CountDbRow>(),
      ]);

      return {
        items: rows.map(toDeletionRow),
        total: Number(countResult?.count ?? 0),
      };
    },
  };
}
