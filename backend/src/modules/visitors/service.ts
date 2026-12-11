import {
  classifyVisitorWindow,
  formatRfidUidForDisplay,
  maskVisitorIdNumber,
  normalizeRfidUid,
  visitorPassDisplayLabel,
  visitorPassStatusLabel,
  visitorPassWindowProblem,
  VISITOR_WINDOW_MESSAGES,
  type VisitorIdType,
  type VisitorPassStatus,
  type VisitorWindowState,
} from '@rh-sti/shared';

import {
  ERROR_CODES,
  NotFoundError,
  conflict,
  forbidden,
  unprocessable,
} from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import type {
  IdReturnOutcome,
  IssueOutcome,
  VisitorPassRow,
  VisitorsRepository,
} from './repository.js';
import type { IssueVisitorPassBody, VisitorListQuery } from './schemas.js';

/**
 * The visitor book: the desk writes a visit, the gate reads it.
 *
 * Five rules are worth naming, because each is a decision this service could have made somewhere else.
 *
 * 1. **The office keeps the book, and only the office.** Every route here is admin-only, stated twice - once
 *    as middleware, once below - because a visitor's name and the person they came to see are exactly the
 *    kind of record a student token has no business reading. There is no student surface on this module.
 * 2. **A pass is a window on a piece of plastic, not a second kind of credential.** The plastic must already be
 *    registered as `visitor_pass` stock, and nothing here touches the register: the book says who holds it
 *    until when. Handing a student's card to a visitor would put two claims on one row of one table, which is
 *    why the stock status is a precondition rather than something the booking corrects.
 * 3. **The window the desk typed is the window the gate honours, subject to the school's patience.** Order,
 *    backdating and how far ahead a visit may be booked are the shared rule in `@rh-sti/shared`, so the form
 *    and this service refuse the same three mistakes with the same three sentences. The times themselves are
 *    stored as typed and judged by `transaction_timestamp()` - never by this process's clock.
 * 4. **An ending is a route, not a field.** `/return` returns and `/revoke` revokes; a body that could name a
 *    status would let the desk write `active` back over a closed visit, which the book's own guard trigger
 *    refuses and this service never asks for. A replay of the ending already recorded answers 200 as a
 *    restatement of the first call - the desk pressed the button because the screen had not answered - while
 *    the *other* ending on an ended pass is a 409, because that is a different claim about the same visit.
 * 5. **The document the school holds is written twice at most, and never in full on a list.** The type and
 *    number are required at check-in - they are what the counter is doing - and the release is stamped in the
 *    same statement as a Return, so one departure settles both debts. A revoke holds the document, and the
 *    later collection of it is `/id-returned`: the one write the book allows against a visit that has ended.
 *    Every view but `detail` carries the number masked, because a visitor's ID number is a live credential and
 *    the book is a screen a queue stands in front of; the whole number is a decision to read one row.
 *
 * `displayLabel` is on every view because "active" is not what the desk needs to read: an open pass whose
 * window ran out this morning is still `active` in the table - the office ended nothing - and says "Expired"
 * on the screen. Both words come from the classifier the gate uses, against the row's own read clock.
 */

/**
 * What every surface reads about a visit - which is everything except the number on the document.
 *
 * The custody fields come along because the desk is asked two questions at once: who is in the building, and
 * what is in the drawer. `idHeld` is the second one answered as a fact rather than as two columns the caller
 * has to combine, and `presentedIdType` travels without its label because the eight words are shared
 * vocabulary that both ends of this wire already have.
 */
type VisitorPassFacts = {
  readonly id: string;
  readonly fullName: string;
  readonly host: string;
  readonly purpose: string;
  readonly rfidCardId: string;
  readonly uidDisplay: string;
  readonly presentedIdType: VisitorIdType | null;
  readonly validFrom: Date;
  readonly validUntil: Date;
  readonly status: VisitorPassStatus;
  readonly windowState: VisitorWindowState;
  readonly displayLabel: string;
  readonly closedAt: Date | null;
  readonly issuedByName: string | null;
  readonly closedByName: string | null;
  readonly idReturnedAt: Date | null;
  readonly idReturnedByName: string | null;
  /** The school still has the document: it was recorded at the counter and no statement has given it back. */
  readonly idHeld: boolean;
  /** The server's instant this row was read at, so the client can see what the window was judged against. */
  readonly readAt: Date;
  /** What the desk may still do: only an open pass can be ended, and the guard says so twice. */
  readonly canClose: boolean;
  /** The recovery is offered only where writing it is legal: a revoked visit whose document is still held. */
  readonly canRecordIdReturn: boolean;
};

/**
 * The book's own answer, and the list's: enough to tell two documents apart, not enough to use one.
 *
 * `presentedIdNumberMasked` is the only form of the number this view has. The visitor book is a screen a
 * queue forms in front of, and an ID number is a live credential; the desk reads the last four characters to
 * know which passport in the tray is meant, and the whole number is only ever written down by the one
 * request that asks for one visit.
 */
export type VisitorPassView = VisitorPassFacts & {
  readonly presentedIdNumberMasked: string | null;
};

/**
 * The detail read: the same row with the number itself beside it.
 *
 * The mask stays, so a screen that shows the field in two places can render both without recomputing it.
 * Nothing about this view is a wider circle than the office: `requireOffice` guards the route the same way
 * the list is guarded, and the reason the detail exists as its own endpoint is precisely that the full
 * number needs its own request - one a person makes standing at the drawer, not one a lobby sees.
 */
export type VisitorPassDetail = VisitorPassFacts & {
  readonly presentedIdNumberMasked: string | null;
  readonly presentedIdNumber: string | null;
};

export type VisitorListResult = {
  readonly items: VisitorPassView[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type VisitorsService = {
  issue(actor: Actor, body: IssueVisitorPassBody): Promise<VisitorPassView>;
  list(actor: Actor, query: VisitorListQuery): Promise<VisitorListResult>;
  detail(actor: Actor, visitorId: string): Promise<VisitorPassDetail>;
  markReturned(actor: Actor, visitorId: string): Promise<VisitorPassView>;
  revoke(actor: Actor, visitorId: string): Promise<VisitorPassView>;
  recordIdReturn(actor: Actor, visitorId: string): Promise<VisitorPassView>;
};

/** The one normaliser, at the same boundary the register and the gate use it. */
function canonicalUid(raw: string): string {
  const result = normalizeRfidUid(raw);
  if (!result.ok) {
    throw unprocessable('The card UID needs to be corrected.', [
      { path: 'uid', message: result.message },
    ]);
  }
  return result.uid;
}

/**
 * The window rule, refused as a field problem.
 *
 * Which box is at fault comes from which sentence the shared rule returned: "a pass must end after it starts"
 * and "not more than 30 days from today" are both about the end the desk typed, and "not more than 24 hours in
 * the past" is about the start. A 422 that blames the wrong box sends the office back through all four.
 */
function requireWindow(body: { validFrom: Date; validUntil: Date }): void {
  const problem = visitorPassWindowProblem({
    fromMs: body.validFrom.getTime(),
    untilMs: body.validUntil.getTime(),
    nowMs: Date.now(),
  });
  if (problem === null) return;

  const path = problem === VISITOR_WINDOW_MESSAGES.tooOld ? 'validFrom' : 'validUntil';
  throw unprocessable('The visit window needs to be corrected.', [{ path, message: problem }]);
}

function factsOf(row: VisitorPassRow): VisitorPassFacts {
  const windowState = classifyVisitorWindow(row.readAt.getTime(), {
    fromMs: row.validFrom.getTime(),
    untilMs: row.validUntil.getTime(),
  });
  const held = row.presentedIdNumber !== null && row.idReturnedAt === null;

  return {
    id: row.id,
    fullName: row.fullName,
    host: row.host,
    purpose: row.purpose,
    rfidCardId: row.rfidCardId,
    uidDisplay: formatRfidUidForDisplay(row.uidNormalized),
    presentedIdType: row.presentedIdType,
    validFrom: row.validFrom,
    validUntil: row.validUntil,
    status: row.status,
    windowState,
    displayLabel: visitorPassDisplayLabel(row.status, windowState),
    closedAt: row.closedAt,
    issuedByName: row.issuedByName,
    closedByName: row.closedByName,
    idReturnedAt: row.idReturnedAt,
    idReturnedByName: row.idReturnedByName,
    idHeld: held,
    readAt: row.readAt,
    canClose: row.status === 'active',
    canRecordIdReturn: row.status === 'revoked' && held,
  };
}

function toView(row: VisitorPassRow): VisitorPassView {
  return { ...factsOf(row), presentedIdNumberMasked: maskVisitorIdNumber(row.presentedIdNumber) };
}

function toDetail(row: VisitorPassRow): VisitorPassDetail {
  return {
    ...factsOf(row),
    presentedIdNumberMasked: maskVisitorIdNumber(row.presentedIdNumber),
    presentedIdNumber: row.presentedIdNumber,
  };
}

/** The refusals, each built in exactly one place. */

function cardNotPassError(status: string) {
  return conflict(
    `This card is "${status}"; only plastic registered as a visitor's pass can be booked.`,
    ERROR_CODES.visitorPassCardNotPass,
  );
}

function bookedError(passId: string) {
  return conflict(
    `This card is already booked on an open pass (${passId}). Return or revoke that visit first.`,
    ERROR_CODES.visitorPassCardIsBooked,
  );
}

function alreadyEndedError(pass: VisitorPassRow, endedAs: Exclude<VisitorPassStatus, 'active'>) {
  return conflict(
    `This pass was ${visitorPassStatusLabel(pass.status).toLowerCase()}; a ${endedAs} ending would rewrite the book.`,
    ERROR_CODES.visitorPassNotOpen,
  );
}

/**
 * The recovery asked for while the visitor is still inside.
 *
 * Named rather than answered with a 200: the office wants the document back in the drawer, and the route for
 * that is the one that ends the visit. Both names are in the sentence because the desk reading it has to
 * choose which button to press.
 */
function idHeldByOpenVisitError() {
  return conflict(
    'This visit is still open, so the pass and the document go back together. Use Return: it ends the visit and releases the document in one statement.',
    ERROR_CODES.visitorPassIdHeldByOpenVisit,
  );
}

function idNotRecordedError() {
  return conflict(
    'No document was booked against this visit, so there is nothing for the book to record as given back.',
    ERROR_CODES.visitorPassIdNotRecorded,
  );
}

export function createVisitorsService(deps: { repository: VisitorsRepository }): VisitorsService {
  const { repository } = deps;

  // The route states the role first; repeated here because every write on this surface is the office speaking
  // about who is in the building, and the list is other people's records - answered by the role rather than by
  // a filter.
  function requireOffice(actor: Actor): void {
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can keep the visitor book.');
    }
  }

  async function issue(actor: Actor, body: IssueVisitorPassBody): Promise<VisitorPassView> {
    requireOffice(actor);

    const validFrom = new Date(body.validFrom);
    const validUntil = new Date(body.validUntil);
    requireWindow({ validFrom, validUntil });

    const outcome = await repository.issue({
      ...(body.uid === undefined ? { cardId: body.cardId } : { uid: canonicalUid(body.uid) }),
      fullName: body.fullName,
      host: body.host,
      purpose: body.purpose,
      presentedIdType: body.presentedIdType,
      presentedIdNumber: body.presentedIdNumber,
      validFrom,
      validUntil,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    return passViewOf(outcome);
  }

  async function list(actor: Actor, query: VisitorListQuery): Promise<VisitorListResult> {
    requireOffice(actor);

    const { items, total } = await repository.list({
      status: query.status,
      // Passed through as the shared word, never resolved to an instant here: the statement that counts the
      // rows and the statement that reads them classify against the same `transaction_timestamp()`.
      window: query.window,
      search: query.search,
      // Folded where it is compared, in the statement, so the desk's spacing matches the drawer's.
      idNumber: query.idNumber,
      limit: query.perPage,
      offset: (query.page - 1) * query.perPage,
    });

    return {
      items: items.map(toView),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
    };
  }

  async function end(
    actor: Actor,
    visitorId: string,
    endedAs: Exclude<VisitorPassStatus, 'active'>,
  ): Promise<VisitorPassView> {
    requireOffice(actor);

    const outcome = await repository.close({
      visitorId,
      endedAs,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'closed':
      case 'already_closed':
        // The replay of the same ending: the first call's time and name restated, with nothing written. An
        // office that pressed Return twice is not asking for a second ending.
        return toView(outcome.pass);
      case 'pass_ended_otherwise':
        throw alreadyEndedError(outcome.pass, endedAs);
      case 'pass_not_found':
        throw new NotFoundError('Visitor pass');
    }
  }

  /**
   * One visit, with the number on the document.
   *
   * The list is the office's overview and this is the drawer: the same row, read by somebody who has decided
   * to name one visitor rather than browse them. Nothing here widens access - the role check is the same one
   * the list passes - it narrows the *response* to a single visit so that a full credential number is only
   * ever on one screen at a time, in one request, rather than in every row of a lobby's book.
   */
  async function detail(actor: Actor, visitorId: string): Promise<VisitorPassDetail> {
    requireOffice(actor);

    const row = await repository.findPass(visitorId);
    if (!row) throw new NotFoundError('Visitor pass');

    return toDetail(row);
  }

  function markReturned(actor: Actor, visitorId: string) {
    return end(actor, visitorId, 'returned');
  }

  function revoke(actor: Actor, visitorId: string) {
    return end(actor, visitorId, 'revoked');
  }

  /**
   * The document a revoked visitor left behind, recorded as collected.
   *
   * A replay answers 200 like the endings do: a desk whose screen did not answer presses the button again, and
   * the book already says the passport went back. The two refusals are both 409 - the visit is still open, so
   * this is a departure and not a correction, or the visit was booked with no document, so there is nothing to
   * state - and neither is a silent success, because a release written for the wrong reason is a drawer that
   * disagrees with its own shelf.
   */
  async function recordIdReturn(actor: Actor, visitorId: string): Promise<VisitorPassView> {
    requireOffice(actor);

    const outcome = await repository.recordIdReturn({
      visitorId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    return idReturnViewOf(outcome);
  }

  return { issue, list, detail, markReturned, revoke, recordIdReturn };
}

function passViewOf(outcome: IssueOutcome): VisitorPassView {
  switch (outcome.kind) {
    case 'issued':
      return toView(outcome.pass);
    case 'card_not_found':
      throw new NotFoundError('RFID card');
    case 'card_not_pass_stock':
      throw cardNotPassError(outcome.status);
    case 'card_has_active_pass':
      throw bookedError(outcome.passId);
  }
}

/** The recovery's answers, built in the same one place as the endings' and the booking's. */
function idReturnViewOf(outcome: IdReturnOutcome): VisitorPassView {
  switch (outcome.kind) {
    case 'recorded':
    case 'already_recorded':
      // The release, whether this call wrote it or the Return that ended the visit did: the desk asked
      // whether the document is back, and the book says it is.
      return toView(outcome.pass);
    case 'pass_is_open':
      throw idHeldByOpenVisitError();
    case 'no_id_recorded':
      throw idNotRecordedError();
    case 'pass_not_found':
      throw new NotFoundError('Visitor pass');
  }
}
