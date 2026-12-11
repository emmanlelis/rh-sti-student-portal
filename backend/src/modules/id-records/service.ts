import {
  clampCardFraming,
  ID_RECORD_LIVE_STATUSES,
  type ApplicationSource,
  type IdRecordStatus,
  type PrincipalSignature,
  quantizeUnit,
  type StudentAccountStatus,
} from '@rh-sti/shared';

import { logger } from '../../config/logger.js';
import { AppError, ERROR_CODES, NotFoundError, conflict, forbidden } from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import { isUniqueViolation } from '../users/repository.js';
import type {
  FirstIssueOutcome,
  IdRecordCardBack,
  IdRecordFraming,
  IdRecordQueueRow,
  IdRecordRow,
  IdRecordsRepository,
  PrintEventRow,
  PrintOutcome,
  ReadyApplicationRow,
  ReadyOutcome,
  ReleaseOutcome,
  StandingCardBack,
  WaitingToPrintRow,
} from './repository.js';
import type {
  CreateIdRecordBody,
  IdRecordQueueQuery,
  PrintIdRecordBody,
  UpdateCardBackBody,
  UpdateCardBackDefaultsBody,
  UpdateCardFramingBody,
  UpdateCardLrnBody,
  WaitingToPrintQuery,
} from './schemas.js';

/**
 * The card surface: an office that cuts a first-issue card, an office that reports what came out of
 * the printer, a queue that shows the cards that exist, and a student who asks what card is theirs.
 *
 * Three rules are worth naming, because each one is a decision that could have gone the other way.
 *
 * 1. **Creation is get-or-settle.** A card for an application either exists or this call makes it,
 *    and a second call returns the one that exists rather than reporting a duplicate as a failure.
 *    `id_records_application_unique` is what makes that safe under concurrency; the idempotent read
 *    in front of the transaction is what makes it *fast*, and the reason both are here.
 * 2. **The application has the last word on everything.** Who the card belongs to, what number it
 *    carries, and whether it may exist at all are read from `id_applications` and the roster row
 *    behind it, under locks - never from the request. A matching uuid in the body is a pointer, not
 *    a permission.
 * 3. **A replacement application has no business here.** Its card is cut by issuance, from the
 *    ledger that names the card it supersedes, and a chain with two writers is how it gets a fork.
 *    `issue_type = 'new'` and `replaced_from_record_id = NULL` are the only shape this service
 *    writes; `id_records_replacement_chain_coherent` is the same rule as a constraint.
 *
 * Printing is a fourth rule, and it is the one that limits this file: **the card's own status is
 * authoritative for the card, and nothing else is.** A successful attempt moves `pending_print` to
 * `printed` and appends one `id_print_events` row; a reprint or a failed attempt appends the row
 * and leaves the status alone. An attempt never touches `id_applications` or its history - the
 * application is at `for_printing` from the moment its card was cut, and it leaves that status when
 * the office says the card is ready to hand over, which is a different action on a different object.
 *
 * Readiness is that different action, and it is the fifth rule: **one explicit call moves both
 * halves.** A printed card and the application it came from go to `ready_for_release` together, in
 * one transaction, on the strength of a successful print the log can still show. An RFID assignment is
 * not one of the preconditions, because assignment is a fact about the student rather than about the
 * sheet of paper.
 *
 * Release is the sixth, and it is the one that ends the card's life in the office: the pair moves to
 * `released` together, the card records who handed it over and when, and the application records the
 * transition. Like readiness it is one call on two rows, unlike readiness it is not evidence about a
 * machine - there is nothing to check but where the two halves stand, which is why it takes the same
 * two locks and no print log.
 *
 * Deactivation is the seventh, and it is the one that moves a single row. The card leaves circulation;
 * the application does not move, records nothing, and keeps whatever status the hand-over left it at,
 * because stopping a piece of plastic is not a judgement about the paperwork that produced it. The
 * withdrawal record is the card row itself - status, moment, capacity - the same way the hand-over
 * record is, which is what makes this lifecycle metadata rather than an append-only event history; the
 * schema has no card-status history table, and this service does not pretend one exists. RFID is not
 * here.
 *
 * Framing is the eighth action, and the first that says nothing about where the card is. Six numbers
 * about where two pictures sit on the sheet are written onto the card row; the status is left alone, and
 * the application is neither locked nor read - which is why this is the one write here that cannot move
 * a card into, or out of, somebody's hands.
 *
 * The back of the card is the ninth, and it is the eighth's twin for every one of those reasons: a name,
 * a signature drawn at the desk and the years the registrar stamped are three more columns of the same
 * row, written under the same single lock, with the same refusal for a card that has left. It is also
 * the first write on this surface whose value is a drawing rather than a number - which is why the
 * ceilings it checks are about size, and why the strokes are quantized on the way in.
 */

/** The card, as every response on this surface describes it - the same fields issuance returns. */
export type IdRecordView = {
  readonly id: string;
  readonly idNumber: string;
  readonly studentId: string;
  readonly applicationId: string;
  readonly issueType: string;
  readonly replacedFromRecordId: string | null;
  readonly status: string;
  /**
   * Where the desk put the two pictures printed on this card.
   *
   * On the view rather than only on a framing response, because the card is what the framing belongs
   * to: every surface that draws the card - the print desk's preview, and the reprint a week later -
   * has to draw the same one, and a second read to ask where the face sits is a second chance to get
   * it wrong. Unlike the release and withdrawal columns, there is nothing here about who did what or
   * when: six numbers about a sheet of paper are safe in a student's own card list, and the student
   * looking at their card is the one person who benefits from the reprint matching.
   */
  readonly framing: IdRecordFraming;
  /**
   * What the office wrote on the back: the signatory's name, their signature, the stamped grid.
   *
   * On the view for the same reason as the framing, and with one addition worth saying out loud: a
   * signature is a document rather than six numbers, so a queue page carries one per card. The two
   * `jsonb` columns are byte-bounded by their own CHECKs (32 kB and 4 kB), which is the ceiling this
   * response can reach; a card list of a hundred signed cards is a large page, and the desk reads it
   * once per student it works through rather than polling it.
   */
  readonly cardBack: IdRecordCardBack;
  /**
   * The Learner Reference Number the desk keyed for this card, or `null` for one it never recorded.
   *
   * On the view beside the framing, and for the same reason: it is a fact about the sheet of paper, so
   * every surface that draws the card has to draw the same one - and the student whose virtual ID shows
   * an empty box where their number is printed is the person who benefits from the row being read. It is
   * a twelve-digit roster number, not an attribution, so nothing about who typed it or when is here to
   * keep out of a student's own card list.
   */
  readonly lrn: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** A queue row: the card, plus what an administrator needs in order to triage it. */
export type IdRecordQueueItem = IdRecordView & {
  readonly studentNumber: string;
  readonly fullName: string;
  readonly applicationNumber: string;
  readonly applicationStatus: string;
  /** `student_accounts.status`, or `null` for a roster entry that never registered. */
  readonly accountStatus: string | null;
  /**
   * The id of the live RFID credential on the holder, or `null` for a student wearing nothing.
   *
   * An identity and not a UID: what the card desk and the release shelf show is the fact that the
   * plastic has been tagged, and the number itself belongs to the register, which is the only surface
   * that shows it.
   */
  readonly rfidAssignmentId: string | null;
};

export type IdRecordListResult = {
  readonly items: readonly IdRecordQueueItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/**
 * The student a waiting request belongs to, in the three name parts the card prints.
 *
 * Not `/me`'s assembled `fullName`: this row is read by the desk that cuts the card, and the desk
 * falls back to the roster when a request carries no snapshot - which is the case for a walk-in's
 * request typed at the counter before it was filled in. `accountStatus` is here because issuance asks
 * for it, and the desk names the blocker rather than letting the operator find it in a 409.
 */
export type WaitingStudentView = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly accountStatus: StudentAccountStatus | null;
};

/**
 * One request the office has approved, has no card cut from, and can actually be printed from.
 *
 * This is the hand-off between the two desks: Review says yes, and this is where Print ID learns
 * which yeses are still sitting there. It describes an application, not a card, and cannot describe
 * one - the card it is waiting for is the row that does not exist yet.
 *
 * A request whose student already holds a live card is not here. `POST /id-records` refuses it with
 * `student_has_live_card`, and the office's next step about that card belongs to the screens that own
 * a card, so the desk's list holds only the requests a click on turns into plastic.
 */
export type WaitingToPrintItem = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  /** `student` for a request filed through the portal, `office` for one typed at the counter. */
  readonly source: ApplicationSource;
  readonly submittedAt: Date;
  readonly student: WaitingStudentView;
};

export type WaitingToPrintListResult = {
  readonly items: readonly WaitingToPrintItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type CreateIdRecordResult = { readonly record: IdRecordView };

/**
 * One print attempt, as the response reports it.
 *
 * `attempt` is the number `id_print_events_attempt_unique` made impossible to repeat, which is the
 * half an office at a printer needs: "this is the third pass at this card" is the sentence that
 * explains a stack of misprints. `occurredAt` is when the machine ran, not when the row was written;
 * they are the same instant for every attempt this API records, and the two columns are kept apart
 * for the same reason `application_status_history` keeps them apart.
 */
export type PrintEventView = {
  readonly id: string;
  readonly idRecordId: string;
  readonly attempt: number;
  readonly result: string;
  readonly note: string | null;
  readonly occurredAt: Date;
};

/** The card as it stands after the attempt, and the attempt itself. */
export type PrintIdRecordResult = {
  readonly record: IdRecordView;
  readonly event: PrintEventView;
};

/**
 * The application as the readiness answer describes it: which application moved with the card, the
 * number the office files it under, and where it stands now.
 *
 * Three fields, because that is all a caller of this action can act on. The rest of the row - the
 * student it belongs to, the type, the timestamps - belongs to the application surface, and a card
 * response that grew one whole application would be a second view of the same row to keep in step.
 */
export type ReadyApplicationView = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly status: string;
};

/**
 * The pair, as the write left it.
 *
 * One object per row the transaction moved, which is the shape printing already uses and the reason
 * `create` above returns only the card: creating writes one row and syncs another, whereas readiness
 * is defined by the two of them arriving together.
 */
export type MarkReadyResult = {
  readonly record: IdRecordView;
  readonly application: ReadyApplicationView;
};

/**
 * The pair as the hand-over left it, which is the same two objects readiness returns for the same
 * reason: one card, and the one application that moved with it.
 *
 * The release itself is not in the body. `released_at`, `released_by` and `released_by_role` are
 * columns of `id_records`, and `IdRecordView` is the shape every surface on this file describes a
 * card with - the queue, `/me`, creation, printing and readiness all return it. Growing it for one
 * action would put the day a card left the office into a student's own card list, and the office
 * that needs that fact is looking at the record, not at a response.
 */
export type ReleaseResult = MarkReadyResult;

/**
 * The card as the withdrawal left it - one object, because one row moved.
 *
 * Release and readiness return a pair because each writes both halves; creation returns a card because
 * it writes one. This is the second shape, and for the second reason: the application is locked and
 * read, never written, so a response that described it would be a second view of a row this call did
 * not change and a promise that it agrees with the card.
 *
 * The withdrawal itself is not in the body either, on `ReleaseResult`'s reasoning: `deactivated_at`,
 * `deactivated_by` and `deactivated_by_role` are columns of `id_records`, and `IdRecordView` is the
 * shape the queue, `/me`, creation, printing and readiness all describe a card with. Growing it for
 * one action would put the day a card was stopped into a student's own card list.
 */
export type DeactivateResult = { readonly record: IdRecordView };

/**
 * The card as the framing left it - one object, because one row moved.
 *
 * The same reasoning as `DeactivateResult`: the six numbers are columns of `id_records`, and
 * `IdRecordView` already carries them on every surface that describes a card. A caller that sent a
 * framing gets back the framing the database holds, which is the only version worth trusting - the
 * office clamps while dragging, and this is where a clamped value and a claimed one are settled.
 */
export type SetFramingResult = { readonly record: IdRecordView };

/**
 * The card as the back of it now reads - one object, because one row moved.
 *
 * `SetFramingResult`'s reasoning in full: the name, the ink and the grid are columns of `id_records`,
 * `IdRecordView` carries them on every surface that describes a card, and the version the office
 * should trust is the one the database holds rather than the one it sent.
 */
export type SetBackResult = { readonly record: IdRecordView };

/**
 * The card with the number its LRN box prints - `SetBackResult`'s object again, for the same reason:
 * one column of `id_records` moved, the view carries it everywhere a card is described, and the answer
 * the desk should render is the row the database holds rather than the string it sent.
 */
export type SetLrnResult = { readonly record: IdRecordView };

/**
 * The school's standing back, as the row now holds it.
 *
 * Not `SetBackResult`'s card, because nothing about a card moved - and the version the desk should
 * render is the one the database serialized, for the same reason a card's is: the coordinates that
 * come back have been rounded, and a preview built from the ones that went out would be a preview of
 * ink that is not on the row.
 */
export type SetStandingBackResult = { readonly defaults: StandingCardBack };

/**
 * The student's own view of their identity.
 *
 * `liveIdRecord` is the card `id_records_one_live_per_student` allows them exactly one of, and
 * `idRecords` is every card their applications produced, newest first - the history a closed card
 * leaves in the table. Both are read through the applications, so a row that merely names this
 * student cannot appear here; see the repository's header.
 */
export type StudentMeResult = {
  readonly student: {
    readonly id: string;
    readonly studentNumber: string;
    readonly fullName: string;
    readonly course: string | null;
    readonly yearLevel: string | null;
  };
  readonly applications: readonly {
    readonly id: string;
    readonly applicationNumber: string;
    readonly type: string;
    readonly status: string;
    readonly submittedAt: Date | null;
    readonly createdAt: Date;
  }[];
  readonly idRecords: readonly IdRecordView[];
  readonly liveIdRecord: IdRecordView | null;
  /**
   * The school's standing back, beside the student's own cards.
   *
   * Each card's `cardBack` is allowed to answer `null` in all three of its parts, and `null` there means
   * "print what the school prints". Only this row says what that is, so a surface that draws a whole
   * card - the student's own view of the card in their hand, as much as the desk's preview - needs it.
   * It is the school's ink rather than anybody's, and it is on the plastic of every card issued.
   */
  readonly cardBackDefaults: StandingCardBack;
};

export type IdRecordsService = {
  create(actor: Actor, body: CreateIdRecordBody): Promise<CreateIdRecordResult>;
  print(actor: Actor, recordId: string, body: PrintIdRecordBody): Promise<PrintIdRecordResult>;
  /** Group 5D: the office's word that a printed card may now be handed over. */
  markReady(actor: Actor, recordId: string): Promise<MarkReadyResult>;
  /** Group 6B: the hand-over itself - the card is the student's, and both halves say so. */
  release(actor: Actor, recordId: string): Promise<ReleaseResult>;
  /** Phase 6C: the office stops a card the student is holding. One row moves, and it keeps its hand-over. */
  deactivate(actor: Actor, recordId: string): Promise<DeactivateResult>;
  /** Where the two pictures sit on the sheet. One row moves, and it is the card's own row. */
  setFraming(
    actor: Actor,
    recordId: string,
    body: UpdateCardFramingBody,
  ): Promise<SetFramingResult>;
  /** What the office wrote on the back: the signatory, the signature, the stamped years. */
  setBack(actor: Actor, recordId: string, body: UpdateCardBackBody): Promise<SetBackResult>;
  /** The Learner Reference Number the card prints, keyed at the desk - the one write a released card takes. */
  setLrn(actor: Actor, recordId: string, body: UpdateCardLrnBody): Promise<SetLrnResult>;
  /** The school's standing back: the ink and the school years a card prints when it has none of its own. */
  standingBack(): Promise<StandingCardBack>;
  /** Replace the school's standing back. Whole, in one write, because a card prints all three parts. */
  setStandingBack(actor: Actor, body: UpdateCardBackDefaultsBody): Promise<SetStandingBackResult>;
  queue(query: IdRecordQueueQuery): Promise<IdRecordListResult>;
  /** The requests approved and not yet cut into a card - the print desk's work list. */
  waitingToPrint(query: WaitingToPrintQuery): Promise<WaitingToPrintListResult>;
  me(actor: Actor): Promise<StudentMeResult>;
};

export type IdRecordsServiceDependencies = {
  readonly repository: IdRecordsRepository;
};

function toView(row: IdRecordRow): IdRecordView {
  return {
    id: row.id,
    idNumber: row.idNumber,
    studentId: row.studentId,
    applicationId: row.applicationId,
    issueType: row.issueType,
    replacedFromRecordId: row.replacedFromRecordId,
    status: row.status,
    framing: row.framing,
    cardBack: row.cardBack,
    lrn: row.lrn,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toQueueItem(row: IdRecordQueueRow): IdRecordQueueItem {
  return {
    ...toView(row),
    studentNumber: row.studentNumber,
    fullName: row.fullName,
    applicationNumber: row.applicationNumber,
    applicationStatus: row.applicationStatus,
    accountStatus: row.accountStatus,
    rfidAssignmentId: row.rfidAssignmentId,
  };
}

/**
 * The waiting row, on the wire.
 *
 * A field-for-field copy, which is the point: the read already selects the columns the desk opens a
 * card with, and this function exists so a response that grows a column is a change made here rather
 * than an accidental leak of the whole row.
 */
function toWaitingItem(row: WaitingToPrintRow): WaitingToPrintItem {
  return {
    applicationId: row.applicationId,
    applicationNumber: row.applicationNumber,
    source: row.source,
    submittedAt: row.submittedAt,
    student: {
      id: row.student.id,
      studentNumber: row.student.studentNumber,
      firstName: row.student.firstName,
      middleName: row.student.middleName,
      lastName: row.student.lastName,
      course: row.student.course,
      yearLevel: row.student.yearLevel,
      accountStatus: row.student.accountStatus,
    },
  };
}

function toEventView(row: PrintEventRow): PrintEventView {
  return {
    id: row.id,
    idRecordId: row.idRecordId,
    attempt: row.attempt,
    result: row.result,
    note: row.note,
    occurredAt: row.occurredAt,
  };
}

function toApplicationView(row: ReadyApplicationRow): ReadyApplicationView {
  return {
    id: row.id,
    applicationNumber: row.applicationNumber,
    status: row.status,
  };
}

/**
 * A row the schema says cannot exist has turned up. The office cannot fix it by approving again, so
 * it is logged with the ids it names and answered as the server error it is - the same shape the
 * replacement module uses, with the operation's own words on the error the handler logs.
 *
 * Those words never reach the caller: `AppError.exposeToClient` follows the status, so a 500 is
 * answered with the generic sentence and this one goes to the log beside the ids. It is a parameter
 * rather than a constant because the person reading that log needs the sentence to name the action
 * that failed - an alarm saying a card "could not be created" beside a readiness request sends
 * somebody to the wrong route.
 */
function integrityAlarm(
  facts: Record<string, unknown>,
  message: string,
  clientMessage = 'This card could not be created. Please tell the office.',
): AppError {
  logger.error({ action: 'id_records.integrity_alarm', ...facts }, message);
  return new AppError({ status: 500, code: ERROR_CODES.internal, message: clientMessage });
}

/** The refusals, each built in exactly one place. */

function notEligibleError(status: string, type: string): AppError {
  // One code, two sentences: `replacement` is refused because a different route owns that card, and
  // a status that is not `approved` is refused because there is no verdict to print from. An
  // administrator reading either needs to know which one they are looking at.
  const reason =
    type === 'replacement'
      ? 'a replacement application gets its card from the replacement request that produced it'
      : `"${status}" is not an approved application`;

  return conflict(
    `This application cannot have a card cut from it: ${reason}.`,
    ERROR_CODES.idRecordNotEligible,
  );
}

function liveCardExistsError(record: IdRecordView): AppError {
  return conflict(
    `This student already holds a card (${record.idNumber}, "${record.status}"). Replace or close that one instead.`,
    ERROR_CODES.idRecordStudentHasLiveCard,
  );
}

/**
 * The card is not one a printer will take.
 *
 * The status is quoted because it is the whole answer: `released` means the student walked away with
 * it, `replaced` means the office disowned it, `deactivated` means somebody stopped it working on
 * purpose. None of them is fixed by printing again, and none of them is a reason to retry the
 * request - which is why this is a specific code and not the generic one a lost race gets.
 */
function notPrintableError(status: IdRecordStatus): AppError {
  return conflict(
    `A card that is "${status}" is not printed again. Release, replacement and deactivation are each their own action.`,
    ERROR_CODES.idRecordNotPrintable,
  );
}

/**
 * The card is not one the desk can position a picture on.
 *
 * The same three statuses printing refuses, for the same underlying fact - the card is no longer on
 * the shelf being prepared - and its own code because the two refusals send the office to different
 * work. Nothing about a card that has left can be improved by moving the face inside its frame, so a
 * caller that retries this call changes nothing.
 */
function notFrameableError(status: IdRecordStatus): AppError {
  return conflict(
    `A card that is "${status}" has no framing to adjust. Only a card still being prepared for the printer can be framed.`,
    ERROR_CODES.idRecordNotFrameable,
  );
}

/**
 * The card is not one the office can still write on.
 *
 * Framing's three statuses and framing's code, because the refusal is the same fact stated twice: the
 * sheet has left the desk. The sentence is its own, though - an office told a card "has no framing to
 * adjust" when it was trying to name a signatory reads a refusal about the photograph.
 */
function notBackEditableError(status: IdRecordStatus): AppError {
  return conflict(
    `A card that is "${status}" has no back left to write on. Only a card still being prepared for the printer is signed and stamped at the desk.`,
    ERROR_CODES.idRecordNotFrameable,
  );
}

/**
 * A signature, rounded to the precision the documents are stored at.
 *
 * The arithmetic is {@link setBack}'s, spelled out there: a stroke carries up to 300 points, the
 * request carries up to 1,200, and the `jsonb` column counts *bytes*. At four decimals a point costs
 * about 26 bytes; at full double precision the same ink is four times that and the database refuses a
 * signature the office just drew. Rounding moves a point by under a hundredth of a printed
 * millimetre - less than the printer can place - so it is not repairing an input the way a clamp is.
 */
function quantizeSignature(signature: PrincipalSignature | null): PrincipalSignature | null {
  if (signature === null) return null;

  return signature.map((stroke) =>
    stroke.map((point) => ({ x: quantizeUnit(point.x), y: quantizeUnit(point.y) })),
  );
}

/** The three readiness refusals, which are the office's to act on and nobody else's to explain. */
type ReadyRefusal = Extract<
  ReadyOutcome,
  {
    readonly kind: 'card_not_releasable' | 'no_successful_print' | 'application_not_releasable';
  }
>;

/**
 * The card is not one the office can hand over yet.
 *
 * One code, three sentences, because the three situations are fixed by three different trips - to the
 * printer, to the print log, and to the application - and the code is what tells a client that none of
 * them is a reason to retry the same call. The status is quoted in every one of them because it is
 * the fact the office can see for itself.
 */
function notReleasableError(outcome: ReadyRefusal): AppError {
  const reason =
    outcome.kind === 'card_not_releasable'
      ? `a card that is "${outcome.status}" is not a printed card waiting on the shelf`
      : outcome.kind === 'no_successful_print'
        ? `no print of this card has succeeded, which the "${outcome.status}" it carries contradicts`
        : `its application is "${outcome.applicationStatus}", which is not a status readiness moves from`;

  return conflict(
    `This card is not ready for release: ${reason}.`,
    ERROR_CODES.idRecordNotReleasable,
  );
}

/** Everything `releaseRecord` can report except a hand-over and a replay of one. */
type ReleaseRefusal = Extract<
  ReleaseOutcome,
  { readonly kind: 'card_not_releasable' | 'application_not_releasable' }
>;

/**
 * The card is not one the office can give to the student yet.
 *
 * The same code as readiness, and deliberately no new one: both refusals are the office being told
 * that a card is not where the call assumes it is, both are fixed by a trip back to the desk rather
 * than by re-sending the request, and a client that switches on `code` should not have to learn a
 * second spelling of "not yet". The two sentences are still different, because the two trips are -
 * one is to the printer or to whoever closed the card, the other is to the application.
 */
function notHandedOverError(outcome: ReleaseRefusal): AppError {
  const reason =
    outcome.kind === 'card_not_releasable'
      ? `a card that is "${outcome.status}" is not one the office has said is ready to hand over`
      : `its application is "${outcome.applicationStatus}", which is not the status readiness leaves beside a card that is ready`;

  return conflict(`This card was not handed over: ${reason}.`, ERROR_CODES.idRecordNotReleasable);
}

/**
 * The card is not one the office can stop.
 *
 * Its own code, and not {@link idRecordNotReleasable} even though both are 409s about a card in an
 * unexpected place: the two refusals send the office to different work. Releasing asks for the desk;
 * withdrawing asks for the card, and the status is quoted because it is the whole answer - a card that
 * never left the office is closed by the release route, and a card a replacement already superseded is
 * closed and needs nothing further done to it.
 */
function notDeactivableError(status: string): AppError {
  const reason =
    status === 'replaced'
      ? 'a card that a replacement superseded is already closed, and withdrawing it would describe a second closing'
      : `a card that is "${status}" is still the office's, not the student's`;

  return conflict(
    `This card cannot be deactivated: ${reason}. Only a released card is withdrawn from circulation.`,
    ERROR_CODES.idRecordNotDeactivable,
  );
}

/** Everything `createFirstIssue` can report except a creation and an already-created repeat. */
type FirstIssueRefusal = Exclude<
  FirstIssueOutcome,
  { readonly kind: 'created' } | { readonly kind: 'already_created' }
>;

/**
 * The two refusals that are about the student rather than the application.
 *
 * Exported, and spelled from `FirstIssueOutcome` rather than from this file's local alias, because
 * the replacement writers report the same two findings and must answer them with the same words: one
 * sentence, one code, three writers.
 */
export type StudentNotEligibleRefusal = Extract<
  FirstIssueOutcome,
  { readonly kind: 'student_deleted' | 'student_not_verified' }
>;

/**
 * The student's own half of eligibility.
 *
 * One code for both, because both send the caller to the same desk - the student record, not the
 * review queue - and neither is answered by approving the application again. That distinction is
 * worth a code of its own rather than a reuse of `ID_RECORD_NOT_ELIGIBLE`: an office told "this
 * application cannot have a card cut from it" goes back to the verdict it already gave, and the
 * verdict is not the problem.
 *
 * The account status is quoted, the way the print and readiness refusals quote the card status,
 * because it is the fact the office can check for itself. `null` is spelled as its own sentence
 * rather than printed: an application can exist without an account - the roster row and the login
 * are separate - and "the account is null" would read as a bug in this response, not as the state
 * of the student.
 */
export function studentNotEligibleError(outcome: StudentNotEligibleRefusal): AppError {
  const reason =
    outcome.kind === 'student_deleted'
      ? 'the roster row has been withdrawn, and a card is not cut for a withdrawn student'
      : outcome.accountStatus === null
        ? 'the student has no account, so there is nothing for the office to have verified'
        : `"${outcome.accountStatus}" is not a verified account. Verify the student record first.`;

  return conflict(
    `This student cannot be given a card: ${reason}`,
    ERROR_CODES.idRecordStudentNotEligible,
  );
}

function refusalError(
  outcome: FirstIssueRefusal,
  prior: { readonly applicationId: string; readonly studentId: string },
): AppError {
  switch (outcome.kind) {
    case 'application_not_found':
      return new NotFoundError('Application');
    case 'ineligible':
      return notEligibleError(outcome.status, outcome.type);
    case 'student_has_live_card':
      return liveCardExistsError(toView(outcome.record));
    case 'student_deleted':
    case 'student_not_verified':
      return studentNotEligibleError(outcome);
    case 'application_disagreed':
      // Both halves are logged because the alarm is only useful if the reader can find the row, and
      // the two ids say which of them moved.
      return integrityAlarm(
        { ...prior, lockedStudentId: outcome.studentId },
        'An application named by a first-issue pre-read belongs to a different student than that pre-read said.',
      );
    case 'student_not_found':
      return integrityAlarm(
        prior,
        'An approved application names a student row that is not in the roster.',
      );
  }
}

function isLive(status: string): status is IdRecordStatus {
  return (ID_RECORD_LIVE_STATUSES as readonly string[]).includes(status);
}

export function createIdRecordsService(deps: IdRecordsServiceDependencies): IdRecordsService {
  const { repository } = deps;

  /**
   * The same precondition, read twice: once unlocked, so an administrator who asks for a card that
   * cannot exist gets the specific answer without a transaction, and once inside it, where the
   * locked rows have the last word. The repository's outcome carries the second reading, so the
   * two paths build their refusal from the same function and cannot drift.
   */
  async function create(actor: Actor, body: CreateIdRecordBody): Promise<CreateIdRecordResult> {
    if (actor.role !== 'admin') {
      // The route says this first; it is repeated because a card is the object a later RFID
      // assignment hangs off, and a writer of that row must not be reachable from a student token
      // by any path, including one added to this service later.
      throw forbidden('Only the office can create an ID record.');
    }

    const candidate = await repository.findIssueCandidate(body.applicationId);
    if (!candidate) throw new NotFoundError('Application');

    // The idempotent fast path, ahead of every eligibility question - see rule 1 in the header. An
    // application that already produced a card had met the preconditions when it was approved, and
    // a re-POST is not the moment to re-litigate that.
    const existing = await repository.findByApplicationId(candidate.applicationId);
    if (existing) return { record: toView(existing) };

    if (candidate.status !== 'approved' || candidate.type !== 'new') {
      throw notEligibleError(candidate.status, candidate.type);
    }

    // The student's own eligibility, asked in the same order the transaction asks it - withdrawn
    // before unverified, both before the live-card question - so that an application which is
    // approved for a student who is both withdrawn and holds a card gets one answer from either
    // path. The locked reads have the last word; these say which refusal the caller would get.
    if (candidate.deletedAt !== null) {
      throw studentNotEligibleError({ kind: 'student_deleted', studentId: candidate.studentId });
    }
    // The walk-in exemption, mirroring the locked gate: a request the office filed stands in for the
    // account it has no login behind, so its student is eligible on the strength of the stamp alone.
    if (candidate.source !== 'office' && candidate.accountStatus !== 'verified') {
      throw studentNotEligibleError({
        kind: 'student_not_verified',
        studentId: candidate.studentId,
        accountStatus: candidate.accountStatus,
      });
    }

    const live = await repository.findLiveByStudent(candidate.studentId);
    if (live) throw liveCardExistsError(toView(live));

    let outcome: FirstIssueOutcome;
    try {
      outcome = await repository.createFirstIssue({
        applicationId: candidate.applicationId,
        studentId: candidate.studentId,
        actorUserId: actor.userId,
        actorRole: actor.role,
      });
    } catch (error) {
      // The transaction rolled back, so nothing this call attempted is on the record. Two named
      // constraints are worth explaining, and only those two: everything else the driver raises is
      // not this operation's to reinterpret.
      if (isUniqueViolation(error, 'id_records_application_unique')) {
        // A simultaneous request for the same application won and committed. Its card is the answer
        // this caller wanted, so re-read it rather than reporting a collision as a failure.
        const won = await repository.findByApplicationId(candidate.applicationId);
        if (won) return { record: toView(won) };
        throw error;
      }

      if (isUniqueViolation(error, 'id_records_one_live_per_student')) {
        // Two genuinely simultaneous requests for two applications of one student: the student lock
        // serialises them, so reaching the index means something outside this API inserted in
        // between. Generic code, because the caller's next read shows the card that won.
        throw conflict('A card was just issued for this student. Reload to see it.');
      }

      throw error;
    }

    if (outcome.kind !== 'created' && outcome.kind !== 'already_created') {
      throw refusalError(outcome, {
        applicationId: candidate.applicationId,
        studentId: candidate.studentId,
      });
    }

    return { record: toView(outcome.record) };
  }

  /**
   * One print attempt at one card.
   *
   * No unlocked pre-read and no idempotency key, which is the opposite of `create` above and on
   * purpose. Creation is get-or-settle because a card either exists or does not; an attempt is an
   * event in a log, and the office that presses the button twice means it twice - two rows, two
   * attempt numbers, the second one the reprint they were asked to do. Re-reading the card in front
   * of the transaction would only make the answer this call gives describable from a row it has
   * already decided to write.
   */
  async function print(
    actor: Actor,
    recordId: string,
    body: PrintIdRecordBody,
  ): Promise<PrintIdRecordResult> {
    if (actor.role !== 'admin') {
      // The route says this first; repeated for the same reason `create` repeats it, and with more
      // force here: the print log is the evidence a later RFID assignment is read against.
      throw forbidden('Only the office can report a print attempt.');
    }

    let outcome: PrintOutcome;
    try {
      outcome = await repository.recordPrint({
        recordId,
        result: body.result,
        // A blank is not an explanation, and `note` on a success carries no rule at all, so an empty
        // string is stored as the absence it is. The schema already refuses the blank that would
        // matter - the one on a failure.
        note: body.note && body.note.length > 0 ? body.note : null,
        actorUserId: actor.userId,
        actorRole: actor.role,
      });
    } catch (error) {
      if (isUniqueViolation(error, 'id_print_events_attempt_unique')) {
        // The number is counted inside the card's lock, so the only way two attempts collide is a
        // writer that did not take it. Asking again cannot fix that, and the log line names the card
        // so whoever reads it can find the row.
        throw integrityAlarm(
          { recordId },
          'Two print attempts for one card claim the same attempt number.',
        );
      }

      throw error;
    }

    if (outcome.kind === 'record_not_found') throw new NotFoundError('ID record');
    if (outcome.kind === 'not_printable') throw notPrintableError(outcome.status);

    return { record: toView(outcome.record), event: toEventView(outcome.event) };
  }

  /**
   * The office's word that a printed card may now be handed over.
   *
   * No unlocked pre-read, for the same reason printing has none: every question this answers - is the
   * card printed, is its application where a card is ready, has the log got a success in it - is
   * answered from rows the transaction locks, and an unlocked read of them would only be a guess the
   * locked read then contradicts. Nor is there an idempotency mechanism: the card's own status is the
   * key, and a request that arrives at a pair already ready gets the 200 that describes it. That is
   * what makes the double-clicked button and the re-sent one the same call rather than two history
   * rows, and it needs nothing the schema does not already hold.
   *
   * `already_ready` deliberately reports the state rather than the change. The office that asks twice
   * is not asking what happened the second time, because nothing did.
   */
  async function markReady(actor: Actor, recordId: string): Promise<MarkReadyResult> {
    if (actor.role !== 'admin') {
      // The route says this first; repeated because readiness is the last action before a card leaves
      // the office, and the row it writes is the one a student is later handed.
      throw forbidden('Only the office can mark a card ready for release.');
    }

    const outcome = await repository.markReadyForRelease({
      recordId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'ready':
      case 'already_ready':
        return {
          record: toView(outcome.record),
          application: toApplicationView(outcome.application),
        };
      case 'record_not_found':
        throw new NotFoundError('ID record');
      case 'card_not_releasable':
      case 'no_successful_print':
      case 'application_not_releasable':
        throw notReleasableError(outcome);
      case 'application_not_found':
        // The join says this cannot be, so nothing about the request was wrong and nothing about the
        // request can fix it. `NotFoundError` would be the lie: the card is there.
        throw integrityAlarm(
          { recordId, applicationId: outcome.applicationId },
          'A card named an application row that is not in the database.',
          'This card could not be marked ready. Please tell the office.',
        );
      case 'student_disagreed':
        throw integrityAlarm(
          {
            recordId,
            cardStudentId: outcome.cardStudentId,
            applicationStudentId: outcome.applicationStudentId,
          },
          'A card and the application that produced it name different students.',
          'This card could not be marked ready. Please tell the office.',
        );
      case 'split_state':
        // Refusing to write is the whole answer: a half-ready pair is not something a second call
        // repairs, and the office that is told "ready" about a card whose application still says
        // otherwise has been told something the queue contradicts.
        throw integrityAlarm(
          {
            recordId,
            cardStatus: outcome.cardStatus,
            applicationStatus: outcome.applicationStatus,
          },
          'A card is ready for release while its application is not, or the other way around.',
          'This card could not be marked ready. Please tell the office.',
        );
    }
  }

  /**
   * The hand-over: the student walks out with the card, and the pair stops being the office's.
   *
   * The same shape as readiness, for the same reasons. There is no unlocked pre-read, because every
   * question this call answers is answered from the two rows it is about to lock, and a read in
   * front of the transaction would only be a guess the locked rows then contradict - which for a
   * hand-over would be a guess about who is standing at the counter. There is no idempotency key
   * either: the card's own status is the key, and a request that arrives at a card already released
   * gets the 200 that describes it, with the first call's timestamp and the first call's
   * attribution, because the second one has nothing to add. That is what makes a double-clicked
   * button and a re-sent one restate one fact instead of recording two, and it is what keeps a card
   * that has already left the office from being dated a second time.
   *
   * Nothing here checks the print log. Readiness asked for a successful print because it is the call
   * that first says a card exists on the shelf; release asks only what readiness left behind, and a
   * second reading of the same evidence would be a rule the approved lifecycle does not state.
   */
  async function release(actor: Actor, recordId: string): Promise<ReleaseResult> {
    if (actor.role !== 'admin') {
      // The route says this first; repeated because this is the call that ends with a card in
      // somebody's hands, and the attribution it writes is only worth having if the writer of it was
      // the office.
      throw forbidden('Only the office can release a card.');
    }

    const outcome = await repository.releaseRecord({
      recordId,
      actorUserId: actor.userId,
      // The snapshot, not a lookup: the row records the capacity this request was made in, and
      // `released_by_role` is the half that survives the administrator's own row being deleted.
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'released':
      case 'already_released':
        return {
          record: toView(outcome.record),
          application: toApplicationView(outcome.application),
        };
      case 'record_not_found':
        throw new NotFoundError('ID record');
      case 'card_not_releasable':
      case 'application_not_releasable':
        throw notHandedOverError(outcome);
      case 'application_not_found':
        throw integrityAlarm(
          { recordId, applicationId: outcome.applicationId },
          'A card named an application row that is not in the database.',
          'This card could not be released. Please tell the office.',
        );
      case 'student_disagreed':
        // Refused rather than recorded: the two copies can only disagree because something wrote one
        // of them outside this module, and a release that picked a winner would be stamping an
        // attribution onto whichever card the office did not mean to hand over.
        throw integrityAlarm(
          {
            recordId,
            cardStudentId: outcome.cardStudentId,
            applicationStudentId: outcome.applicationStudentId,
          },
          'A card and the application that produced it name different students.',
          'This card could not be released. Please tell the office.',
        );
      case 'split_state':
        // Half of a hand-over: a card stamped released against an application that is nowhere a
        // released card's application is allowed to be, or an application released by something that
        // left its card on the shelf. Either way the pair is a fact about one row and not the other,
        // and fixing it means deciding which half is wrong - which is not what this call is for.
        throw integrityAlarm(
          {
            recordId,
            cardStatus: outcome.cardStatus,
            applicationStatus: outcome.applicationStatus,
          },
          'A card is released while its application is not, or the other way around.',
          'This card could not be released. Please tell the office.',
        );
    }
  }

  /**
   * The withdrawal: the office stops a card the student is holding.
   *
   * The same shape as the hand-over it follows, for the same reasons. No unlocked pre-read - every
   * question this call answers is answered from the rows it locks, and a guess in front of the
   * transaction would be a guess about a card somebody else may have already closed. No idempotency
   * key: the card's own status is the key, and a request that arrives at a card already withdrawn gets
   * the 200 that describes it, with the first call's timestamp and the first call's name, because the
   * second one has nothing to add and a withdrawal dated twice is a card stopped twice.
   *
   * Nothing here checks the print log, the review verdict, the application's status, or the replacement
   * ledger. Each would be a rule the approved lifecycle does not state: the hand-over already required
   * the pair to arrive together, and stopping the card is a statement about the card. The ledger is the
   * one of those that used to refuse - the owner's ruling of 2026-11-24 withdrew it, because a student
   * reports a card lost by filing the request, so the request being open is how the office learns the
   * card is gone rather than a reason it cannot be marked so. The application's status *is* read, under
   * its lock, because the ownership comparison the withdrawal is judged on needs both halves - and it is
   * left exactly where it was, which is the difference between this action and a replacement.
   */
  async function deactivate(actor: Actor, recordId: string): Promise<DeactivateResult> {
    if (actor.role !== 'admin') {
      // The route says this first; repeated because withdrawal is the one card action that can be
      // taken against a student's property while they are holding it, and the row it writes is only
      // worth having if the office wrote it.
      throw forbidden('Only the office can deactivate a card.');
    }

    const outcome = await repository.deactivateRecord({
      recordId,
      actorUserId: actor.userId,
      // The snapshot, not a lookup: `deactivated_by_role` is the half that outlives the administrator's
      // row, and `SET NULL` on the name is what makes it the only half left when it does.
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'deactivated':
      case 'already_deactivated':
        return { record: toView(outcome.record) };
      case 'record_not_found':
        throw new NotFoundError('ID record');
      case 'card_not_deactivable':
        throw notDeactivableError(outcome.status);
      case 'application_not_found':
        // The card is there; the row it was cut from is not. `NotFoundError` would be the lie release
        // and readiness both refuse to tell, and it would be a worse one here: the caller asked about
        // a card that exists, and the answer they got would say it did not.
        throw integrityAlarm(
          { recordId, applicationId: outcome.applicationId },
          'A card named an application row that is not in the database.',
          'This card could not be deactivated. Please tell the office.',
        );
      case 'student_disagreed':
        throw integrityAlarm(
          {
            recordId,
            cardStudentId: outcome.cardStudentId,
            applicationStudentId: outcome.applicationStudentId,
          },
          'A card and the application that produced it name different students.',
          'This card could not be deactivated. Please tell the office.',
        );
    }
  }

  /**
   * The framing: where the office put the two pictures on this sheet of paper.
   *
   * Two decisions are worth naming. The first is that a body value of `null` means *unframe* - the
   * card goes back to printing the student's own upload - rather than "leave that one alone", because
   * the desk shows both boxes in one preview and sends both each time it saves. The second is that
   * the numbers are clamped rather than refused: `id_records_photo_framing_whole` binds a photograph's
   * pan to its zoom, a slider can outrun that relation by a rounding step, and a value the columns
   * would round differently from the inequality is a constraint violation on a card the office is
   * holding. So the shared clamp runs first, and the response reports what was stored.
   */
  async function setFraming(
    actor: Actor,
    recordId: string,
    body: UpdateCardFramingBody,
  ): Promise<SetFramingResult> {
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can frame a card.');
    }

    const outcome = await repository.setFraming({
      recordId,
      photo: body.photo ? clampCardFraming(body.photo, 'cover') : null,
      signature: body.signature ? clampCardFraming(body.signature, 'contain') : null,
    });

    switch (outcome.kind) {
      case 'framed':
        return { record: toView(outcome.record) };
      case 'record_not_found':
        throw new NotFoundError('ID record');
      case 'card_not_frameable':
        throw notFrameableError(outcome.status);
    }
  }

  /**
   * The back of the card: who signs it, and what the registrar stamped on it.
   *
   * Two decisions, both framing's. All three values travel together and `null` is an answer, because
   * the desk previews the whole back and one Save must not be able to erase the half it did not
   * show. And the coordinates are quantized rather than trusted: `principal_signature`'s CHECK bounds
   * the *bytes* of the document, and 1,200 points is the most the request may carry, so at the four
   * decimals `card-back.ts` stores them at the serialized form is about 26 bytes a point - 32,462 of
   * a 32,768 ceiling - while the same signature with full double precision is roughly 100 kB and a
   * constraint violation on a card the office is holding. Rounding is not a repair of an input the way
   * a clamp is; the point moves by less than a hundredth of a millimetre of printed card, which is
   * less than the printer can place.
   */
  async function setBack(
    actor: Actor,
    recordId: string,
    body: UpdateCardBackBody,
  ): Promise<SetBackResult> {
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can write the back of a card.');
    }

    const outcome = await repository.setBack({
      recordId,
      principalName: body.principalName,
      principalSignature: quantizeSignature(body.principalSignature),
      stampRows: body.stampRows,
    });

    switch (outcome.kind) {
      case 'back_saved':
        return { record: toView(outcome.record) };
      case 'record_not_found':
        throw new NotFoundError('ID record');
      case 'card_not_editable':
        throw notBackEditableError(outcome.status);
    }
  }

  /**
   * The Learner Reference Number this card was printed with.
   *
   * One column of the card's own row, admin only, with {@link setFraming}'s lock on the card plus one
   * lock on the number itself: a number keyed at the desk decides nothing about the application, the
   * student or the print log, but it does decide whose number it is. What framing refuses, this accepts
   * - a card that has left the office. The LRN on a released card is the fact the office is most often
   * asked, and it is checked against the roster and against the plastic rather than against a preview,
   * which is why a closed status is not a reason to refuse it.
   *
   * The owner's ruling of 2026-11-24 is what the one refusal is about: a Learner Reference Number
   * identifies one learner, so twelve digits already keyed onto somebody else's card are refused rather
   * than quietly shared. The sentence names the other learner's student number because the desk cannot
   * act on "already taken" - either the number was misread off the plastic, or two roster rows are the
   * same person, and only the number tells the office which desk to go to.
   *
   * Nothing is clamped or repaired on the way in. `lrnSchema` is the twelve-digit rule the desk
   * validates while typing (spaces trimmed, separators refused), so a request that arrives with a
   * hyphen in the number fails as a field error instead of printing a box with a gap in it.
   */
  async function setLrn(
    actor: Actor,
    recordId: string,
    body: UpdateCardLrnBody,
  ): Promise<SetLrnResult> {
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can record the number printed on a card.');
    }

    const outcome = await repository.setLrn({ recordId, lrn: body.lrn });

    switch (outcome.kind) {
      case 'lrn_saved':
        return { record: toView(outcome.record) };
      case 'lrn_taken':
        throw conflict(
          `That LRN is already recorded for student ${outcome.studentNumber}.`,
          ERROR_CODES.idRecordLrnTaken,
        );
      case 'record_not_found':
        throw new NotFoundError('ID record');
    }
  }

  async function standingBack(): Promise<StandingCardBack> {
    // No role check on the read, for the reason `queue` has none either: the standing back is the
    // school's own ink, not a student's. It reaches a student only inside `GET /me`, where it is the
    // answer to "what does my card print where its own row is blank" - and that ink is already on the
    // plastic in their hand. The write next door stays the office's.
    return repository.standingBack();
  }

  /**
   * Replace the school's standing back.
   *
   * `setBack`'s quantization, and the same argument: the two documents are bounded in *bytes* by their
   * CHECKs, so a signature carried at full double precision would be refused by the database on its way
   * in. Here the arithmetic is worse by a factor of two - both the Principal's and the OIC's ink live in
   * this one row - which is why neither of them reaches the repository unrounded.
   *
   * The four values overwrite together rather than patching, exactly as a card's three do. A partial
   * write would let the desk save a Principal and leave the previous year's grid in place behind it,
   * which is the one outcome a card would print without anybody at the desk having chosen it.
   */
  async function setStandingBack(
    actor: Actor,
    body: UpdateCardBackDefaultsBody,
  ): Promise<SetStandingBackResult> {
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can set the school’s standing signatures.');
    }

    const written = await repository.writeStandingBack({
      principalSignature: quantizeSignature(body.principalSignature),
      oicSignature: quantizeSignature(body.oicSignature),
      stampRows: body.stampRows,
      oicCells: body.oicCells,
    });

    return { defaults: written };
  }

  async function queue(query: IdRecordQueueQuery): Promise<IdRecordListResult> {
    // No per-row ownership check exists to add here: the queue is the office's inventory of other
    // people's cards, and a student asking for it is answered by the role, not by a filter.
    //
    // A `studentId` that names nobody is not a 404 either. The filter is a question about the
    // inventory, and "there are no such cards" is the honest reply - the same call the review queue
    // makes when it is narrowed to a student with nothing in the queue.
    const offset = (query.page - 1) * query.perPage;
    const { items, total } = await repository.queue({
      status: query.status,
      studentId: query.studentId,
      // Passed through untouched, including its absence. Whether a card has been tagged is a fact the
      // register holds, so the shelf that shows a card either way and the list that shows only
      // untagged ones are two questions of the same read, not a rule invented here.
      rfid: query.rfid,
      // Passed through like `rfid`, absence included: which words a hand-over leaves behind is the
      // read's own set, and what the office typed is a question about a row rather than a rule here.
      search: query.search,
      limit: query.perPage,
      offset,
    });

    return {
      items: items.map(toQueueItem),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
    };
  }

  async function waitingToPrint(query: WaitingToPrintQuery): Promise<WaitingToPrintListResult> {
    // `queue`'s discipline, on the other side of the hand-off: this is the office's list of other
    // people's paperwork, so a student who asks for it is answered by the role rather than by a
    // filter, and there is no per-row ownership check left to add. What counts as waiting is not a
    // caller's choice either - the read states those predicates itself, which is what makes every row
    // on this list a row the desk can act on.
    const offset = (query.page - 1) * query.perPage;
    const { items, total } = await repository.waitingToPrint({
      limit: query.perPage,
      offset,
      search: query.search,
    });

    return {
      items: items.map(toWaitingItem),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
    };
  }

  async function me(actor: Actor): Promise<StudentMeResult> {
    // `requireActor` already refuses a student whose login is not linked to a record; the null check
    // is what keeps this true if the service is ever reached from a route that forgot the
    // middleware. An administrator has no student row to answer with, and is not this endpoint's
    // caller - `GET /students/:studentId` and `GET /id-records` are.
    if (actor.role !== 'student' || !actor.studentId) {
      throw forbidden('This endpoint returns the signed-in student’s own records.');
    }

    const studentId = actor.studentId;
    const [{ student, applications }, cards, cardBackDefaults] = await Promise.all([
      repository.meRows(studentId),
      repository.listByStudent(studentId),
      repository.standingBack(),
    ]);

    if (!student) {
      // `student_accounts.student_id` has a RESTRICT foreign key to this row, so a linked login with
      // no roster record is the same corruption the creation path alarms on. It is answered as a
      // server error rather than as an empty page because there is no owner to scope by: on this
      // surface, "we could not tell who you are" must never be rendered as "you have nothing".
      throw integrityAlarm(
        { studentId },
        'A signed-in student account names a roster row that is not in the database.',
      );
    }

    const idRecords = cards.map(toView);
    const live = idRecords.find((record) => isLive(record.status)) ?? null;

    return { student, applications, idRecords, liveIdRecord: live, cardBackDefaults };
  }

  return {
    create,
    print,
    markReady,
    release,
    deactivate,
    setFraming,
    setBack,
    setLrn,
    standingBack,
    setStandingBack,
    queue,
    waitingToPrint,
    me,
  };
}
