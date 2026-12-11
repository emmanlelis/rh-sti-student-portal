import { deriveRfidDisplayState, formatRfidUidForDisplay, normalizeRfidUid } from '@rh-sti/shared';

import {
  ERROR_CODES,
  NotFoundError,
  conflict,
  forbidden,
  unprocessable,
} from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import type {
  RfidAssignmentListRow,
  RfidAssignmentRow,
  RfidCardRow,
  RfidRepository,
  RfidRetiredCardRow,
} from './repository.js';
import type {
  AssignRfidBody,
  RegisterRfidCardBody,
  ReplaceRfidAssignmentBody,
  RfidAssignmentListQuery,
  RfidCardListQuery,
  RfidRetiredListQuery,
} from './schemas.js';

/**
 * The RFID surface: an office that registers plastic, hands it to a verified student, replaces it
 * without erasing the predecessor, and ends it when it is lost or retired.
 *
 * Four rules are worth naming, because each one is a decision that could have gone the other way.
 *
 * 1. **The register is independent of the ID card.** Nothing here reads or writes `id_records`,
 *    `id_applications` or `replacement_requests`, and no card-lifecycle action reaches into this
 *    module. A student can hold a released ID card and no RFID credential, or the reverse; the two
 *    are separate facts about separate objects.
 * 2. **A UID is registered once and never reused.** `registerCard` is get-or-settle on unissued
 *    stock - `in_stock` or a `visitor_pass`, which is still shelf plastic and not a second meaning
 *    of the same UID (201 new, 200 replay) - and a refusal on anything else (409), because a lost or
 *    retired card's UID naming a second piece of plastic is how the history stops meaning anything.
 *    Whether the plastic is a visitor's pass is said once, in the body that registers it; no later
 *    action re-labels it. The database's named unique constraint is the last word; the service only
 *    translates its three outcomes.
 * 3. **Only fresh stock goes out, and only to a verified student.** `in_stock` is the one assignable
 *    status - a visitor's pass is unissued but is never issued to a student, because it belongs to
 *    whoever is at the door rather than to a name on the roster, and a disabled card is plastic the
 *    office switched off, whether or not a name is on it since 2026-11-24. The holder is named by the
 *    number printed on their roster card, which the office types rather than picks from a list.
 *    Eligibility mirrors issuance: a roster row that is not withdrawn and an account that is verified.
 *    The one-live rules are the partial unique indexes, held honest by the lock ladder in the
 *    repository - this service refuses the cases it can name and lets the indexes refuse the race.
 * 4. **A UID is shown whole, byte-paired, and never as the column stores it.** The owner's ruling of
 *    2026-11-24 ended the masking: the desk finds a card by the digits on the plastic, and a number it
 *    cannot read is a number it cannot search for or copy back into the box. The rendering is still a
 *    display rule rather than a storage form - the canonical string stays inside the table, and the
 *    assign write keeps accepting `cardId` because the shelf has the row in hand. There is
 *    no student route on this surface at all, and `/me` is untouched.
 *
 * Endings follow the schema's vocabulary: a replacement closes the predecessor as `replaced` and
 * retires its card; a retirement closes the assignment and retires the card, attributed; a loss
 * closes the assignment and marks the card `lost`, with the loss metadata on the assignment only
 * (the card table has no loss columns). A replay of the same ending is a 200 restatement - the first
 * call's timestamp and name - because an ending dated twice is a card ended twice.
 *
 * The inventory list's four buttons are the office's other way to the same record, and they follow the
 * ruling of 2026-11-24 rather than the one from the same day that came before it. `in_stock`, a
 * visitor's pass and a card a student holds each offer Lost, Retire, Disable and Void; a `lost` card
 * offers Recover and a `voided` or `disabled` one offers Re-instate, each with the shelf as its one
 * way back, and `retired` offers nothing at all. Pressed on a card somebody is holding, four of those
 * six close the live credential in the same transaction, as a `retired` assignment attributed to the
 * office: the ledger keeps one word for what the office did to a credential and the card keeps the
 * button's own word for what happened to the plastic. `disable` is the exception, because switching a
 * card off is not an ending - it is Re-instate, or one of the assignment-level endings, that closes
 * the row it left live.
 */

/** The card, as every response on this surface describes it. The UID is shown whole. */
export type RfidCardView = {
  readonly id: string;
  readonly uidDisplay: string;
  readonly stockStatus: string;
  readonly displayState: string;
  readonly registeredAt: Date;
  readonly retiredAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** The assignment, with the UID of the card it names, as the office reads it. */
export type RfidAssignmentView = {
  readonly id: string;
  readonly cardId: string;
  readonly studentId: string;
  readonly uidDisplay: string;
  readonly status: string;
  readonly displayState: string;
  readonly assignedAt: Date;
  readonly retiredAt: Date | null;
  readonly lostAt: Date | null;
  readonly replacementOfAssignmentId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** A ledger row in the office's list, with the student it belongs to. */
export type RfidAssignmentListItem = RfidAssignmentView & {
  readonly studentNumber: string;
  readonly studentName: string;
  /** `student_accounts.status`, or `null` for a roster entry that never registered. */
  readonly accountStatus: string | null;
};

export type RfidCardListResult = {
  readonly items: readonly RfidCardView[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/**
 * A retired card, in the office's own list.
 *
 * The card view plus the one fact the inventory never carries: whose decision took it out of
 * service. `retiredByFullName` is null when that administrator's own account has since been deleted -
 * the retirement stands and the name does not, which is what the screen has to show rather than hide.
 *
 * The two flags are the shelf's notice about Delete forever, read from the same predicates the erase
 * re-checks under a lock: `hasSuccessor` says this one will be refused, `hasVisits` says the erase
 * reaches into the visitor book. They are not the gate.
 */
export type RfidRetiredCardItem = RfidCardView & {
  readonly retiredByFullName: string | null;
  readonly hasSuccessor: boolean;
  readonly hasVisits: boolean;
};

export type RfidRetiredListResult = {
  readonly items: readonly RfidRetiredCardItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type RfidAssignmentListResult = {
  readonly items: readonly RfidAssignmentListItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** `created` is what lets the route answer 201 for a new registration and 200 for a replay. */
export type RegisterRfidCardResult = { readonly card: RfidCardView; readonly created: boolean };

export type RfidCardActionResult = { readonly card: RfidCardView };

/** The pair the write moved: the credential and the plastic it names. */
export type RfidAssignmentResult = {
  readonly assignment: RfidAssignmentView;
  readonly card: RfidCardView;
};

/** A replacement reports all three rows it touched: successor, new card, and the closed predecessor. */
export type ReplaceRfidAssignmentResult = RfidAssignmentResult & {
  readonly predecessor: RfidAssignmentView;
  readonly predecessorCard: RfidCardView;
};

/**
 * What one erasure took, so the office reads back the size of its own act.
 *
 * The UID is the display form rather than the row: the register no longer holds the card, and the
 * number printed on the plastic is the only thing still identifying it. The three counts are the
 * dependant tables the erase walked through - the ledger, the visitor book, the gate log.
 */
export type PurgeRfidCardResult = {
  readonly purged: true;
  readonly uidDisplay: string;
  readonly assignmentsErased: number;
  readonly visitsErased: number;
  readonly eventsErased: number;
};

export type RfidService = {
  register(actor: Actor, body: RegisterRfidCardBody): Promise<RegisterRfidCardResult>;
  inventory(actor: Actor, query: RfidCardListQuery): Promise<RfidCardListResult>;
  /** The cards that left service, newest retirement first, each naming the office act behind it. */
  retiredCards(actor: Actor, query: RfidRetiredListQuery): Promise<RfidRetiredListResult>;
  /**
   * Erase one retired card and everything that names it. Only ever offered from the retired shelf, and
   * refused for a card a newer credential chains back through.
   */
  purgeCard(actor: Actor, cardId: string): Promise<PurgeRfidCardResult>;
  retireCard(actor: Actor, cardId: string): Promise<RfidCardActionResult>;
  voidCard(actor: Actor, cardId: string): Promise<RfidCardActionResult>;
  markLostCard(actor: Actor, cardId: string): Promise<RfidCardActionResult>;
  disableCard(actor: Actor, cardId: string): Promise<RfidCardActionResult>;
  reinstateCard(actor: Actor, cardId: string): Promise<RfidCardActionResult>;
  markFoundCard(actor: Actor, cardId: string): Promise<RfidCardActionResult>;
  assign(actor: Actor, body: AssignRfidBody): Promise<RfidAssignmentResult>;
  assignments(actor: Actor, query: RfidAssignmentListQuery): Promise<RfidAssignmentListResult>;
  replace(
    actor: Actor,
    assignmentId: string,
    body: ReplaceRfidAssignmentBody,
  ): Promise<ReplaceRfidAssignmentResult>;
  retireAssignment(actor: Actor, assignmentId: string): Promise<RfidAssignmentResult>;
  reportLost(actor: Actor, assignmentId: string): Promise<RfidAssignmentResult>;
};

function toCardView(row: RfidCardRow): RfidCardView {
  return {
    id: row.id,
    uidDisplay: formatRfidUidForDisplay(row.uidNormalized),
    stockStatus: row.stockStatus,
    displayState: deriveRfidDisplayState({ stockStatus: row.stockStatus }),
    registeredAt: row.registeredAt,
    retiredAt: row.retiredAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** A retired card is the inventory row plus the name of the act that ended it, and the erase's notice. */
function toRetiredItem(row: RfidRetiredCardRow): RfidRetiredCardItem {
  return {
    ...toCardView(row),
    retiredByFullName: row.retiredByFullName,
    hasSuccessor: row.hasSuccessor,
    hasVisits: row.hasVisits,
  };
}

function toAssignmentView(row: RfidAssignmentRow, uidNormalized: string): RfidAssignmentView {
  return {
    id: row.id,
    cardId: row.rfidCardId,
    studentId: row.studentId,
    uidDisplay: formatRfidUidForDisplay(uidNormalized),
    status: row.status,
    displayState: deriveRfidDisplayState({ assignmentStatus: row.status }),
    assignedAt: row.assignedAt,
    retiredAt: row.retiredAt,
    lostAt: row.lostAt,
    replacementOfAssignmentId: row.replacementOfAssignmentId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toAssignmentListItem(row: RfidAssignmentListRow): RfidAssignmentListItem {
  return {
    ...toAssignmentView(row, row.uidNormalized),
    studentNumber: row.studentNumber,
    studentName: row.studentName,
    accountStatus: row.accountStatus,
  };
}

/** The one normaliser, applied at the one boundary where free text becomes a canonical UID. */
function canonicalUid(raw: string): string {
  const result = normalizeRfidUid(raw);
  if (!result.ok) {
    throw unprocessable('The card UID needs to be corrected.', [
      { path: 'uid', message: result.message },
    ]);
  }
  return result.uid;
}

/** The refusals, each built in exactly one place. */

function cardNotAssignableError(status: string) {
  return conflict(
    `This card is "${status}"; only a card in stock can be assigned.`,
    ERROR_CODES.rfidCardNotAssignable,
  );
}

function studentNotEligibleError(reason: string) {
  return conflict(
    `This student cannot be issued an RFID credential: ${reason}.`,
    ERROR_CODES.rfidStudentNotEligible,
  );
}

function assignmentNotActiveError(status: string) {
  return conflict(
    `This assignment is "${status}"; only a live assignment can be changed.`,
    ERROR_CODES.rfidAssignmentNotActive,
  );
}

export function createRfidService(deps: { repository: RfidRepository }): RfidService {
  const { repository } = deps;

  // The route states the role first; repeated here because every write on this surface is the
  // office acting on somebody else's credential, and the rows are only worth having if the office
  // wrote them. The lists are admin-only for the same reason the card queue is: they are other
  // people's records, answered by the role rather than by a filter.
  function requireOffice(actor: Actor): void {
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can manage RFID cards.');
    }
  }

  async function register(actor: Actor, body: RegisterRfidCardBody) {
    requireOffice(actor);
    const uid = canonicalUid(body.uid);

    // The office says once, at the register, whether a piece of plastic is a visitor's pass; there
    // is no later action that re-labels it. A replay that disagrees with the card already in the
    // register is still a restatement of the first call, not a correction of it.
    const outcome = await repository.registerCard({
      uid,
      stockStatus: body.visitorPass === true ? 'visitor_pass' : 'in_stock',
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'registered':
        return { card: toCardView(outcome.card), created: true };
      case 'already_registered':
        // The replay: fresh stock already in the register is the same registration restated, with
        // the first call's timestamp and name. The route answers 200 rather than 201.
        return { card: toCardView(outcome.card), created: false };
      case 'uid_not_reusable':
        throw conflict(
          'This UID is already registered on a card that is no longer in stock. A registered UID is never reused.',
          ERROR_CODES.rfidUidNotReusable,
        );
    }
  }

  async function inventory(actor: Actor, query: RfidCardListQuery) {
    requireOffice(actor);
    // An invalid search UID is the same 422 a registration gives, not an empty page: the office
    // typed something that is not a UID, and "no results" would hide the typo.
    const uid = query.uid === undefined ? undefined : canonicalUid(query.uid);

    const { items, total } = await repository.cardInventory({
      uid,
      stockStatus: query.stockStatus,
      limit: query.perPage,
      offset: (query.page - 1) * query.perPage,
    });

    return {
      items: items.map(toCardView),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
    };
  }

  async function retiredCards(actor: Actor, query: RfidRetiredListQuery) {
    requireOffice(actor);

    const { items, total } = await repository.retiredCards({
      limit: query.perPage,
      offset: (query.page - 1) * query.perPage,
    });

    return {
      items: items.map(toRetiredItem),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
    };
  }

  async function purgeCard(actor: Actor, cardId: string): Promise<PurgeRfidCardResult> {
    requireOffice(actor);
    const outcome = await repository.purgeCard(cardId);

    switch (outcome.kind) {
      case 'purged':
        return {
          purged: true,
          uidDisplay: formatRfidUidForDisplay(outcome.uidNormalized),
          assignmentsErased: outcome.assignmentsErased,
          visitsErased: outcome.visitsErased,
          eventsErased: outcome.eventsErased,
        };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'not_retired':
        // The same sentence shape the request purge uses: the button is not asking for less ceremony,
        // it is asking for the step that has not happened yet.
        throw conflict(
          `This card is "${outcome.status}"; only a retired card can be erased. Retire it first.`,
        );
      case 'has_successor':
        throw conflict(
          'A card issued after this one was cut as its replacement, so this one stays on file while the newer card is on the record. Erase the newer card first.',
          ERROR_CODES.rfidCardHasSuccessor,
        );
    }
  }

  async function retireCard(actor: Actor, cardId: string) {
    requireOffice(actor);
    const outcome = await repository.retireCard({
      cardId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'retired':
      case 'already_retired':
        return { card: toCardView(outcome.card) };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_retirable':
        throw conflict(
          `This card is "${outcome.status}"; only a card with a future can be retired.`,
          ERROR_CODES.rfidCardNotRetirable,
        );
    }
  }

  async function voidCard(actor: Actor, cardId: string) {
    requireOffice(actor);
    const outcome = await repository.voidCard({
      cardId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'voided':
      case 'already_voided':
        return { card: toCardView(outcome.card) };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_voidable':
        throw conflict(
          `This card is "${outcome.status}"; only a card with a future can be voided.`,
          ERROR_CODES.rfidCardNotVoidable,
        );
    }
  }

  async function markLostCard(actor: Actor, cardId: string) {
    requireOffice(actor);
    const outcome = await repository.markLostCard({
      cardId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'lost':
      case 'already_lost':
        return { card: toCardView(outcome.card) };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_losable':
        throw conflict(
          `This card is "${outcome.status}"; only a card with a future can be reported lost.`,
          ERROR_CODES.rfidCardNotLosable,
        );
    }
  }

  async function disableCard(actor: Actor, cardId: string) {
    requireOffice(actor);
    const outcome = await repository.disableCard({
      cardId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'disabled':
      case 'already_disabled':
        return { card: toCardView(outcome.card) };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_disableable':
        throw conflict(
          `This card is "${outcome.status}"; only a card with a future can be disabled.`,
          ERROR_CODES.rfidCardNotDisableable,
        );
    }
  }

  async function reinstateCard(actor: Actor, cardId: string) {
    requireOffice(actor);
    const outcome = await repository.reinstateCard({
      cardId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'reinstated':
      case 'already_reinstated':
        return { card: toCardView(outcome.card) };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_reinstateable':
        throw conflict(
          `This card is "${outcome.status}"; only a card the office disabled or voided can be put back on the shelf.`,
          ERROR_CODES.rfidCardNotReinstateable,
        );
    }
  }

  async function markFoundCard(actor: Actor, cardId: string) {
    requireOffice(actor);
    const outcome = await repository.markFoundCard({
      cardId,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'found':
      case 'already_found':
        return { card: toCardView(outcome.card) };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_findable':
        throw conflict(
          `This card is "${outcome.status}"; only a card reported lost can be marked found.`,
          ERROR_CODES.rfidCardNotLost,
        );
    }
  }

  async function assign(actor: Actor, body: AssignRfidBody) {
    requireOffice(actor);
    // Exactly one of the two names the plastic - the schema refused both and neither - and the
    // repository reads `cardId` first. The shelf holds a row, so it names the row by its id; the
    // scanner has the plastic, so it names the number printed on it.
    const outcome = await repository.assign({
      uid: body.uid === undefined ? undefined : canonicalUid(body.uid),
      cardId: body.cardId,
      studentNumber: body.studentNumber,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'assigned':
        return {
          assignment: toAssignmentView(outcome.assignment, outcome.card.uidNormalized),
          card: toCardView(outcome.card),
        };
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_assignable':
        throw cardNotAssignableError(outcome.status);
      case 'student_not_found':
        throw new NotFoundError('Student');
      case 'student_deleted':
        throw studentNotEligibleError('the student record has been withdrawn');
      case 'student_not_verified':
        throw studentNotEligibleError(
          outcome.accountStatus === null
            ? 'no account exists for this student'
            : `the account is "${outcome.accountStatus}", not verified`,
        );
      case 'student_has_live_assignment':
        throw conflict(
          'This student already holds a live RFID credential. Replace it instead of assigning a second one.',
          ERROR_CODES.rfidStudentHasLiveAssignment,
        );
    }
  }

  async function assignments(actor: Actor, query: RfidAssignmentListQuery) {
    requireOffice(actor);
    const { items, total } = await repository.assignmentList({
      studentId: query.studentId,
      status: query.status,
      search: query.search,
      limit: query.perPage,
      offset: (query.page - 1) * query.perPage,
    });

    return {
      items: items.map(toAssignmentListItem),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: query.perPage > 0 ? Math.max(1, Math.ceil(total / query.perPage)) : 1,
    };
  }

  async function replace(actor: Actor, assignmentId: string, body: ReplaceRfidAssignmentBody) {
    requireOffice(actor);
    const uid = canonicalUid(body.uid);

    const outcome = await repository.replace({
      assignmentId,
      studentId: body.studentId,
      uid,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'replaced':
        return {
          assignment: toAssignmentView(outcome.assignment, outcome.card.uidNormalized),
          card: toCardView(outcome.card),
          predecessor: toAssignmentView(outcome.predecessor, outcome.predecessorCard.uidNormalized),
          predecessorCard: toCardView(outcome.predecessorCard),
        };
      case 'assignment_not_found':
        throw new NotFoundError('RFID assignment');
      case 'assignment_not_active':
        throw assignmentNotActiveError(outcome.status);
      case 'identity_mismatch':
        throw conflict(
          'This assignment belongs to a different student than the one named.',
          ERROR_CODES.rfidAssignmentIdentityMismatch,
        );
      case 'card_not_found':
        throw new NotFoundError('RFID card');
      case 'card_not_assignable':
        throw cardNotAssignableError(outcome.status);
      case 'same_card':
        throw conflict(
          'The replacement card is the one already assigned. A replacement needs different plastic.',
          ERROR_CODES.rfidSameCard,
        );
      case 'student_not_found':
        throw new NotFoundError('Student');
      case 'student_deleted':
        throw studentNotEligibleError('the student record has been withdrawn');
      case 'student_not_verified':
        throw studentNotEligibleError(
          outcome.accountStatus === null
            ? 'no account exists for this student'
            : `the account is "${outcome.accountStatus}", not verified`,
        );
    }
  }

  async function endAssignment(
    actor: Actor,
    assignmentId: string,
    endedAs: 'retired' | 'lost',
  ): Promise<RfidAssignmentResult> {
    requireOffice(actor);
    const outcome = await repository.endAssignment({
      assignmentId,
      endedAs,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    switch (outcome.kind) {
      case 'ended':
      case 'already_ended':
        return {
          assignment: toAssignmentView(outcome.assignment, outcome.card.uidNormalized),
          card: toCardView(outcome.card),
        };
      case 'assignment_not_found':
        throw new NotFoundError('RFID assignment');
      case 'assignment_not_active':
        throw assignmentNotActiveError(outcome.status);
    }
  }

  return {
    register,
    inventory,
    retiredCards,
    purgeCard,
    retireCard,
    voidCard,
    markLostCard,
    disableCard,
    reinstateCard,
    markFoundCard,
    assign,
    assignments,
    replace,
    retireAssignment: (actor, assignmentId) => endAssignment(actor, assignmentId, 'retired'),
    reportLost: (actor, assignmentId) => endAssignment(actor, assignmentId, 'lost'),
  };
}
