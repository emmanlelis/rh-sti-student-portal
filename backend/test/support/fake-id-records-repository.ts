import { randomUUID } from 'node:crypto';
import {
  EMPTY_CARD_BACK_DEFAULTS,
  HANDED_OVER_ID_RECORD_STATUSES,
  ID_RECORD_LIVE_STATUSES,
  PRINTABLE_ID_RECORD_STATUSES,
  type ApplicationStatus,
  type ApplicationType,
  type CardFraming,
  type CardStampRow,
  type IdRecordIssueType,
  type IdRecordStatus,
  type PrincipalSignature,
  type PrintEventResult,
  type ReplacementRequestStatus,
  type StudentAccountStatus,
} from '@rh-sti/shared';

import type { StudentLookup } from '../../src/modules/applications/service.js';
import type {
  BackOutcome,
  BackWrite,
  DeactivateOutcome,
  DeactivateWrite,
  FirstIssueOutcome,
  FirstIssueWrite,
  FramingOutcome,
  FramingWrite,
  IdRecordCardBack,
  IdRecordFilter,
  IdRecordFraming,
  IdRecordQueueResult,
  IdRecordQueueRow,
  IdRecordRow,
  IdRecordsRepository,
  IssueCandidate,
  LrnOutcome,
  LrnWrite,
  MeStudentRow,
  PrintEventRow,
  PrintOutcome,
  PrintWrite,
  ReadyApplicationRow,
  ReadyOutcome,
  ReadyWrite,
  ReleaseOutcome,
  ReleaseWrite,
  StandingCardBack,
  StudentApplicationRow,
  WaitingToPrintFilter,
  WaitingToPrintResult,
  WaitingToPrintRow,
} from '../../src/modules/id-records/repository.js';
import type { ApplicationRow } from '../../src/modules/applications/repository.js';
import type { StudentRow } from '../../src/modules/students/repository.js';
import type { FakeApplicationsRepository } from './fake-applications-repository.js';

/**
 * In-memory stand-in for `id_records` as Group 4's surface sees it.
 *
 * The fake is handed the applications fake and the students port because creation decides almost
 * nothing on its own: whether the application is approved, whether it is a first issue, who it
 * belongs to and what number the card carries are all facts living in those rows. Answering from a
 * private copy of the world would let a test pass on a state the real repository cannot produce.
 *
 * It reproduces eleven rules that are not stated in any service:
 *
 * - one card per application, which `id_records_application_unique` enforces for real;
 * - one live card per student, keyed on `id_records.student_id` exactly as
 *   `id_records_one_live_per_student` is, so a row whose copy names a student blocks that student's
 *   next card here the way it does in PostgreSQL - and a row whose copy names somebody else does
 *   not, however its application reads;
 * - a card whose application is gone is invisible, because every display read joins and no left join
 *   exists in the real queries;
 * - `id_number` copied from the roster row, because there is no generator to imitate;
 * - the application moving to `for_printing`, with the transition recorded, in the same write as the
 *   card it produced - and neither on a re-POST, because the idempotent exit returns first;
 * - a print attempt appended to the log whether it succeeded or not, numbered per card the way
 *   `id_print_events_attempt_unique` numbers them, with only the first successful attempt moving the
 *   card and no attempt ever reversing a status;
 * - readiness moving the card and the application together, refusing a `printed` card whose log holds
 *   no success, writing nothing at all for a pair that is already ready, and alarming on the split
 *   and mismatched pairs the transaction's locks are what make impossible;
 * - release moving the same pair one step further, writing the card's timestamp and attribution in
 *   the same step, replaying a hand-over without touching the stamp it carries or adding a second
 *   line, and treating an application that moved past `released` into `replacement_requested` as the
 *   same completed fact rather than as a split;
 * - withdrawal moving the card alone, keeping the hand-over it carries, refusing the four statuses
 *   that never left the office's hands or were already closed another way, replaying a withdrawal
 *   without dating it a second time, and refusing a card an open replacement request is already
 *   closing - with `issued`, `withdrawn` and `rejected` not counted as open, which is the
 *   `replacement_requests` CHECK's distinction rather than this file's;
 * - creation refusing a withdrawn roster row and an account that is not `verified`, read from the
 *   identity fake rather than from a flag of this fake's own, so a fixture that leaves the account
 *   pending gets the refusal the real join returns and a fixture that verifies it through the
 *   account route gets the card - and honouring the office stamp, which is the one application
 *   whose student has no login to have verified;
 * - framing accepted only on the three statuses a printer will take, refused without writing on the
 *   other three, and always written as two whole transforms - a `null` in the request clears that
 *   box's three columns rather than leaving the previous numbers in place.
 *
 * What it does not reproduce is locking. Two calls in one Node process cannot interleave inside a
 * transaction, so {@link FakeIdRecordsRepository.loseUniqueRace} and
 * {@link FakeIdRecordsRepository.atInsert} exist only to exercise the service's constraint mapping -
 * the winner committed by the first, the violation raised by the second, in the one window where a
 * real second writer can still land. {@link FakeIdRecordsRepository.loseAttemptNumberRace} is the
 * print log's version of the same stand-in. The real races are in the concurrency suite.
 */
export type FakeIdRecord = {
  readonly idRecordId: string;
  readonly idNumber: string;
  /** `id_records.student_id` - the copy, which is what the live-card index is built over. */
  readonly cardStudentId: string;
  /** `id_applications.student_id` - the owner, which is what every display read reports. */
  readonly applicationStudentId: string;
  readonly applicationId: string;
  readonly issueType: IdRecordIssueType;
  readonly replacedFromRecordId: string | null;
  cardStatus: IdRecordStatus;
  readonly createdAt: Date;
  updatedAt: Date;
  /**
   * The three columns `id_records_release_metadata_coherent` ties to a `released` status: when the
   * card left, who handed it over, and in whose capacity. Only {@link
   * FakeIdRecordsRepository.releaseRecord} fills them, which is what makes a replay's preservation of
   * the first call's stamp something a unit test can actually measure.
   */
  releasedAt: Date | null;
  releasedBy: string | null;
  releasedByRole: string | null;
  /**
   * The three columns `id_records_deactivation_metadata_coherent` ties to a `deactivated` status, and
   * the mirror image of the three above it: only {@link FakeIdRecordsRepository.deactivateRecord}
   * fills them, and it never reads or clears the release trio, which is what makes "the withdrawal
   * keeps the hand-over" a measurement rather than an assertion about this fake's own fields.
   */
  deactivatedAt: Date | null;
  deactivatedBy: string | null;
  deactivatedByRole: string | null;
  /**
   * The two framings, as the six `id_records_*_framing_whole` columns hold them - each one either a
   * complete `{ zoom, offsetX, offsetY }` or `null`, never a partial box, because the CHECK refuses
   * the half and the service clamps the whole. Only {@link FakeIdRecordsRepository.setFraming} writes
   * them, so a test that asserts a card still prints the student's upload is asserting the column is
   * absent rather than that it happens to hold the identity numbers.
   */
  photoFraming: CardFraming | null;
  signatureFraming: CardFraming | null;
  /**
   * The three columns the desk writes when it signs and stamps the back of this card.
   *
   * All of them are an absence until someone writes one, which is what the columns' nullability means
   * on the real table: the card prints the school's standing Principal, the school's standing grid, and
   * no ink at all. Only {@link FakeIdRecordsRepository.setBack} writes them, and it writes all three,
   * so a test that says a card was never signed finds the field genuinely empty rather than holding a
   * value some other hook happened to leave there.
   */
  principalName: string | null;
  principalSignature: PrincipalSignature | null;
  stampRows: readonly CardStampRow[] | null;
  /**
   * `id_records.lrn`, as the one column holds it: the twelve digits the desk keyed, or an absence.
   *
   * Every card starts without one, which is the state of every card printed before the column existed
   * and the state of the released cards the office is catching up on. Only {@link
   * FakeIdRecordsRepository.setLrn} writes it, and it writes it at any status - the framing and the
   * back above refuse a released card and this does not, which is the whole difference between them.
   */
  lrn: string | null;
};

/** The driver error a unique index raises, shaped the way `isUniqueViolation` reads it. */
function uniqueViolation(constraint: string): Error & { code: string; constraint: string } {
  const error = new Error(
    `duplicate key value violates unique constraint "${constraint}"`,
  ) as Error & { code: string; constraint: string };
  error.code = '23505';
  error.constraint = constraint;
  return error;
}

function isLive(status: string): boolean {
  return (ID_RECORD_LIVE_STATUSES as readonly string[]).includes(status);
}

function isPrintable(status: string): boolean {
  return (PRINTABLE_ID_RECORD_STATUSES as readonly string[]).includes(status);
}

function isHandedOver(status: string): boolean {
  return (HANDED_OVER_ID_RECORD_STATUSES as readonly string[]).includes(status);
}

/**
 * The student-side eligibility the issuance gate reads, answered from the identity fake's own
 * arrays.
 *
 * `FakeAuthRepository` satisfies this structurally, which is the point: the account status is the
 * row `recordAccountDecision` writes and the withdrawal is the hook `deleteStudent` leaves, so a unit
 * test earns a verified student the way the API earns one - through the account route - and the
 * fake cannot be coaxed into an eligibility the real left join would refuse.
 */
export type FakeStudentEligibility = {
  accountStatusFor(studentId: string): StudentAccountStatus | null;
  deletedAtFor(studentId: string): Date | null;
  /**
   * The roster row read without the hide.
   *
   * `findIssueCandidate` joins `students` and selects its `deleted_at` instead of filtering on it, and
   * `createFirstIssue` locks the row by id, so both see a withdrawn student and refuse on the mark. The
   * fake's `findById` cannot be that read - it stands for the SQL built on the hidden-rows-off base
   * query, which is what every *list* in this file needs.
   */
  rosterRowFor(studentId: string): StudentRow | null;
};

/** One row of the replacement ledger, as far as a withdrawal needs to see it. */
export type FakeReplacementRequest = {
  readonly idRecordId: string;
  readonly requestId: string;
  readonly status: ReplacementRequestStatus;
};

/** One row of the print log, as `id_print_events` holds it. */
export type FakePrintEvent = {
  readonly id: string;
  readonly idRecordId: string;
  readonly attempt: number;
  readonly result: PrintEventResult;
  readonly note: string | null;
  readonly occurredAt: Date;
  readonly performedBy: string;
  readonly performedByRole: string;
};

/** The log row as the repository hands it to the service - the columns the response carries. */
function toEventRow(event: FakePrintEvent): PrintEventRow {
  return {
    id: event.id,
    idRecordId: event.idRecordId,
    attempt: event.attempt,
    result: event.result,
    note: event.note,
    occurredAt: event.occurredAt,
  };
}

export class FakeIdRecordsRepository implements IdRecordsRepository {
  readonly cards: FakeIdRecord[] = [];

  /** Every creation attempted, in order, including the ones this fake refused. */
  readonly writes: FirstIssueWrite[] = [];

  /** Every print attempt attempted, including the ones refused, in the order they arrived. */
  readonly printWrites: PrintWrite[] = [];

  /** Every readiness request attempted, including the ones refused, in the order they arrived. */
  readonly readyWrites: ReadyWrite[] = [];

  /** Every hand-over attempted, including the ones refused, in the order they arrived. */
  readonly releaseWrites: ReleaseWrite[] = [];

  /** Every withdrawal attempted, including the ones refused, in the order they arrived. */
  readonly deactivateWrites: DeactivateWrite[] = [];

  /** Every framing save attempted, including the ones refused, in the order they arrived. */
  readonly framingWrites: FramingWrite[] = [];

  /** Every back save attempted, including the ones refused, in the order they arrived. */
  readonly backWrites: BackWrite[] = [];

  /** Every LRN keying attempted, including the one for a card that is not a row here. */
  readonly lrnWrites: LrnWrite[] = [];

  /**
   * The school's standing back, as `card_back_defaults` would hold it.
   *
   * Three absences at first, because the real table is created empty and nothing seeds it - which is
   * the state every card printed before this feature, and the state a test that does not care about
   * the standing record should not have to undo. {@link signStandingBack} is how a test files ink.
   */
  standingBackState: StandingCardBack = { ...EMPTY_CARD_BACK_DEFAULTS };

  /** Every standing-back save attempted, in the order they arrived. */
  readonly standingBackWrites: StandingCardBack[] = [];

  /**
   * The rows `replacement_requests` holds for these cards, as {@link
   * FakeIdRecordsRepository.addReplacementRequest} and the real Stage A leave them.
   *
   * Three columns: which card the request names, which ledger row names it, and the status it carries.
   * The withdrawal reads none of them - the owner's ruling of 2026-11-24 took the guard out - and the
   * list exists so a test can say the request the student filed is still filed, at any of the four
   * statuses, after the office stops the card.
   */
  readonly replacementLedger: FakeReplacementRequest[] = [];

  /**
   * Test hook: file a replacement request against a card, in the status the caller names.
   *
   * Group 5B's own writers live in a different fake, and a test about the withdrawal needs the ledger row
   * the card has next to it - which is the row the withdrawal no longer reads, so the hook exists to
   * prove that: a request filed at any status is left exactly as it was. `id` defaults to a fresh uuid
   * because a test asserting the id it filed is asserting nothing; pass one when the response has to be
   * matched against a known request.
   */
  addReplacementRequest(
    idRecordId: string,
    status: ReplacementRequestStatus,
    requestId?: string,
  ): string {
    const id = requestId ?? randomUUID();
    this.replacementLedger.push({ idRecordId, requestId: id, status });
    return id;
  }

  /**
   * Which RFID credential the holder is wearing, read the way the card queue reads it.
   *
   * The queue joined `rfid_assignments` in SQL for the owner's ruling of 2026-11-23 - tagging a card
   * writes nothing onto it - so this fake asks the same question of the register's own fake rather than
   * storing a second answer. `make-test-app.ts` wires it to the RFID fake's own ledger, which means a
   * test that tags a student through `POST /rfid-assignments` sees the card report the tag; left
   * alone, nobody in the process holds a credential, which is the honest default.
   */
  liveCredentialOf: (studentId: string) => Promise<{ readonly id: string } | null> = async () =>
    null;

  /** The print log, oldest entry first - what `id_print_events` holds for these cards. */
  readonly printEvents: FakePrintEvent[] = [];

  /**
   * Test hook: the insert dies on a named unique index, as a concurrent winner's does.
   *
   * A name outside the two the service explains (`id_records_application_unique`,
   * `id_records_one_live_per_student`) is what a unit test uses to check that an unrelated
   * violation is re-thrown rather than converted into a conflict.
   */
  loseUniqueRace: string | null = null;

  /**
   * Test hook: change the world between the service's unlocked pre-reads and the reads this fake
   * performs when it is "inside" the transaction.
   *
   * A single process cannot interleave two transactions, so this is how a unit test reaches the
   * guards that exist because a pre-read can be stale - an application moved out from under the
   * caller, a card issued by somebody else in between. The real version of each is a second writer,
   * which the integration and concurrency suites ask PostgreSQL about.
   */
  interfereWithCreate: ((write: FirstIssueWrite) => void | Promise<void>) | null = null;

  /**
   * Test hook: run in place of the `INSERT`, after every guard above has been answered.
   *
   * This is where a unit test can be the second writer - commit the row the index will refuse on and
   * raise the violation it raises - which is the window the service's constraint mapping exists for.
   * `interfereWithCreate` lands too early for that: the transaction's own reads would simply see the
   * winner and report `already_created` instead of losing.
   */
  atInsert: ((write: FirstIssueWrite) => void | Promise<void>) | null = null;

  /**
   * Test hook: the attempt insert dies on `id_print_events_attempt_unique`.
   *
   * The print log's version of {@link loseUniqueRace}. It stands in for a writer that took an attempt
   * number without taking the card lock that makes counting them safe, which is the one way the
   * constraint can fire behind a transaction that already holds that lock - so the mapping it tests
   * is the alarm, not a refusal any request can reach.
   */
  loseAttemptNumberRace = false;

  constructor(
    private readonly applications: FakeApplicationsRepository,
    private readonly students: StudentLookup,
    private readonly eligibility: FakeStudentEligibility,
  ) {}

  /**
   * Test hook: a card row in a state no implemented route reaches, e.g. `replaced`.
   *
   * `released` is reachable here now - print, then readiness, then {@link releaseRecord}, all through
   * the routes - so a card handed over by this hook is a row the constraint would refuse to store: it
   * carries the status with no timestamp and no attribution beside it. Use the workflow for a card
   * whose release is the thing being asserted, and this hook only for a card whose *refusal* is.
   */
  addCard(options: {
    applicationId: string;
    applicationStudentId: string;
    cardStudentId?: string;
    cardStatus?: IdRecordStatus;
    idNumber?: string;
    issueType?: IdRecordIssueType;
    replacedFromRecordId?: string | null;
    createdAt?: Date;
  }): FakeIdRecord {
    const created = options.createdAt ?? new Date();
    const card: FakeIdRecord = {
      idRecordId: randomUUID(),
      idNumber: options.idNumber ?? '2026-00001',
      cardStudentId: options.cardStudentId ?? options.applicationStudentId,
      applicationStudentId: options.applicationStudentId,
      applicationId: options.applicationId,
      issueType: options.issueType ?? 'new',
      replacedFromRecordId: options.replacedFromRecordId ?? null,
      cardStatus: options.cardStatus ?? 'pending_print',
      createdAt: created,
      updatedAt: created,
      // Nothing has been handed over, which is the second branch of the constraint rather than the
      // first: an absent stamp, not an empty one.
      releasedAt: null,
      releasedBy: null,
      releasedByRole: null,
      // The same absence on the other side: a card that has not been withdrawn is in the branch that
      // forbids a withdrawal record, not in the one that requires it.
      deactivatedAt: null,
      deactivatedBy: null,
      deactivatedByRole: null,
      // Nobody has looked at the two boxes yet, which the columns hold as an absence rather than as
      // `{ zoom: 1, offsetX: 0, offsetY: 0 }`.
      photoFraming: null,
      signatureFraming: null,
      // The back is blank in the same sense: nobody at the desk has named a Principal, drawn ink or
      // typed a stamp row onto this card yet.
      principalName: null,
      principalSignature: null,
      stampRows: null,
      // No number keyed at the desk yet - which is what every card in the school's history was before
      // the column existed, and why the student's virtual ID prints the LRN line empty.
      lrn: null,
    };
    this.cards.push(card);
    return card;
  }

  /** Test hook: overwrite columns of a card row, as a writer outside this system would. */
  editCard(idRecordId: string, patch: Partial<FakeIdRecord>): void {
    const index = this.cards.findIndex((card) => card.idRecordId === idRecordId);
    if (index !== -1 && this.cards[index]) {
      this.cards[index] = { ...this.cards[index]!, ...patch };
    }
  }

  /** Test hook: delete a card row, the corruption that makes an application's card disappear. */
  removeCard(idRecordId: string): void {
    const index = this.cards.findIndex((card) => card.idRecordId === idRecordId);
    if (index !== -1) this.cards.splice(index, 1);
  }

  /** The application behind a card, which every display read joins and therefore requires. */
  private async applicationOf(card: FakeIdRecord): Promise<ApplicationRow | null> {
    // Unfiltered on purpose: `cardQuery()` joins the row whatever the office did to it, so a card
    // whose request sits in Recently Deleted is still the card its owner has.
    return this.applications.rowById(card.applicationId);
  }

  /** The six columns as the row carries them, both boxes or neither. */
  private framingOf(card: FakeIdRecord): IdRecordFraming {
    return { photo: card.photoFraming, signature: card.signatureFraming };
  }

  /** The three back columns as the row carries them, each one a value or an absence. */
  private backOf(card: FakeIdRecord): IdRecordCardBack {
    return {
      principalName: card.principalName,
      principalSignature: card.principalSignature,
      stampRows: card.stampRows,
    };
  }

  /**
   * The card as a joined row reads it: the owner is the application's student, not the copy on the
   * card. A missing application makes the card invisible, as the inner join does.
   */
  private async toRow(card: FakeIdRecord): Promise<IdRecordRow | null> {
    const application = await this.applicationOf(card);
    if (!application) return null;

    return {
      id: card.idRecordId,
      idNumber: card.idNumber,
      studentId: application.studentId,
      applicationId: card.applicationId,
      issueType: card.issueType,
      replacedFromRecordId: card.replacedFromRecordId,
      status: card.cardStatus,
      framing: this.framingOf(card),
      cardBack: this.backOf(card),
      lrn: card.lrn,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
    };
  }

  /** As {@link toRow}, but the owner is asserted rather than joined: the live-card conflict. */
  private toClaimedRow(card: FakeIdRecord): IdRecordRow {
    return {
      id: card.idRecordId,
      idNumber: card.idNumber,
      studentId: card.cardStudentId,
      applicationId: card.applicationId,
      issueType: card.issueType,
      replacedFromRecordId: card.replacedFromRecordId,
      status: card.cardStatus,
      framing: this.framingOf(card),
      cardBack: this.backOf(card),
      lrn: card.lrn,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
    };
  }

  async findByApplicationId(applicationId: string): Promise<IdRecordRow | null> {
    const card = this.cards.find((row) => row.applicationId === applicationId);
    return card ? this.toRow(card) : null;
  }

  async listByStudent(studentId: string): Promise<readonly IdRecordRow[]> {
    const rows: IdRecordRow[] = [];
    for (const card of [...this.cards].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    )) {
      // Keyed on the application's student, so a card whose copy claims this student but belongs to
      // somebody else's application is not reported as theirs.
      const row = await this.toRow(card);
      if (row && row.studentId === studentId) rows.push(row);
    }
    return rows;
  }

  async findLiveByStudent(studentId: string): Promise<IdRecordRow | null> {
    // Keyed on the copy, because that is the column the partial index is built over; a card the
    // join would not show still blocks the insert, and this is the read that has to predict it.
    const live = this.cards
      .filter((card) => card.cardStudentId === studentId && isLive(card.cardStatus))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    const card = live[0];
    return card ? this.toClaimedRow(card) : null;
  }

  async findIssueCandidate(applicationId: string): Promise<IssueCandidate | null> {
    const application = await this.applications.findById(applicationId);
    if (!application) return null;

    // Unfiltered, because the SQL is a join and not the base query: the row is what the gate reads its
    // `deleted_at` from, so a withdrawn student has to arrive here to be refused rather than 404.
    const student = this.eligibility.rosterRowFor(application.studentId);
    if (!student) {
      // `id_applications.student_id` has a foreign key behind it, so the real join cannot produce a
      // candidate without a roster row. Null is the only answer inside what the database can say.
      return null;
    }

    return {
      applicationId: application.id,
      studentId: application.studentId,
      status: application.status,
      type: application.type,
      studentNumber: student.studentNumber,
      // The two columns the real query joins for: `students.deleted_at`, which the `StudentLookup`
      // view cannot carry, and the left-joined account, which is absent rather than blank when the
      // student has never registered one.
      deletedAt: this.eligibility.deletedAtFor(application.studentId),
      accountStatus: this.eligibility.accountStatusFor(application.studentId),
      source: application.source,
    };
  }

  async createFirstIssue(write: FirstIssueWrite): Promise<FirstIssueOutcome> {
    this.writes.push(write);
    await this.interfereWithCreate?.(write);

    const application = await this.applications.findById(write.applicationId);
    if (!application) return { kind: 'application_not_found' };

    // The roster row is read for the id the pre-read named, and the disagreement check comes after
    // it - the same order the real transaction takes its tiers, so a test that moves both rows gets
    // the same answer from the fake it gets from PostgreSQL.
    const student = this.eligibility.rosterRowFor(write.studentId);
    if (!student) {
      return { kind: 'student_not_found', studentId: application.studentId };
    }

    if (application.studentId !== write.studentId) {
      return { kind: 'application_disagreed', studentId: application.studentId };
    }

    const existing = this.cards.find((card) => card.applicationId === write.applicationId);
    if (existing) {
      const record = await this.toRow(existing);
      // The join found nothing, which means the application is gone - and it was just read above.
      if (!record) return { kind: 'application_not_found' };
      return { kind: 'already_created', record };
    }

    if (application.status !== 'approved' || application.type !== 'new') {
      return { kind: 'ineligible', status: application.status, type: application.type };
    }

    // The student's own half of eligibility, in the transaction's order - withdrawn before
    // unverified, both before the live-card question - so the fake predicts the same refusal the
    // locked reads would give.
    if (this.eligibility.deletedAtFor(student.id) !== null) {
      return { kind: 'student_deleted', studentId: student.id };
    }

    // The counter's stamp stands in for the account, read from the application row the same way the
    // locked transaction reads it - not from a flag of this fake's own, so a fixture gets the
    // exemption only by filing the request through the office door.
    if (application.source !== 'office') {
      const accountStatus = this.eligibility.accountStatusFor(student.id);
      if (accountStatus !== 'verified') {
        return { kind: 'student_not_verified', studentId: student.id, accountStatus };
      }
    }

    const live = this.cards.find(
      (card) =>
        (card.applicationId === write.applicationId || card.cardStudentId === write.studentId) &&
        isLive(card.cardStatus),
    );
    if (live) return { kind: 'student_has_live_card', record: this.toClaimedRow(live) };

    if (this.atInsert) await this.atInsert(write);

    if (this.loseUniqueRace) {
      // Stands in for the index, not for a guard: the refusal happens at the insert, after every
      // question above has been answered, which is exactly the window the service's mapping covers.
      const constraint = this.loseUniqueRace;
      this.loseUniqueRace = null;
      throw uniqueViolation(constraint);
    }

    const created = this.addCard({
      applicationId: application.id,
      applicationStudentId: application.studentId,
      idNumber: student.studentNumber,
      cardStatus: 'pending_print',
      issueType: 'new',
    });

    // The application moves with the card, and its transition is recorded beside it, because the
    // real transaction does both in the same commit as the insert. Keeping the three together is
    // what lets a unit test assert on the record rather than only on the status - and keeping the
    // `already_created` exit above free of them is what proves a re-POST adds neither a card nor a
    // second history row.
    this.applications.setStatus(application.id, 'for_printing');
    this.applications.history.append({
      applicationId: application.id,
      fromStatus: application.status,
      toStatus: 'for_printing',
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: null,
    });

    return { kind: 'created', record: this.toClaimedRow(created) };
  }

  async recordPrint(write: PrintWrite): Promise<PrintOutcome> {
    this.printWrites.push(write);

    const found = this.cards.find((card) => card.idRecordId === write.recordId);
    if (!found) return { kind: 'record_not_found' };

    if (!isPrintable(found.cardStatus)) {
      // Refused before the log, exactly as the transaction does: no event, no card write. A test that
      // wants the closed statuses reaches them with `addCard` or `editCard`, because no route in this
      // group writes one.
      return { kind: 'not_printable', status: found.cardStatus };
    }

    const counted = this.printEvents
      .filter((event) => event.idRecordId === write.recordId)
      .reduce((highest, event) => Math.max(highest, event.attempt), 0);
    const attempt = counted + 1;

    if (this.loseAttemptNumberRace) {
      this.loseAttemptNumberRace = false;
      throw uniqueViolation('id_print_events_attempt_unique');
    }

    const succeeded = write.result === 'printed_ok';
    const movesCard = succeeded && found.cardStatus === 'pending_print';
    if (movesCard) this.editCard(found.idRecordId, { cardStatus: 'printed' });

    const card = this.cards.find((row) => row.idRecordId === write.recordId)!;
    const event: FakePrintEvent = {
      id: randomUUID(),
      idRecordId: card.idRecordId,
      attempt,
      result: write.result,
      note: write.note,
      occurredAt: new Date(),
      performedBy: write.actorUserId,
      performedByRole: write.actorRole,
    };
    this.printEvents.push(event);

    if (!succeeded) {
      return {
        kind: 'failure_recorded',
        record: this.toClaimedRow(card),
        event: toEventRow(event),
      };
    }

    return {
      kind: movesCard ? 'printed' : 'reprint_recorded',
      record: this.toClaimedRow(card),
      event: toEventRow(event),
    };
  }

  async markReadyForRelease(write: ReadyWrite): Promise<ReadyOutcome> {
    this.readyWrites.push(write);

    const found = this.cards.find((card) => card.idRecordId === write.recordId);
    if (!found) return { kind: 'record_not_found' };

    const application = await this.applicationOf(found);
    if (!application) {
      // The inner join in the real read cannot produce a card without one, so a test that deletes the
      // application gets the same answer here as the transaction gives: an alarm, not a 404.
      return { kind: 'application_not_found', applicationId: found.applicationId };
    }

    if (found.cardStudentId !== application.studentId) {
      return {
        kind: 'student_disagreed',
        cardStudentId: found.cardStudentId,
        applicationStudentId: application.studentId,
      };
    }

    const cardStatus = found.cardStatus;
    const applicationStatus = application.status;
    const view = (status: ApplicationStatus): ReadyApplicationRow => ({
      id: application.id,
      applicationNumber: application.applicationNumber,
      status,
    });

    if (cardStatus === 'ready_for_release') {
      // The no-op and the split are decided together, exactly as the locked pair decides them: both
      // ready writes nothing at all, which is what a unit test checks by counting history rows.
      return applicationStatus === 'ready_for_release'
        ? {
            kind: 'already_ready',
            record: this.toClaimedRow(found),
            application: view(applicationStatus),
          }
        : { kind: 'split_state', cardStatus, applicationStatus };
    }

    if (cardStatus !== 'printed') {
      return { kind: 'card_not_releasable', status: cardStatus };
    }

    if (applicationStatus === 'ready_for_release') {
      return { kind: 'split_state', cardStatus, applicationStatus };
    }

    if (applicationStatus !== 'for_printing' && applicationStatus !== 'rfid_assigned') {
      return { kind: 'application_not_releasable', cardStatus, applicationStatus };
    }

    // The log is the evidence, so a card put into `printed` by `addCard` or `editCard` - rather than
    // by an attempt through `recordPrint` - is refused here the way the transaction refuses it.
    const succeeded = this.printEvents.some(
      (event) => event.idRecordId === write.recordId && event.result === 'printed_ok',
    );
    if (!succeeded) return { kind: 'no_successful_print', status: cardStatus };

    this.editCard(found.idRecordId, { cardStatus: 'ready_for_release' });
    this.applications.setStatus(application.id, 'ready_for_release');
    this.applications.history.append({
      applicationId: application.id,
      fromStatus: applicationStatus,
      toStatus: 'ready_for_release',
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: null,
    });

    const after = this.cards.find((card) => card.idRecordId === write.recordId)!;
    return {
      kind: 'ready',
      record: this.toClaimedRow(after),
      application: view('ready_for_release'),
    };
  }

  async releaseRecord(write: ReleaseWrite): Promise<ReleaseOutcome> {
    this.releaseWrites.push(write);

    const found = this.cards.find((card) => card.idRecordId === write.recordId);
    if (!found) return { kind: 'record_not_found' };

    const application = await this.applicationOf(found);
    if (!application) return { kind: 'application_not_found', applicationId: found.applicationId };

    if (found.cardStudentId !== application.studentId) {
      return {
        kind: 'student_disagreed',
        cardStudentId: found.cardStudentId,
        applicationStudentId: application.studentId,
      };
    }

    const cardStatus = found.cardStatus;
    const applicationStatus = application.status;
    const view = (status: ApplicationStatus): ReadyApplicationRow => ({
      id: application.id,
      applicationNumber: application.applicationNumber,
      status,
    });

    if (cardStatus === 'released') {
      // A card already handed over is a fact restated, and the restatement reports the stamp the
      // first call wrote rather than dating the card again: no `releasedAt`, no `releasedBy`, no
      // history line. `replacement_requested` is the same completed hand-over one step on - Stage A
      // suspends the application and leaves the card alone - so it replays too, and only an
      // application that was never released beside this card is the alarm.
      const replayed =
        applicationStatus === 'released' || applicationStatus === 'replacement_requested';
      return replayed
        ? {
            kind: 'already_released',
            record: this.toClaimedRow(found),
            application: view(applicationStatus),
          }
        : { kind: 'split_state', cardStatus, applicationStatus };
    }

    // The real transaction's narrow alarm, in the same place in the order: `released` is a status
    // only the write below produces, so beside a card that has not been handed over it is a pair no
    // request sequence commits. Beside a card the office has closed it is the hand-over that
    // genuinely happened and was later superseded, and that stays a refusal.
    if (
      applicationStatus === 'released' &&
      (cardStatus === 'pending_print' ||
        cardStatus === 'printed' ||
        cardStatus === 'ready_for_release')
    ) {
      return { kind: 'split_state', cardStatus, applicationStatus };
    }

    if (cardStatus !== 'ready_for_release') {
      return { kind: 'card_not_releasable', status: cardStatus };
    }

    if (applicationStatus !== 'ready_for_release') {
      return { kind: 'application_not_releasable', cardStatus, applicationStatus };
    }

    // Three writes, one step: the card with its attribution, the application beside it, and the
    // transition. The real transaction makes a failure in any of them undo the other two, which a
    // single process cannot show; that half belongs to the integration suite's forced-failure
    // triggers, and what this fake is for is that a hand-over cannot land on only one of the rows.
    this.editCard(found.idRecordId, {
      cardStatus: 'released',
      releasedAt: new Date(),
      releasedBy: write.actorUserId,
      releasedByRole: write.actorRole,
    });
    this.applications.setStatus(application.id, 'released');
    this.applications.history.append({
      applicationId: application.id,
      fromStatus: applicationStatus,
      toStatus: 'released',
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: null,
    });

    const after = this.cards.find((card) => card.idRecordId === write.recordId)!;
    return {
      kind: 'released',
      record: this.toClaimedRow(after),
      application: view('released'),
    };
  }

  async deactivateRecord(write: DeactivateWrite): Promise<DeactivateOutcome> {
    this.deactivateWrites.push(write);

    const found = this.cards.find((card) => card.idRecordId === write.recordId);
    if (!found) return { kind: 'record_not_found' };

    const application = await this.applicationOf(found);
    if (!application) return { kind: 'application_not_found', applicationId: found.applicationId };

    if (found.cardStudentId !== application.studentId) {
      return {
        kind: 'student_disagreed',
        cardStudentId: found.cardStudentId,
        applicationStudentId: application.studentId,
      };
    }

    const cardStatus = found.cardStatus;

    if (cardStatus === 'deactivated') {
      // A restatement, and unconditional on the application the way the transaction's branch is: the
      // withdrawal is about the card, and the fields below are the ones a second call must not move.
      return { kind: 'already_deactivated', record: this.toClaimedRow(found) };
    }

    if (cardStatus !== 'released') {
      return { kind: 'card_not_deactivable', status: cardStatus };
    }

    // The replacement ledger is not consulted, which is the owner's ruling of 2026-11-24 and the
    // reason no `replacementLedger` read appears in this method: a request the student filed because
    // the card is gone does not stop the office from writing that the card is gone.
    //
    // One row, three values. The application is deliberately not touched and no history line is
    // appended: the withdrawal is a fact about the card, and `application_status_history` has no
    // column that could hold it without describing a transition that did not happen. The release trio
    // is left alone for the same reason the real `UPDATE` omits those columns from its list.
    this.editCard(found.idRecordId, {
      cardStatus: 'deactivated',
      deactivatedAt: new Date(),
      deactivatedBy: write.actorUserId,
      deactivatedByRole: write.actorRole,
    });

    const after = this.cards.find((card) => card.idRecordId === write.recordId)!;
    return { kind: 'deactivated', record: this.toClaimedRow(after) };
  }

  async setFraming(write: FramingWrite): Promise<FramingOutcome> {
    this.framingWrites.push(write);

    const found = this.cards.find((card) => card.idRecordId === write.recordId);
    if (!found) return { kind: 'record_not_found' };

    if (!isPrintable(found.cardStatus)) {
      // The same three statuses the print route takes, and the same order: refused before anything is
      // written, so a test that frames a released card finds the numbers it sent nowhere in the row.
      return { kind: 'card_not_frameable', status: found.cardStatus };
    }

    // Both boxes, every time - the real `UPDATE`'s six-column list, including the nulls. A card the
    // office framed and then cleared therefore lands in the CHECK's absent branch rather than
    // keeping the zoom it was saved with.
    this.editCard(found.idRecordId, {
      photoFraming: write.photo,
      signatureFraming: write.signature,
    });

    const after = this.cards.find((card) => card.idRecordId === write.recordId)!;
    return { kind: 'framed', record: this.toClaimedRow(after) };
  }

  async setBack(write: BackWrite): Promise<BackOutcome> {
    this.backWrites.push(write);

    const found = this.cards.find((card) => card.idRecordId === write.recordId);
    if (!found) return { kind: 'record_not_found' };

    if (!isPrintable(found.cardStatus)) {
      // The same three statuses as the framing, and the same order: refused before the row is touched,
      // so a test that signs a released card finds no ink anywhere in it.
      return { kind: 'card_not_editable', status: found.cardStatus };
    }

    // All three columns, every time - the real `UPDATE`'s list, nulls included, which is what lets a
    // test distinguish "cleared the signature" from "never drew one" only by looking at what the
    // service chose to send.
    this.editCard(found.idRecordId, {
      principalName: write.principalName,
      principalSignature: write.principalSignature,
      stampRows: write.stampRows,
    });

    const after = this.cards.find((card) => card.idRecordId === write.recordId)!;
    return { kind: 'back_saved', record: this.toClaimedRow(after) };
  }

  async setLrn(write: LrnWrite): Promise<LrnOutcome> {
    this.lrnWrites.push(write);

    const found = this.cards.find((card) => card.idRecordId === write.recordId);
    if (!found) return { kind: 'record_not_found' };

    // The number belongs to a learner, not to a row: the same key the real read compares, which is the
    // application's student rather than the card's copy. Asked only when there is a number to give -
    // `null` takes one away, and an absence cannot be somebody else's.
    if (write.lrn !== null) {
      const holder = this.cards.find(
        (card) =>
          card.idRecordId !== write.recordId &&
          card.lrn === write.lrn &&
          card.applicationStudentId !== found.applicationStudentId,
      );
      if (holder) {
        const student = await this.students.findById(holder.applicationStudentId);
        return { kind: 'lrn_taken', studentNumber: student?.studentNumber ?? '' };
      }
    }

    // No status branch, and that absence is the contract: the real transaction reads the status under
    // its lock and writes anyway. A test that keys a number onto a `released` card gets it stored,
    // which is the case framing and the back above refuse and the student's virtual ID depends on.
    this.editCard(found.idRecordId, { lrn: write.lrn });

    const after = this.cards.find((card) => card.idRecordId === write.recordId)!;
    return { kind: 'lrn_saved', record: this.toClaimedRow(after) };
  }

  /**
   * Test hook: file the school's standing back directly, bypassing the write path.
   *
   * A test that only needs a card to *fall back* to something sets it here; a test about the fallback
   * itself goes through `writeStandingBack` and gets the refusals, the overwrite and the log below.
   */
  signStandingBack(standing: Partial<StandingCardBack>): void {
    this.standingBackState = { ...this.standingBackState, ...standing };
  }

  async standingBack(): Promise<StandingCardBack> {
    return this.standingBackState;
  }

  async writeStandingBack(write: StandingCardBack): Promise<StandingCardBack> {
    this.standingBackWrites.push(write);

    // The real row has nothing to refuse and nobody to be missing, so the only thing this records is
    // the overwrite - which is the point: the three values replace the row whole, nulls included, and
    // a partial edit would leave the previous Principal's ink under the next one's name.
    this.standingBackState = { ...write };

    return this.standingBackState;
  }

  async queue(filter: IdRecordFilter): Promise<IdRecordQueueResult> {
    const rows: IdRecordQueueRow[] = [];
    for (const card of this.cards) {
      const application = await this.applicationOf(card);
      if (!application) continue;

      if (
        filter.status === 'handed_over'
          ? !isHandedOver(card.cardStatus)
          : filter.status && card.cardStatus !== filter.status
      )
        continue;
      if (filter.studentId && application.studentId !== filter.studentId) continue;

      // Asked of the register, keyed on the owner rather than on the card - the same correlation the
      // SQL subquery carries, which is why the answer is a fact about the person and not about the
      // plastic this row describes.
      const credential = await this.liveCredentialOf(application.studentId);
      if (filter.rfid === 'tagged' && !credential) continue;
      if (filter.rfid === 'untagged' && credential) continue;

      const student = await this.students.findById(application.studentId);
      rows.push({
        ...(await this.toRow(card))!,
        studentNumber: student?.studentNumber ?? '',
        fullName: application.fullName,
        applicationNumber: application.applicationNumber,
        applicationStatus: application.status,
        accountStatus: this.eligibility.accountStatusFor(application.studentId),
        rfidAssignmentId: credential?.id ?? null,
      });
    }

    // The register's search, on the four columns the real read reaches - which is every column the
    // row itself prints, so a match is always a match the office can see. Done after the row is
    // assembled rather than inside the loop because `studentNumber` comes from a different fake than
    // the card does; the SQL applies the predicate before paging and this lands in the same place.
    const needle = filter.search?.trim().toLowerCase();
    const matched = needle
      ? rows.filter((row) =>
          [row.studentNumber, row.fullName, row.idNumber, row.applicationNumber].some((field) =>
            field.toLowerCase().includes(needle),
          ),
        )
      : rows;

    const sorted = matched.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
    );

    return {
      items: sorted.slice(filter.offset, filter.offset + filter.limit),
      total: sorted.length,
    };
  }

  async waitingToPrint(filter: WaitingToPrintFilter): Promise<WaitingToPrintResult> {
    const rows: WaitingToPrintRow[] = [];

    for (const application of this.applications.liveRows()) {
      // The real read's predicates, each answered by the fake that holds that column: the deletion
      // mark is `liveRows`, the type is on the application row, the withdrawal is `deletedAtFor`
      // (which `StudentLookup` cannot carry), and `cards` holds both card questions - the desk is owed
      // a printed card either because none has been cut or because this request's own card has not
      // been through the printer, and a live card cut from different paperwork is the collision
      // issuance refuses.
      if (application.type !== 'new') continue;
      if (this.eligibility.deletedAtFor(application.studentId)) continue;

      const ownCards = this.cards.filter((card) => card.applicationId === application.id);
      const unissued = application.status === 'approved' && ownCards.length === 0;
      const cutNotPrinted =
        application.status === 'for_printing' &&
        ownCards.some((card) => card.cardStatus === 'pending_print');
      if (!unissued && !cutNotPrinted) continue;

      if (
        this.cards.some(
          (card) =>
            card.cardStudentId === application.studentId &&
            card.applicationId !== application.id &&
            isLive(card.cardStatus),
        )
      )
        continue;
      // `id_applications_submitted_at_check` makes an approved row without a submission time
      // impossible, so a fixture that leaves it null is one the database would refuse; it is skipped
      // rather than given a timestamp this file invented.
      if (!application.submittedAt) continue;

      const student = await this.students.findById(application.studentId);
      if (!student) continue;

      rows.push({
        applicationId: application.id,
        applicationNumber: application.applicationNumber,
        source: application.source,
        submittedAt: application.submittedAt,
        student: {
          id: student.id,
          studentNumber: student.studentNumber,
          firstName: student.firstName,
          middleName: student.middleName,
          lastName: student.lastName,
          course: student.course,
          yearLevel: student.yearLevel,
          accountStatus: this.eligibility.accountStatusFor(application.studentId),
        },
      });
    }

    // The same three fields the real read's ILIKE reaches, case-insensitively, and the name joined
    // before the comparison because a search for a whole name is what an operator types - which is
    // also why the database side uses `concat_ws`, so a student with no middle name still has one.
    const needle = filter.search?.trim().toLowerCase();
    const matched = needle
      ? rows.filter((row) =>
          [
            row.student.studentNumber,
            [row.student.firstName, row.student.middleName, row.student.lastName]
              .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
              .join(' '),
            row.applicationNumber,
          ].some((field) => field.toLowerCase().includes(needle)),
        )
      : rows;

    const sorted = matched.sort(
      (a, b) =>
        a.submittedAt.getTime() - b.submittedAt.getTime() ||
        a.applicationId.localeCompare(b.applicationId),
    );

    return {
      items: sorted.slice(filter.offset, filter.offset + filter.limit),
      total: sorted.length,
    };
  }

  async meRows(
    studentId: string,
  ): Promise<{ student: MeStudentRow | null; applications: readonly StudentApplicationRow[] }> {
    const student = await this.students.findById(studentId);
    const applications = this.applications
      .liveRows()
      .filter((row) => row.studentId === studentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      student: student
        ? {
            id: student.id,
            studentNumber: student.studentNumber,
            fullName: [student.firstName, student.middleName, student.lastName]
              .filter((part): part is string => Boolean(part && part.trim().length > 0))
              .join(' '),
            course: student.course,
            yearLevel: student.yearLevel,
          }
        : null,
      applications: applications.map((row) => ({
        id: row.id,
        applicationNumber: row.applicationNumber,
        type: row.type as ApplicationType,
        status: row.status as ApplicationStatus,
        submittedAt: row.submittedAt,
        createdAt: row.createdAt,
      })),
    };
  }
}
