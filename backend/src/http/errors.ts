import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';

import { contentionSqlstate } from '../db/driver-errors.js';
import { logger } from '../config/logger.js';

/**
 * Machine-readable failure codes.
 *
 * The client switches on `code`, never on the human-readable message, so wording
 * can change later without breaking the UI.
 */
export const ERROR_CODES = {
  validationFailed: 'VALIDATION_FAILED',
  notFound: 'NOT_FOUND',
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  conflict: 'CONFLICT',
  internal: 'INTERNAL_ERROR',
  invalidCredentials: 'INVALID_CREDENTIALS',
  emailInUse: 'EMAIL_IN_USE',
  studentNumberInUse: 'STUDENT_NUMBER_IN_USE',
  accountDisabled: 'ACCOUNT_DISABLED',
  verificationPending: 'VERIFICATION_PENDING',
  tokenExpired: 'TOKEN_EXPIRED',
  /**
   * Sign-in: the password was right and the account has an authenticator bound.
   *
   * The login answer carries this as a body field rather than a failure, so the client's branch is on the
   * shape of a 200; the code exists for the one case where it *is* a refusal - a second-factor endpoint
   * reached without a session to enrol into.
   */
  totpRequired: 'TOTP_REQUIRED',
  /**
   * Sign-in: the digits did not match the key, or the code had already been spent.
   *
   * These two stay merged because the office's move is identical - wait for the next code and type it -
   * and because "that number was already used" is a fact about a sign-in nobody has a right to hear.
   * It no longer covers a refused challenge ticket, which was ruled on 2026-11-24 to answer
   * {@link mfaChallengeExpired} instead: one of those fixes the code, the other fixes the whole sign-in,
   * and an office that is told "your code is wrong" for a dead ticket retypes the code forever.
   */
  invalidTotpCode: 'INVALID_TOTP_CODE',
  /**
   * Sign-in: the ticket the password bought will not spend, because its five minutes ran out or because
   * this API never signed it.
   *
   * Decided before any account is read, so naming it discloses nothing about who exists - it is a
   * statement about the string the caller is holding. The fix is the password again, which is a
   * different instruction from the one {@link invalidTotpCode} gives.
   */
  mfaChallengeExpired: 'MFA_CHALLENGE_EXPIRED',
  /** Enrolment: a device is already bound, so the office unbinds it before it binds another. */
  totpAlreadyBound: 'TOTP_ALREADY_BOUND',
  /** Enrolment: no device is bound, so there is nothing to confirm a code against or remove. */
  totpNotBound: 'TOTP_NOT_BOUND',
  /**
   * Enrolment: the CLI-minted authorization that first binding a device now needs is absent, spent,
   * expired, or signed for somebody else's account.
   *
   * Its own code rather than {@link unauthorized} because the caller's session is not the problem - an
   * administrator signed in with a good password and a good token meets this refusal too - and the
   * interface has to be able to say "go to the server and run `npm run db:grant-totp`", which is a
   * different instruction from signing in again. It never distinguishes a grant that was altered from one
   * that ran out for a caller who is not the holder of that grant's string: both answers come from the
   * signature and the clock, and nothing about the account was read to produce them.
   */
  enrollmentGrantInvalid: 'ENROLLMENT_GRANT_INVALID',
  /**
   * Deployment rule: this service admits an administrator only after a device is bound.
   *
   * 403 rather than 401 because the credential is good - the password was proven, the token is signed, the
   * account is live - and what is missing is a second factor the deployment requires. The distinction is what
   * lets the office's screen do the right thing: {@link accountDisabled} and {@link unauthorized} both end the
   * session and send the caller back to the sign-in form, which is exactly wrong here, since signing in again
   * returns an account still missing its device. The enrollment endpoints answer to this token, so the
   * refusal is a door to one room rather than a lock-out.
   */
  totpEnrollmentRequired: 'TOTP_ENROLLMENT_REQUIRED',
  /**
   * Admin accounts: the office asked to shut off the account it is signed in as.
   *
   * The one refusal on this surface that is about the caller rather than the target, and its own code
   * because the screen's answer is not "you cannot do that here" but "you have just closed the door you
   * are standing in" - which the interface says on the account row itself.
   */
  administratorSelfAction: 'ADMINISTRATOR_SELF_ACTION',
  /**
   * Admin accounts: this is the only account left that can sign in, so shutting it off would end the
   * office's access to the system rather than one person's.
   *
   * Not {@link conflict} alone because the operator's next move is to add or restore a colleague first,
   * and the screen can only offer that if it can tell a last administrator apart from any other.
   */
  administratorLastActive: 'ADMINISTRATOR_LAST_ACTIVE',
  /**
   * Admin accounts: the request would create a colleague in a deployment that has no administrator yet.
   *
   * Unreachable through the API - there would be no token to ask with - and answered here because the
   * same mechanism runs from `db:add-admin`, where it is the ordinary mistake of a fresh database.
   */
  administratorNotProvisioned: 'ADMINISTRATOR_NOT_PROVISIONED',
  tooManyRequests: 'TOO_MANY_REQUESTS',
  serviceUnavailable: 'SERVICE_UNAVAILABLE',
  payloadTooLarge: 'PAYLOAD_TOO_LARGE',
  applicationNotEditable: 'APPLICATION_NOT_EDITABLE',
  documentRequired: 'DOCUMENT_REQUIRED',
  replacementNotEligible: 'REPLACEMENT_NOT_ELIGIBLE',
  editableApplicationExists: 'EDITABLE_APPLICATION_EXISTS',
  replacementAlreadyResolved: 'REPLACEMENT_ALREADY_RESOLVED',
  replacementNotResolvable: 'REPLACEMENT_NOT_RESOLVABLE',
  /** Stage C: the request is open, but the card or the approval a new card needs is not there. */
  replacementNotIssuable: 'REPLACEMENT_NOT_ISSUABLE',
  /**
   * First issue: the application a card would be cut from is not one a card can be cut from - not
   * approved yet, or a replacement application whose card belongs to its own request.
   */
  idRecordNotEligible: 'ID_RECORD_NOT_ELIGIBLE',
  /**
   * First issue: the application is approved and eligible, but the student behind it is not someone
   * a card can be cut for - the roster row is deleted, the account was never verified, or no account
   * exists. Its own code rather than {@link idRecordNotEligible} because the two refusals send the
   * office to two different desks: one is the review queue, where a verdict is given again, and this
   * one is the registry, where a student is verified or restored.
   */
  idRecordStudentNotEligible: 'ID_RECORD_STUDENT_NOT_ELIGIBLE',
  /**
   * First issue: the student already holds a live card, which `id_records_one_live_per_student`
   * refuses a second time over. Distinguished from {@link idRecordNotEligible} because the office
   * fixes this one by closing or replacing the card it already issued, not by approving again.
   */
  idRecordStudentHasLiveCard: 'ID_RECORD_STUDENT_HAS_LIVE_CARD',
  /**
   * Printing: the card exists but is not one a printer will take - it has been released, replaced
   * or deactivated. Distinguished from {@link conflict} alone because the office's next move is on
   * the card, not on the request: nothing about the print call itself was wrong.
   */
  idRecordNotPrintable: 'ID_RECORD_NOT_PRINTABLE',
  /**
   * Readiness and release: the card is not one the office can hand over yet, or its application is
   * not in the status each of those two actions moves from. One code because the two refusals send
   * the caller to the same place - the desk, not the request - and re-sending either changes nothing.
   * Distinguished from {@link idRecordNotPrintable} because the two ask for different work at that
   * desk - "print it" versus "it is ready, give it away" - and distinguished from {@link conflict}
   * alone because the office's next move is on the card, exactly as it is for printing.
   */
  idRecordNotReleasable: 'ID_RECORD_NOT_RELEASABLE',
  /**
   * Deactivation: the card is not one the office can withdraw, because withdrawal takes a card the
   * student is holding. `pending_print`/`printed`/`ready_for_release` never left, and `replaced` was
   * already closed by a replacement that superseded it. Not {@link idRecordNotReleasable}, which
   * belongs to the two actions that hand a card over and would send a caller looking for a shelf
   * status when the answer is about the student's hands.
   */
  idRecordNotDeactivable: 'ID_RECORD_NOT_DEACTIVABLE',
  /**
   * Framing: the card exists but is not one the desk can reposition a picture on, because framing is
   * a step of preparing a card to print and `released`/`replaced`/`deactivated` cards are not being
   * prepared. Not {@link idRecordNotPrintable}, which belongs to the action that runs the machine: the
   * office's next move here is on the card's lifecycle, and reprinting a framed card is a different
   * question from framing a card that already left.
   *
   * The back of the card answers this same code with its own sentence. The two refusals are the same
   * fact about the same three statuses - the sheet is no longer on the desk - and the office's next
   * move is identical for both, so a second code would only ask the client to compare two answers to
   * one question.
   */
  idRecordNotFrameable: 'ID_RECORD_NOT_FRAMEABLE',
  /**
   * Card number: another learner's card already carries the LRN being keyed. The office's next move is
   * on the roster, not on the box - either the number was misread, or the two learners are the same
   * person registered twice. Not {@link conflict} alone because the two cases need naming: a number is
   * a person's, and the refusal says whose.
   */
  idRecordLrnTaken: 'ID_RECORD_LRN_TAKEN',
  /**
   * Account erasure: a row *outside* this student's set chains back into it - a card cut as the
   * replacement of one of theirs, or a newer credential whose ledger row names one of theirs as its
   * predecessor. Both are RESTRICTed links, so the schema is refusing to move somebody else's history
   * and the erasure reports that instead of erasing through it. The message names which table, because
   * the office's next move is to erase the newer row on the other side of the link.
   */
  accountEraseHasSuccessor: 'ACCOUNT_ERASE_HAS_SUCCESSOR',
  /**
   * Request purge: the card cut from this request was itself replaced, so a living row points at it as
   * its predecessor (`id_records.replaced_from_record_id ... ON DELETE RESTRICT`). Purging this request
   * takes its own card with it - that is the office's ruling - but the successor is a different
   * request's plastic, and un-making the row it was cut from would silently move that card's history.
   * The office's next move is the newer request: purge that one first, then this.
   */
  requestHasSuccessor: 'REQUEST_HAS_SUCCESSOR',
  /**
   * Request purge: a replacement filed on one half of this request is still `open`. The purge erases the
   * ledger row it cascades to, and an open row is the office's unfinished work - rejecting or withdrawing
   * it is what returns the other application to the status it held. Erasing the filing instead would
   * leave that application parked at `replacement_requested` with nothing to resolve, or at its own stage
   * with no record of where it came from. The next move is the filing, not the request.
   */
  requestHasOpenReplacement: 'REQUEST_HAS_OPEN_REPLACEMENT',
  /**
   * RFID registration: the UID is already in the register on a card that is not fresh stock - it is
   * assigned, lost, retired or voided. Rule 6: a registered UID is never handed to a second card, so
   * the office's next move is a different piece of plastic, not a different spelling of this one.
   */
  rfidUidNotReusable: 'RFID_UID_NOT_REUSABLE',
  /**
   * RFID assignment: the card exists but is not fresh stock - only `in_stock` can be assigned. One
   * code for all four other statuses because the office's next move is the same: pick another card.
   * The status is quoted in the message so the desk can see which ending it met.
   */
  rfidCardNotAssignable: 'RFID_CARD_NOT_ASSIGNABLE',
  /**
   * RFID assignment: the student is not someone a credential can be issued to - the roster row is
   * withdrawn, or the account is not verified. The same desk as `ID_RECORD_STUDENT_NOT_ELIGIBLE`:
   * the student record, not the card register.
   */
  rfidStudentNotEligible: 'RFID_STUDENT_NOT_ELIGIBLE',
  /**
   * RFID assignment: the student already holds a live credential. The fix is a replacement, which
   * keeps the predecessor's row, not a second assignment beside it.
   */
  rfidStudentHasLiveAssignment: 'RFID_STUDENT_HAS_LIVE_ASSIGNMENT',
  /**
   * RFID assignment endings: the assignment is not live, so there is nothing to replace, retire or
   * report lost. A replay of the same ending is answered 200 instead; this code is for an assignment
   * that ended a different way, or a request aimed at a row that was never live.
   */
  rfidAssignmentNotActive: 'RFID_ASSIGNMENT_NOT_ACTIVE',
  /**
   * RFID replacement: the `studentId` in the body does not match the assignment being replaced. The
   * body's id is an expected-identity precondition, not authorization - a mismatch means the caller
   * is looking at a different credential than the one they named.
   */
  rfidAssignmentIdentityMismatch: 'RFID_ASSIGNMENT_IDENTITY_MISMATCH',
  /**
   * RFID inventory: the card has no future the office is deciding about - it is lost, voided,
   * switched off, or already retired - so none of the four buttons can be pressed on it. The 2026-11-24
   * ruling put every card with a future behind all four, so the refusal is about the status the card
   * already has rather than about whether a student holds it.
   */
  rfidCardNotRetirable: 'RFID_CARD_NOT_RETIRABLE',
  /** RFID inventory: the card is not one the office can write off; see `RFID_CARD_NOT_RETIRABLE`. */
  rfidCardNotVoidable: 'RFID_CARD_NOT_VOIDABLE',
  /**
   * RFID inventory: the card is not one the office can put out of service. Since 2026-11-24 a spare
   * card can be disabled as well as a worn one, so the refusal is only for the three statuses with a
   * single door and the one with no door at all.
   */
  rfidCardNotDisableable: 'RFID_CARD_NOT_DISABLEABLE',
  /** RFID inventory: the card is not one the office can report missing. */
  rfidCardNotLosable: 'RFID_CARD_NOT_LOSABLE',
  /**
   * RFID inventory: the card is neither disabled nor voided, so Re-instate has nothing to put back on
   * the shelf. A lost card has its own word for the same destination - Recover - and a retired one has
   * no way back, which is what makes it the register's only terminal status.
   */
  rfidCardNotReinstateable: 'RFID_CARD_NOT_REINSTATEABLE',
  /**
   * RFID inventory: the card is not recorded as lost, so the office has nothing to mark found. A card
   * that was already put back on the shelf answers 200 instead; this code is for plastic the register
   * says was never missing.
   */
  rfidCardNotLost: 'RFID_CARD_NOT_LOST',
  /** RFID replacement: the "new" card is the one already in the student's hands. */
  rfidSameCard: 'RFID_SAME_CARD',
  /**
   * RFID erasure: a credential issued *after* this card's chains back through it
   * (`rfid_assignments.replacement_of_assignment_id ... ON DELETE RESTRICT`). The erase takes this
   * card's ledger rows with it - that is the office's ruling about retired plastic - but the link from
   * the newer card is that card's own history, and deleting the row it names would silently move a
   * living credential. The office's next move is the newer card: erase that one, then this.
   */
  rfidCardHasSuccessor: 'RFID_CARD_HAS_SUCCESSOR',
  /**
   * Campus gate: the reader cannot prove it is a door. One code for both halves of the credential -
   * no such device and wrong key - because telling them apart is the free reconnaissance an attacker
   * needs before guessing keys.
   */
  campusDeviceUnauthorized: 'CAMPUS_DEVICE_UNAUTHORIZED',
  /**
   * Visitor book: the plastic named is not the front desk's kind. A pass may only be written on
   * `visitor_pass` stock - the register's own `visitor_pass` status is what marks it out - because
   * issuing a pass over a student's card would put two claims on one piece of plastic.
   */
  visitorPassCardNotPass: 'VISITOR_PASS_CARD_NOT_PASS',
  /**
   * Visitor book: the card already carries an open pass, which is what
   * `visitors_one_active_per_card` refuses. The desk's next move is to close the visit in the book,
   * not to write a second row beside it, so this is a different answer from a window that merely
   * overlaps: the pass exists and somebody has to end it.
   */
  visitorPassCardIsBooked: 'VISITOR_PASS_CARD_IS_BOOKED',
  /**
   * Visitor book: the pass being returned or revoked has already ended, and ended a different way than
   * the route says. A replay of the *same* ending answers 200 as a restatement; this code is for a
   * returned pass somebody tries to revoke, which the book will not do - an ending is an ending.
   */
  visitorPassNotOpen: 'VISITOR_PASS_NOT_OPEN',
  /**
   * Visitor book: the desk asked to record a document going back while the visit is still open. The
   * release is not a correction the office can file early - an open pass means the visitor is still in the
   * building with the plastic, and a stamp here would empty the drawer on paper while the passport is on the
   * counter. `/return` is the route that hands both back, in the statement that ends the visit.
   */
  visitorPassIdHeldByOpenVisit: 'VISITOR_PASS_ID_HELD_BY_OPEN_VISIT',
  /**
   * Visitor book: there is no document held against this visit to recover. A visit booked before the book
   * kept custody carries no number, and a drawer cannot be emptied by writing a release for a document that
   * was never recorded in it - the office has to book the visit, not complete it from memory.
   */
  visitorPassIdNotRecorded: 'VISITOR_PASS_ID_NOT_RECORDED',
  /** A deadlock or a lock-timeout: transient, and the client is the one that knows when to re-issue. */
  dbContention: 'DB_CONTENTION',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: readonly FieldIssue[];
  readonly exposeToClient: boolean;

  constructor(options: {
    status: number;
    code: ErrorCode;
    message: string;
    details?: readonly FieldIssue[];
    exposeToClient?: boolean;
  }) {
    super(options.message);
    this.name = 'AppError';
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
    this.exposeToClient = options.exposeToClient ?? options.status < 500;
  }
}

export type FieldIssue = { readonly path: string; readonly message: string };

export class NotFoundError extends AppError {
  constructor(resource = 'resource') {
    super({
      status: 404,
      code: ERROR_CODES.notFound,
      message: `${resource} was not found.`,
    });
  }
}

export function badRequest(message: string, details?: readonly FieldIssue[]): AppError {
  return new AppError({ status: 400, code: ERROR_CODES.validationFailed, message, details });
}

/**
 * A refusal about what the caller may do, with the reason it may not.
 *
 * The code is a parameter for the one case where `FORBIDDEN` alone would send the client to the wrong move:
 * a session that is valid but does not yet satisfy a deployment rule has to be able to say which rule, or the
 * interface can only offer "you are not allowed here" instead of the screen that fixes it.
 */
export function forbidden(
  message = 'You are not allowed to perform this action.',
  code: ErrorCode = ERROR_CODES.forbidden,
): AppError {
  return new AppError({ status: 403, code, message });
}

export function unauthorized(
  code: ErrorCode = ERROR_CODES.unauthorized,
  message = 'Sign in is required.',
): AppError {
  return new AppError({ status: 401, code, message });
}

export function unprocessable(message: string, details?: readonly FieldIssue[]): AppError {
  return new AppError({ status: 422, code: ERROR_CODES.validationFailed, message, details });
}

export function conflict(message: string, code: ErrorCode = ERROR_CODES.conflict): AppError {
  return new AppError({ status: 409, code, message });
}

/** A body that exceeded its own ceiling. Distinct from 422 so a client can shrink and retry. */
export function payloadTooLarge(message: string): AppError {
  return new AppError({ status: 413, code: ERROR_CODES.payloadTooLarge, message });
}

/**
 * The database refused because another transaction was in the way, and the refusal will not become
 * a success by asking the same question differently - only by asking later.
 *
 * There is no server-side retry. A replacement operation is not pure database work: Stage A writes
 * copied files to storage and its compensation deletes them, and that delete swallows its own
 * failure, so "the compensation ran" is not a fact the server can observe. The client re-issues,
 * which is safe because the operations are idempotent: an open returns the request that already
 * exists, and a decision re-reads the ledger it already resolved.
 *
 * No `Retry-After`: nothing here measures how long the other transaction will take, and `notReady`
 * below sets the precedent that a 503 from this API is not a scheduling promise.
 */
export function dbContention(): AppError {
  return new AppError({
    status: 503,
    code: ERROR_CODES.dbContention,
    message: 'The system is busy with another change to these records. Please try again.',
    // Static text, like the one `notReadyHandler` sends: what the client needs is not hidden by a
    // 503, and the SQLSTATE and the table names stay in the server log instead.
    exposeToClient: true,
  });
}

/** Zod issues flattened into the shape the form components display. */
export function fieldIssuesFrom(error: ZodError): readonly FieldIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || '(root)',
    message: issue.message,
  }));
}

export function notFoundHandler(_request: Request, response: Response): void {
  response.status(404).json({
    error: { code: ERROR_CODES.notFound, message: 'Endpoint not found.' },
  });
}

/**
 * Stand-in for a data-backed router when no database is configured.
 *
 * A 404 here would look like a missing feature, and a crash on boot would make the
 * health endpoint unreachable, so the API stays up and answers honestly instead.
 */
export function notReadyHandler(feature: string): RequestHandler {
  return (_request, response) => {
    response.status(503).json({
      error: {
        code: ERROR_CODES.serviceUnavailable,
        message: `${feature} needs a database connection. See database/SETUP.md.`,
      },
    });
  };
}

/**
 * Terminal error handler. Express 5 forwards rejected async handlers here
 * automatically, which is why no route needs a try/catch wrapper.
 */
export function errorHandler(
  error: unknown,
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (response.headersSent) {
    next(error);
    return;
  }

  if (error instanceof ZodError) {
    response.status(422).json({
      error: {
        code: ERROR_CODES.validationFailed,
        message: 'Submitted values need to be corrected.',
        details: fieldIssuesFrom(error),
      },
    });
    return;
  }

  if (error instanceof AppError) {
    response.status(error.status).json({
      error: {
        code: error.code,
        ...(error.exposeToClient
          ? { message: error.message }
          : { message: 'Request could not be completed.' }),
        ...(error.details ? { details: error.details } : {}),
      },
    });
    return;
  }

  // A driver error that means "somebody else was changing this" is not a server fault and not a
  // client fault, so it is not answered as either. Only 40P01 and 55P03 reach here; every other
  // SQLSTATE - including the constraint violations - keeps going to the 500 below unless the
  // operation that met it already knows how to explain it.
  const contention = contentionSqlstate(error);
  if (contention) {
    logger.warn(
      { err: error, path: request.path, method: request.method, sqlstate: contention },
      'Database lock contention; the client was asked to re-issue.',
    );
    errorHandler(dbContention(), request, response, next);
    return;
  }

  logger.error({ err: error, path: request.path, method: request.method }, 'Unhandled error.');

  response.status(500).json({
    error: {
      code: ERROR_CODES.internal,
      // Internal details stay server-side; never echo an unexpected message, which
      // can contain connection strings or SQL fragments.
      message: 'Unexpected server error.',
    },
  });
}
