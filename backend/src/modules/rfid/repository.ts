import type { Knex } from 'knex';
import {
  isRfidCardActionable,
  isRfidCardUnissued,
  RFID_CARD_LIVE_STATUSES,
  type RfidAssignmentStatus,
  type RfidCardStockStatus,
} from '@rh-sti/shared';

/**
 * The RFID register's data layer: two tables, one writer per fact.
 *
 * The lock ladder is the ruled one (TC1/TC2): lock addresses come from unlocked pre-reads, and
 * inside a transaction the order is cards (ascending id) -> student -> predecessor assignment.
 * Every writer here starts on `rfid_cards` or reaches it through that order, because the partial
 * unique indexes on `rfid_assignments` are the last word on "one live per card / per student" and
 * the locks are what keep two writers from reaching them at once: an INSERT into the ledger takes
 * `FOR KEY SHARE` on both its card and its student, which queues behind the `FOR UPDATE` held here.
 *
 * Updates are guarded on the status read from the locked row. A zero-row update under `FOR UPDATE`
 * means the row moved inside a transaction that held the same lock - a contradiction, thrown rather
 * than papered over, exactly as the card module's writers do.
 *
 * Registration is the one statement with no lock to take: `INSERT ... ON CONFLICT ON CONSTRAINT
 * rfid_cards_uid_normalized_unique DO NOTHING RETURNING` under an explicit READ COMMITTED
 * transaction. The constraint name is declared in the migration so this clause addresses it rather
 * than guessing PostgreSQL's auto-name; `DO NOTHING` (never `DO UPDATE`) is what keeps a concurrent
 * duplicate a skipped insert instead of a rewrite of somebody else's registration.
 */

export type RfidCardRow = {
  readonly id: string;
  readonly uidNormalized: string;
  readonly stockStatus: RfidCardStockStatus;
  readonly registeredAt: Date;
  readonly registeredBy: string | null;
  readonly registeredByRole: string | null;
  readonly retiredAt: Date | null;
  readonly retiredBy: string | null;
  readonly retiredByRole: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type RfidAssignmentRow = {
  readonly id: string;
  readonly rfidCardId: string;
  readonly studentId: string;
  readonly status: RfidAssignmentStatus;
  readonly assignedAt: Date;
  readonly assignedBy: string | null;
  readonly assignedByRole: string | null;
  readonly retiredAt: Date | null;
  readonly retiredBy: string | null;
  readonly retiredByRole: string | null;
  readonly lostAt: Date | null;
  readonly lostBy: string | null;
  readonly lostByRole: string | null;
  readonly replacementOfAssignmentId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** A ledger row with the two display facts the office's list needs from its neighbours. */
export type RfidAssignmentListRow = RfidAssignmentRow & {
  readonly studentNumber: string;
  readonly studentName: string;
  readonly uidNormalized: string;
  /** `student_accounts.status`, or `null` for a roster entry that never registered. */
  readonly accountStatus: string | null;
};

/** The student's own half of eligibility, read the way issuance reads it. */
export type RfidStudentEligibility = {
  readonly studentId: string;
  readonly deletedAt: Date | null;
  readonly accountStatus: string | null;
};

export type RegisterCardWrite = {
  readonly uid: string;
  /** `in_stock`, or `visitor_pass` for the plastic the office keeps for the front desk. */
  readonly stockStatus: RfidCardStockStatus;
  readonly actorUserId: string;
  readonly actorRole: string;
};

export type RegisterCardOutcome =
  | { readonly kind: 'registered'; readonly card: RfidCardRow }
  | { readonly kind: 'already_registered'; readonly card: RfidCardRow }
  | { readonly kind: 'uid_not_reusable'; readonly card: RfidCardRow };

export type CardActionWrite = {
  readonly cardId: string;
  readonly actorUserId: string;
  readonly actorRole: string;
};

export type RetireCardOutcome =
  | { readonly kind: 'retired'; readonly card: RfidCardRow }
  | { readonly kind: 'already_retired'; readonly card: RfidCardRow }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_retirable'; readonly status: RfidCardStockStatus };

export type VoidCardOutcome =
  | { readonly kind: 'voided'; readonly card: RfidCardRow }
  | { readonly kind: 'already_voided'; readonly card: RfidCardRow }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_voidable'; readonly status: RfidCardStockStatus };

/**
 * The four writes the office makes about plastic it has not yet closed (owner's ruling of
 * 2026-11-24: `in_stock`, `visitor_pass` and `assigned` each offer all four buttons), plus the two
 * ways back onto the shelf.
 *
 * A button pressed on a card a student is holding ends that credential in the same transaction, as
 * `retired` attributed to the office - the ruling's own words, and the reason no `voided` or
 * `reinstated` assignment status exists. The card's status is what the button said; the ledger's is
 * what the office did to a credential, which is a retirement whichever button came first.
 *
 * None of these writes is attributed *on the card* except `retireCard`, whose move to `retired` is the
 * one the register's `retired_pairing` CHECK demands a trio for. A void, a loss or a reinstatement
 * carries no card-side metadata, because the constraint reads a trio as the evidence of a retirement
 * and these are not ones.
 */
export type DisableCardOutcome =
  | { readonly kind: 'disabled'; readonly card: RfidCardRow }
  | { readonly kind: 'already_disabled'; readonly card: RfidCardRow }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_disableable'; readonly status: RfidCardStockStatus };

export type MarkLostCardOutcome =
  | { readonly kind: 'lost'; readonly card: RfidCardRow }
  | { readonly kind: 'already_lost'; readonly card: RfidCardRow }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_losable'; readonly status: RfidCardStockStatus };

export type ReinstateCardOutcome =
  | { readonly kind: 'reinstated'; readonly card: RfidCardRow }
  | { readonly kind: 'already_reinstated'; readonly card: RfidCardRow }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_reinstateable'; readonly status: RfidCardStockStatus };

export type MarkFoundCardOutcome =
  | { readonly kind: 'found'; readonly card: RfidCardRow }
  | { readonly kind: 'already_found'; readonly card: RfidCardRow }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_findable'; readonly status: RfidCardStockStatus };

/**
 * The erasure of one retired card - the plastic, every credential that named it, every visit booked on
 * it and every passage made with it, in one transaction.
 *
 * `20261130000001_record_erasure` is what makes this possible at all: the register, the ledger and the
 * gate log each refuse a `DELETE` unless this transaction holds `app.erase_rfid_of` naming this card,
 * so the write is the only door and the three counts are the receipt for walking through it. The UID
 * travels because the row does not - by the time the office reads the answer, the register has no card
 * to name, and the number printed on the plastic is the one fact the confirmation can still show.
 *
 * `not_retired` is the refusal that keeps the folder the only door. A card still on the shelf, still
 * booked, still lost, still switched off or still voided has a future the office has not decided
 * about; an erase is what happens after that decision is made and written as `retired`.
 *
 * `has_successor` is the plastic analogue of a purged request whose card was replaced: the link lives
 * in the *ledger* (`replacement_of_assignment_id`, RESTRICTed), so an assignment of a newer card can
 * chain back through a row naming this one. Erasing would delete the row the newer card's history is
 * recorded against, which is why the constraint exists rather than being worked around.
 */
export type PurgeCardOutcome =
  | {
      readonly kind: 'purged';
      readonly uidNormalized: string;
      readonly assignmentsErased: number;
      readonly visitsErased: number;
      readonly eventsErased: number;
    }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'not_retired'; readonly status: RfidCardStockStatus }
  | { readonly kind: 'has_successor' };

/**
 * Exactly one of `uid` or `cardId` names the plastic, and `assignRfidSchema` is what makes that a
 * promise rather than a hope: `uid` is the scanner path, `cardId` the shelf path the office takes
 * because the shelf already holds the row.
 *
 * The student is named by their number rather than by a row id (owner's ruling of 2026-11-23): the
 * office has the roster card in front of it and types what is written on it. `student_number` is
 * unique and format-checked in `students`, so the number resolves to exactly one row or to none, and
 * the id it resolves to is the lock address the transaction takes.
 */
export type AssignWrite = {
  readonly uid?: string;
  readonly cardId?: string;
  readonly studentNumber: string;
  readonly actorUserId: string;
  readonly actorRole: string;
};

export type AssignOutcome =
  | {
      readonly kind: 'assigned';
      readonly assignment: RfidAssignmentRow;
      readonly card: RfidCardRow;
    }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_assignable'; readonly status: RfidCardStockStatus }
  | { readonly kind: 'student_not_found' }
  | { readonly kind: 'student_deleted' }
  | { readonly kind: 'student_not_verified'; readonly accountStatus: string | null }
  | { readonly kind: 'student_has_live_assignment'; readonly assignmentId: string };

export type ReplaceWrite = {
  readonly assignmentId: string;
  readonly studentId: string;
  readonly uid: string;
  readonly actorUserId: string;
  readonly actorRole: string;
};

export type ReplaceOutcome =
  | {
      readonly kind: 'replaced';
      readonly assignment: RfidAssignmentRow;
      readonly card: RfidCardRow;
      readonly predecessor: RfidAssignmentRow;
      readonly predecessorCard: RfidCardRow;
    }
  | { readonly kind: 'assignment_not_found' }
  | { readonly kind: 'assignment_not_active'; readonly status: RfidAssignmentStatus }
  | { readonly kind: 'identity_mismatch' }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_assignable'; readonly status: RfidCardStockStatus }
  | { readonly kind: 'same_card' }
  | { readonly kind: 'student_not_found' }
  | { readonly kind: 'student_deleted' }
  | { readonly kind: 'student_not_verified'; readonly accountStatus: string | null };

export type EndAssignmentWrite = {
  readonly assignmentId: string;
  readonly endedAs: 'retired' | 'lost';
  readonly actorUserId: string;
  readonly actorRole: string;
};

export type EndAssignmentOutcome =
  | { readonly kind: 'ended'; readonly assignment: RfidAssignmentRow; readonly card: RfidCardRow }
  | {
      readonly kind: 'already_ended';
      readonly assignment: RfidAssignmentRow;
      readonly card: RfidCardRow;
    }
  | { readonly kind: 'assignment_not_found' }
  | { readonly kind: 'assignment_not_active'; readonly status: RfidAssignmentStatus };

export type RfidCardFilter = {
  readonly uid?: string;
  readonly stockStatus?: RfidCardStockStatus;
  readonly limit: number;
  readonly offset: number;
};

export type RfidAssignmentFilter = {
  readonly studentId?: string;
  readonly status?: RfidAssignmentStatus;
  /** Student number or name, as typed; the ledger row is found through its holder. */
  readonly search?: string;
  readonly limit: number;
  readonly offset: number;
};

/**
 * A retired card with the name of whoever retired it.
 *
 * The one fact the card table holds as an id and the office reads as a person. `retired_by` points
 * at a login that outlives the credential, so the name arrives through a join rather than a
 * snapshot - and null when the administrator has since left the school.
 *
 * The two flags are the shelf's notice about Delete forever: one says whether the erase will refuse,
 * the other says how far past the plastic it reaches. Neither is the gate - the transaction re-reads
 * both under a lock - and both exist so the office is not the one to discover them after a click.
 */
export type RfidRetiredCardRow = RfidCardRow & {
  readonly retiredByFullName: string | null;
  /**
   * Whether a credential issued *after* this one chains back through it. `rfid_assignments` carries
   * the link and RESTRICTs its removal, so an erase here would rewrite a newer card's history.
   */
  readonly hasSuccessor: boolean;
  /**
   * Whether this plastic was ever booked as a visitor's pass. The erase takes those book entries with
   * it - the visit is recorded against the pass, and the pass is what is being destroyed.
   */
  readonly hasVisits: boolean;
};

/** Retired plastic has no filter to offer: the status is what defines the list. */
export type RfidRetiredCardFilter = {
  readonly limit: number;
  readonly offset: number;
};

export interface RfidRepository {
  /** Unlocked, for the service's specific refusal and for the lock address. */
  findCardByUid(uid: string): Promise<RfidCardRow | null>;
  findAssignmentById(assignmentId: string): Promise<RfidAssignmentRow | null>;
  findLiveAssignmentByStudent(studentId: string): Promise<RfidAssignmentRow | null>;
  studentEligibility(studentId: string): Promise<RfidStudentEligibility | null>;
  registerCard(write: RegisterCardWrite): Promise<RegisterCardOutcome>;
  retireCard(write: CardActionWrite): Promise<RetireCardOutcome>;
  voidCard(write: CardActionWrite): Promise<VoidCardOutcome>;
  disableCard(write: CardActionWrite): Promise<DisableCardOutcome>;
  markLostCard(write: CardActionWrite): Promise<MarkLostCardOutcome>;
  reinstateCard(write: CardActionWrite): Promise<ReinstateCardOutcome>;
  markFoundCard(write: CardActionWrite): Promise<MarkFoundCardOutcome>;
  assign(write: AssignWrite): Promise<AssignOutcome>;
  replace(write: ReplaceWrite): Promise<ReplaceOutcome>;
  endAssignment(write: EndAssignmentWrite): Promise<EndAssignmentOutcome>;
  cardInventory(filter: RfidCardFilter): Promise<{ items: readonly RfidCardRow[]; total: number }>;
  assignmentList(
    filter: RfidAssignmentFilter,
  ): Promise<{ items: readonly RfidAssignmentListRow[]; total: number }>;
  /**
   * The retired cards, newest retirement first - the register's own answer to "which plastic left
   * service, and who took it out".
   *
   * Not `cardInventory` with a status filter, because that list is ordered by registration for the
   * desk that hands cards out, and it never names the administrator. A retired card is not stock: it
   * belongs to a list read backwards through time, and it is a question about an act, so it carries
   * the actor.
   */
  retiredCards(
    filter: RfidRetiredCardFilter,
  ): Promise<{ items: readonly RfidRetiredCardRow[]; total: number }>;
  /**
   * Erase one retired card and everything that names it. Under the card's lock, and only with the
   * erasure ticket this transaction sets for that one row.
   */
  purgeCard(cardId: string): Promise<PurgeCardOutcome>;
}

type CardDbRow = {
  id: string;
  uid_normalized: string;
  stock_status: string;
  registered_at: Date;
  registered_by: string | null;
  registered_by_role: string | null;
  retired_at: Date | null;
  retired_by: string | null;
  retired_by_role: string | null;
  created_at: Date;
  updated_at: Date;
};

type AssignmentDbRow = {
  id: string;
  rfid_card_id: string;
  student_id: string;
  status: string;
  assigned_at: Date;
  assigned_by: string | null;
  assigned_by_role: string | null;
  retired_at: Date | null;
  retired_by: string | null;
  retired_by_role: string | null;
  lost_at: Date | null;
  lost_by: string | null;
  lost_by_role: string | null;
  replacement_of_assignment_id: string | null;
  created_at: Date;
  updated_at: Date;
};

type AssignmentDetailDbRow = AssignmentDbRow & {
  student_number: string;
  first_name: string;
  middle_name: string;
  last_name: string;
  uid_normalized: string;
  account_status: string | null;
};

type EligibilityDbRow = {
  id: string;
  deleted_at: Date | null;
  account_status: string | null;
};

/**
 * The card row, plus the retiring administrator's name read through the id that may be null, plus the
 * two facts the shelf needs about Delete forever before the button is pressed. Both are bare
 * `EXISTS` predicates, which PostgreSQL answers as a boolean the driver hands over already narrowed.
 */
type RetiredCardDbRow = CardDbRow & {
  retired_by_full_name: string | null;
  has_successor: boolean;
  has_visits: boolean;
};

function toCard(row: CardDbRow): RfidCardRow {
  return {
    id: row.id,
    uidNormalized: row.uid_normalized,
    stockStatus: row.stock_status as RfidCardStockStatus,
    registeredAt: row.registered_at,
    registeredBy: row.registered_by,
    registeredByRole: row.registered_by_role,
    retiredAt: row.retired_at,
    retiredBy: row.retired_by,
    retiredByRole: row.retired_by_role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAssignment(row: AssignmentDbRow): RfidAssignmentRow {
  return {
    id: row.id,
    rfidCardId: row.rfid_card_id,
    studentId: row.student_id,
    status: row.status as RfidAssignmentStatus,
    assignedAt: row.assigned_at,
    assignedBy: row.assigned_by,
    assignedByRole: row.assigned_by_role,
    retiredAt: row.retired_at,
    retiredBy: row.retired_by,
    retiredByRole: row.retired_by_role,
    lostAt: row.lost_at,
    lostBy: row.lost_by,
    lostByRole: row.lost_by_role,
    replacementOfAssignmentId: row.replacement_of_assignment_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toListRow(row: AssignmentDetailDbRow): RfidAssignmentListRow {
  return {
    ...toAssignment(row),
    studentNumber: row.student_number,
    studentName: [row.first_name, row.middle_name, row.last_name]
      .filter((part): part is string => Boolean(part && part.trim().length > 0))
      .join(' '),
    uidNormalized: row.uid_normalized,
    accountStatus: row.account_status,
  };
}

/**
 * The retired card, with whoever retired it named if they still have a login.
 *
 * `retired_by` is `ON DELETE SET NULL` in the register's schema, so the null is the normal answer for
 * an administrator who has since left, and the screen has to render a row that names no person.
 */
function toRetiredCard(row: RetiredCardDbRow): RfidRetiredCardRow {
  return {
    ...toCard(row),
    retiredByFullName: row.retired_by_full_name,
    hasSuccessor: row.has_successor,
    hasVisits: row.has_visits,
  };
}

function firstOf<T>(result: T | T[] | undefined): T | undefined {
  return Array.isArray(result) ? result[0] : result;
}
/** The transaction-start clock, which `registered_at` and `assigned_at` are ruled to equal. */
function transactionClock(trx: Knex.Transaction): Knex.Raw {
  return trx.raw('transaction_timestamp()');
}

export function createRfidRepository(db: Knex): RfidRepository {
  async function lockCard(trx: Knex.Transaction, cardId: string): Promise<CardDbRow | undefined> {
    return trx('rfid_cards').where({ id: cardId }).forUpdate().first<CardDbRow>();
  }

  async function lockStudent(
    trx: Knex.Transaction,
    studentId: string,
  ): Promise<{ id: string; deleted_at: Date | null } | undefined> {
    return trx('students')
      .select('id', 'deleted_at')
      .where({ id: studentId })
      .forUpdate()
      .first<{ id: string; deleted_at: Date | null }>();
  }

  async function accountStatusOf(trx: Knex.Transaction, studentId: string): Promise<string | null> {
    const account = await trx('student_accounts')
      .select('status')
      .where({ student_id: studentId })
      .first<{ status: string }>();
    return account?.status ?? null;
  }

  async function liveAssignmentOf(
    trx: Knex.Transaction,
    studentId: string,
  ): Promise<AssignmentDbRow | undefined> {
    return trx('rfid_assignments')
      .where({ student_id: studentId, status: 'assigned' })
      .first<AssignmentDbRow>();
  }

  /**
   * The credential a card-level button ends, closed as `retired` and attributed to the office
   * (owner's ruling of 2026-11-24: one ledger word for what the office did to a credential, whatever
   * it then said about the plastic).
   *
   * The read needs no lock because the caller holds the card's: `one_live_per_card` can only be
   * entered by a writer that locks this card first - an assign or a replacement both take it before
   * the ledger row - so while this transaction holds it, at most the one row it finds can exist, and
   * it cannot be replaced by another. The update is still guarded on the status it read, so a row
   * that somehow moved inside this transaction throws rather than leaving the card without a holder
   * and the holder without a card.
   *
   * No card metadata is written here: a `voided` or `lost` card carries no trio, and the register's
   * pairing CHECK is exactly what would catch an attempt to give it one.
   */
  async function closeLiveAssignment(
    trx: Knex.Transaction,
    cardId: string,
    write: CardActionWrite,
  ): Promise<void> {
    const live = await trx('rfid_assignments')
      .where({ rfid_card_id: cardId, status: 'assigned' })
      .first<AssignmentDbRow>();
    if (!live) return;

    await lockStudent(trx, live.student_id);

    const ended = await trx('rfid_assignments')
      .update({
        status: 'retired',
        retired_at: transactionClock(trx),
        retired_by: write.actorUserId,
        retired_by_role: write.actorRole,
      })
      .where({ id: live.id, status: 'assigned' })
      .returning<AssignmentDbRow>('*');
    if (!firstOf(ended)) {
      throw new Error('RFID card action closed a live assignment that was no longer live.');
    }
  }

  /** The born-live insert the write guard insists on: attributed, in the office's capacity. */
  async function insertAssignment(
    trx: Knex.Transaction,
    values: {
      cardId: string;
      studentId: string;
      actorUserId: string;
      actorRole: string;
      replacementOf?: string;
    },
  ): Promise<RfidAssignmentRow> {
    const inserted = await trx('rfid_assignments')
      .insert({
        rfid_card_id: values.cardId,
        student_id: values.studentId,
        status: 'assigned',
        assigned_at: transactionClock(trx),
        assigned_by: values.actorUserId,
        assigned_by_role: values.actorRole,
        ...(values.replacementOf === undefined
          ? {}
          : { replacement_of_assignment_id: values.replacementOf }),
      })
      .returning<AssignmentDbRow>('*');
    const row = firstOf(inserted);
    if (!row) throw new Error('RFID assignment insert returned no row.');
    return toAssignment(row);
  }

  /**
   * The one guarded status write. `from` is the state the caller read under the lock and is usually a
   * single status; `RFID_CARD_LIVE_STATUSES` is the one place a set is passed, because an assignment
   * ending moves a card out of whichever of the two live statuses it happens to be in - `assigned` or
   * `disabled` - and the ledger row, not the card's own word, is what says the ending is legal.
   */
  async function moveCard(
    trx: Knex.Transaction,
    cardId: string,
    from: RfidCardStockStatus | readonly RfidCardStockStatus[],
    to: RfidCardStockStatus,
    retirement?: { actorUserId: string; actorRole: string },
  ): Promise<RfidCardRow> {
    const moved = await trx('rfid_cards')
      .update({
        stock_status: to,
        // A retirement is attributed; a loss on the card is not (W-3: loss metadata lives on the
        // assignment only), and neither is a void.
        ...(retirement
          ? {
              retired_at: transactionClock(trx),
              retired_by: retirement.actorUserId,
              retired_by_role: retirement.actorRole,
            }
          : {}),
      })
      .where({ id: cardId })
      .whereIn('stock_status', typeof from === 'string' ? [from] : [...from])
      .returning<CardDbRow>('*');
    const row = firstOf(moved);
    if (!row) throw new Error(`RFID card update to ${to} returned no row.`);
    return toCard(row);
  }

  return {
    async findCardByUid(uid) {
      const row = await db('rfid_cards').where({ uid_normalized: uid }).first<CardDbRow>();
      return row ? toCard(row) : null;
    },

    async findAssignmentById(assignmentId) {
      const row = await db('rfid_assignments').where({ id: assignmentId }).first<AssignmentDbRow>();
      return row ? toAssignment(row) : null;
    },

    async findLiveAssignmentByStudent(studentId) {
      const row = await db('rfid_assignments')
        .where({ student_id: studentId, status: 'assigned' })
        .first<AssignmentDbRow>();
      return row ? toAssignment(row) : null;
    },

    async studentEligibility(studentId) {
      const row = await db('students')
        .leftJoin('student_accounts', 'student_accounts.student_id', 'students.id')
        .select('students.id', 'students.deleted_at', 'student_accounts.status as account_status')
        .where('students.id', studentId)
        .first<EligibilityDbRow>();
      return row
        ? { studentId: row.id, deletedAt: row.deleted_at, accountStatus: row.account_status }
        : null;
    },

    async registerCard(write) {
      // Explicit READ COMMITTED is load-bearing (TC2): the conflict branch reads the row another
      // transaction may have just committed, and a snapshot taken at transaction start would not
      // see it - the replay would answer 500 where the register holds the card.
      return db.transaction(
        async (trx) => {
          // The status is a bound parameter, never a word spliced into the SQL: `write.stockStatus`
          // reaches here through a zod enum and one boolean the service reads, and a writer that
          // interpolated it would let the register be told anything at all.
          const inserted = await trx.raw<{ rows: CardDbRow[] }>(
            `INSERT INTO rfid_cards
               (uid_normalized, stock_status, registered_at, registered_by, registered_by_role)
             VALUES (?, ?, transaction_timestamp(), ?, ?)
             ON CONFLICT ON CONSTRAINT rfid_cards_uid_normalized_unique DO NOTHING
             RETURNING *`,
            [write.uid, write.stockStatus, write.actorUserId, write.actorRole],
          );

          const fresh = inserted.rows[0];
          if (fresh)
            return { kind: 'registered', card: toCard(fresh) } satisfies RegisterCardOutcome;

          const existing = await trx('rfid_cards')
            .where({ uid_normalized: write.uid })
            .first<CardDbRow>();
          if (!existing) {
            // The insert was skipped but no row is visible: fail closed rather than guess.
            throw new Error('RFID registration conflicted but no card row is visible.');
          }

          // Unissued plastic of either kind replays as the same registration restated. A pass that
          // was already on the visitor shelf is no more a second card than a spare in the drawer is.
          if (isRfidCardUnissued(existing.stock_status as RfidCardStockStatus)) {
            return {
              kind: 'already_registered',
              card: toCard(existing),
            } satisfies RegisterCardOutcome;
          }
          return { kind: 'uid_not_reusable', card: toCard(existing) } satisfies RegisterCardOutcome;
        },
        { isolationLevel: 'read committed' },
      );
    },

    async retireCard(write) {
      return db.transaction(async (trx) => {
        const card = await lockCard(trx, write.cardId);
        if (!card) return { kind: 'card_not_found' } satisfies RetireCardOutcome;

        const status = card.stock_status as RfidCardStockStatus;
        if (status === 'retired') {
          return { kind: 'already_retired', card: toCard(card) } satisfies RetireCardOutcome;
        }
        // Every card with a future can be retired as surplus, including the one a student is named on:
        // the button's whole point on 2026-11-24 was that the office does not have to find the ledger
        // row to close a card it is standing in front of. The three single-door statuses and the
        // closed one are refused - a lost card is recovered first, and retired is not a second word
        // for a retirement.
        if (!isRfidCardActionable(status)) {
          return { kind: 'card_not_retirable', status } satisfies RetireCardOutcome;
        }

        await closeLiveAssignment(trx, write.cardId, write);
        const after = await moveCard(trx, write.cardId, status, 'retired', write);
        return { kind: 'retired', card: after } satisfies RetireCardOutcome;
      });
    },

    async voidCard(write) {
      return db.transaction(async (trx) => {
        const card = await lockCard(trx, write.cardId);
        if (!card) return { kind: 'card_not_found' } satisfies VoidCardOutcome;

        const status = card.stock_status as RfidCardStockStatus;
        if (status === 'voided') {
          return { kind: 'already_voided', card: toCard(card) } satisfies VoidCardOutcome;
        }
        if (!isRfidCardActionable(status)) {
          return { kind: 'card_not_voidable', status } satisfies VoidCardOutcome;
        }

        // A void carries no attribution by ruling - the office's own decision about plastic it can
        // no longer stand behind leaves no per-row evidence to record. It is no longer final either:
        // the 2026-11-24 ruling gave `voided` the same single door `lost` has, so a write-off the
        // office regretted is a Re-instate away from the shelf. A held card's credential still ends,
        // and ends as a retirement, because the card leaving is the office's decision about it.
        await closeLiveAssignment(trx, write.cardId, write);
        const after = await moveCard(trx, write.cardId, status, 'voided');
        return { kind: 'voided', card: after } satisfies VoidCardOutcome;
      });
    },

    async markLostCard(write) {
      return db.transaction(async (trx) => {
        const card = await lockCard(trx, write.cardId);
        if (!card) return { kind: 'card_not_found' } satisfies MarkLostCardOutcome;

        const status = card.stock_status as RfidCardStockStatus;
        if (status === 'lost') {
          return { kind: 'already_lost', card: toCard(card) } satisfies MarkLostCardOutcome;
        }
        if (!isRfidCardActionable(status)) {
          return { kind: 'card_not_losable', status } satisfies MarkLostCardOutcome;
        }

        // The card takes the button's word and no attribution: loss metadata lives on the assignment
        // (W-3), and the ledger row this write closes - if there is one - is closed as retired, which
        // is the office's decision about the credential rather than a report of a lost one. Spare
        // plastic missing from the drawer has no row to end, and says so by ending nothing.
        await closeLiveAssignment(trx, write.cardId, write);
        const after = await moveCard(trx, write.cardId, status, 'lost');
        return { kind: 'lost', card: after } satisfies MarkLostCardOutcome;
      });
    },

    async disableCard(write) {
      return db.transaction(async (trx) => {
        const card = await lockCard(trx, write.cardId);
        if (!card) return { kind: 'card_not_found' } satisfies DisableCardOutcome;

        const status = card.stock_status as RfidCardStockStatus;
        if (status === 'disabled') {
          return { kind: 'already_disabled', card: toCard(card) } satisfies DisableCardOutcome;
        }
        // The office's ruling of 2026-11-24 widens this to every card with a future and reverses the
        // one from the same day that let only a worn card be switched off: the drawer's plastic can be
        // put out of service too, so the button means *this card does not work*, not *a name is on it*.
        // A lost, voided or retired card has its own single word for what happens next.
        if (!isRfidCardActionable(status)) {
          return { kind: 'card_not_disableable', status } satisfies DisableCardOutcome;
        }

        // No ledger row is touched: on a worn card the credential is switched off rather than ended,
        // and on spare plastic there is no credential to switch. Re-instate is the way out of either,
        // and it is the write that ends a held card's row.
        const after = await moveCard(trx, write.cardId, status, 'disabled');
        return { kind: 'disabled', card: after } satisfies DisableCardOutcome;
      });
    },

    async reinstateCard(write) {
      return db.transaction(async (trx) => {
        const card = await lockCard(trx, write.cardId);
        if (!card) return { kind: 'card_not_found' } satisfies ReinstateCardOutcome;

        const status = card.stock_status as RfidCardStockStatus;
        if (status === 'in_stock') {
          return { kind: 'already_reinstated', card: toCard(card) } satisfies ReinstateCardOutcome;
        }
        // The two doors this write owns: the office's ruling of 2026-11-24 puts switched-off and
        // written-off plastic back on the shelf rather than back in the pocket it came from. A card
        // reported missing has its own word for the same move - Recover - and the office is not asked
        // to know which of the two the row behind it came through.
        if (status !== 'disabled' && status !== 'voided') {
          return { kind: 'card_not_reinstateable', status } satisfies ReinstateCardOutcome;
        }

        // Onto the shelf means nobody is holding it, so a live row naming this card ends here, as a
        // retirement, before the card moves - the same ruling the other three buttons follow.
        await closeLiveAssignment(trx, write.cardId, write);
        const after = await moveCard(trx, write.cardId, status, 'in_stock');
        return { kind: 'reinstated', card: after } satisfies ReinstateCardOutcome;
      });
    },

    async markFoundCard(write) {
      return db.transaction(async (trx) => {
        const card = await lockCard(trx, write.cardId);
        if (!card) return { kind: 'card_not_found' } satisfies MarkFoundCardOutcome;

        const status = card.stock_status as RfidCardStockStatus;
        if (status === 'in_stock') {
          return { kind: 'already_found', card: toCard(card) } satisfies MarkFoundCardOutcome;
        }
        if (status !== 'lost') {
          return { kind: 'card_not_findable', status } satisfies MarkFoundCardOutcome;
        }

        // Found plastic goes back on the shelf, not back on its old holder's name (owner's ruling of
        // 2026-11-23). The assignment that ended as `lost` stays ended in the ledger - a return is not
        // a reactivation - and the next office write that hands this card out is a fresh row.
        const after = await moveCard(trx, write.cardId, 'lost', 'in_stock');
        return { kind: 'found', card: after } satisfies MarkFoundCardOutcome;
      });
    },

    async assign(write) {
      // The lock address comes from an unlocked pre-read (TC1); the locked row has the last word.
      // The scanner names the plastic by UID; the shelf already holds the row and so names it by id.
      const candidate = await (
        write.cardId
          ? db('rfid_cards').select('id').where({ id: write.cardId })
          : db('rfid_cards')
              .select('id')
              .where({ uid_normalized: write.uid ?? null })
      ).first<{ id: string }>();
      if (!candidate) return { kind: 'card_not_found' } satisfies AssignOutcome;

      // The officer types the number off the roster card, so the id it names is resolved here,
      // unlocked, exactly as the card's id is: both pre-reads produce lock addresses, and the locked
      // rows below have the last word on what may be written.
      const holder = await db('students')
        .select('id')
        .where({ student_number: write.studentNumber })
        .first<{ id: string }>();
      if (!holder) return { kind: 'student_not_found' } satisfies AssignOutcome;

      return db.transaction(async (trx) => {
        const card = await lockCard(trx, candidate.id);
        if (!card) return { kind: 'card_not_found' } satisfies AssignOutcome;

        const stockStatus = card.stock_status as RfidCardStockStatus;
        if (stockStatus !== 'in_stock') {
          return { kind: 'card_not_assignable', status: stockStatus } satisfies AssignOutcome;
        }

        const student = await lockStudent(trx, holder.id);
        if (!student) return { kind: 'student_not_found' } satisfies AssignOutcome;
        if (student.deleted_at !== null) return { kind: 'student_deleted' } satisfies AssignOutcome;

        const accountStatus = await accountStatusOf(trx, holder.id);
        if (accountStatus !== 'verified') {
          return { kind: 'student_not_verified', accountStatus } satisfies AssignOutcome;
        }

        const live = await liveAssignmentOf(trx, holder.id);
        if (live) {
          return {
            kind: 'student_has_live_assignment',
            assignmentId: live.id,
          } satisfies AssignOutcome;
        }

        const assignment = await insertAssignment(trx, {
          cardId: card.id,
          studentId: holder.id,
          actorUserId: write.actorUserId,
          actorRole: write.actorRole,
        });
        const after = await moveCard(trx, card.id, 'in_stock', 'assigned');

        return { kind: 'assigned', assignment, card: after } satisfies AssignOutcome;
      });
    },

    async replace(write) {
      // Two unlocked pre-reads give the two card lock addresses; the predecessor itself is locked
      // last, after the student, per the ruled order.
      const predecessorPre = await db('rfid_assignments')
        .select('id', 'rfid_card_id', 'student_id', 'status')
        .where({ id: write.assignmentId })
        .first<Pick<AssignmentDbRow, 'id' | 'rfid_card_id' | 'student_id' | 'status'>>();
      if (!predecessorPre) return { kind: 'assignment_not_found' } satisfies ReplaceOutcome;

      const newCardPre = await db('rfid_cards')
        .select('id')
        .where({ uid_normalized: write.uid })
        .first<{ id: string }>();
      if (!newCardPre) return { kind: 'card_not_found' } satisfies ReplaceOutcome;

      return db.transaction(async (trx) => {
        // Cards ascending, deduplicated - a replacement naming the same card twice locks it once.
        const cardIds = [...new Set([predecessorPre.rfid_card_id, newCardPre.id])].sort();
        const lockedCards = new Map<string, CardDbRow>();
        for (const cardId of cardIds) {
          const card = await lockCard(trx, cardId);
          if (!card) return { kind: 'card_not_found' } satisfies ReplaceOutcome;
          lockedCards.set(cardId, card);
        }

        const student = await lockStudent(trx, write.studentId);
        if (!student) return { kind: 'student_not_found' } satisfies ReplaceOutcome;
        if (student.deleted_at !== null)
          return { kind: 'student_deleted' } satisfies ReplaceOutcome;

        const accountStatus = await accountStatusOf(trx, write.studentId);
        if (accountStatus !== 'verified') {
          return { kind: 'student_not_verified', accountStatus } satisfies ReplaceOutcome;
        }

        const predecessorRow = await trx('rfid_assignments')
          .where({ id: write.assignmentId })
          .forUpdate()
          .first<AssignmentDbRow>();
        if (!predecessorRow) return { kind: 'assignment_not_found' } satisfies ReplaceOutcome;

        const predecessorStatus = predecessorRow.status as RfidAssignmentStatus;
        if (predecessorStatus !== 'assigned') {
          return {
            kind: 'assignment_not_active',
            status: predecessorStatus,
          } satisfies ReplaceOutcome;
        }
        if (predecessorRow.student_id !== write.studentId) {
          return { kind: 'identity_mismatch' } satisfies ReplaceOutcome;
        }

        const oldCard = lockedCards.get(predecessorRow.rfid_card_id);
        const newCard = lockedCards.get(newCardPre.id);
        if (!oldCard || !newCard) {
          throw new Error('RFID replacement lost a card row it had locked.');
        }
        if (oldCard.id === newCard.id) return { kind: 'same_card' } satisfies ReplaceOutcome;

        const newStock = newCard.stock_status as RfidCardStockStatus;
        if (newStock !== 'in_stock') {
          return { kind: 'card_not_assignable', status: newStock } satisfies ReplaceOutcome;
        }

        // Under the student lock the live row must be the predecessor itself: it is live, it belongs
        // to this student, and the partial unique index admits no second. Anything else is a
        // contradiction the schema says cannot exist.
        const live = await liveAssignmentOf(trx, write.studentId);
        if (!live || live.id !== write.assignmentId) {
          throw new Error('RFID replacement found a live assignment that is not its predecessor.');
        }

        // The predecessor ends as `replaced` with no attribution of its own: the successor's
        // assigned_* trio and its link are the record of who and when (no replaced_* columns exist).
        const ended = await trx('rfid_assignments')
          .update({ status: 'replaced' })
          .where({ id: write.assignmentId, status: 'assigned' })
          .returning<AssignmentDbRow>('*');
        const endedRow = firstOf(ended);
        if (!endedRow) throw new Error('RFID predecessor update returned no row.');
        const predecessor = toAssignment(endedRow);

        // The old plastic retires: a credential that was superseded is plastic the office no longer
        // stands behind. The from-set is the live pair because a disabled card is still worn on the
        // ledger, and being switched off is not a reason a replacement cannot be filed for it. The
        // new card goes out.
        const predecessorCard = await moveCard(
          trx,
          oldCard.id,
          RFID_CARD_LIVE_STATUSES,
          'retired',
          write,
        );
        const after = await moveCard(trx, newCard.id, 'in_stock', 'assigned');

        const assignment = await insertAssignment(trx, {
          cardId: newCard.id,
          studentId: write.studentId,
          actorUserId: write.actorUserId,
          actorRole: write.actorRole,
          replacementOf: write.assignmentId,
        });

        return {
          kind: 'replaced',
          assignment,
          card: after,
          predecessor,
          predecessorCard,
        } satisfies ReplaceOutcome;
      });
    },

    async endAssignment(write) {
      const pre = await db('rfid_assignments')
        .select('id', 'rfid_card_id', 'student_id')
        .where({ id: write.assignmentId })
        .first<Pick<AssignmentDbRow, 'id' | 'rfid_card_id' | 'student_id'>>();
      if (!pre) return { kind: 'assignment_not_found' } satisfies EndAssignmentOutcome;

      return db.transaction(async (trx) => {
        const card = await lockCard(trx, pre.rfid_card_id);
        if (!card) throw new Error('RFID assignment names a card row that is not in the register.');

        await lockStudent(trx, pre.student_id);

        const row = await trx('rfid_assignments')
          .where({ id: write.assignmentId })
          .forUpdate()
          .first<AssignmentDbRow>();
        if (!row) return { kind: 'assignment_not_found' } satisfies EndAssignmentOutcome;

        const status = row.status as RfidAssignmentStatus;
        if (status === write.endedAs) {
          // A restatement: the first call's timestamp and name, nothing added.
          return {
            kind: 'already_ended',
            assignment: toAssignment(row),
            card: toCard(card),
          } satisfies EndAssignmentOutcome;
        }
        if (status !== 'assigned') {
          return { kind: 'assignment_not_active', status } satisfies EndAssignmentOutcome;
        }

        const ending =
          write.endedAs === 'retired'
            ? {
                retired_at: transactionClock(trx),
                retired_by: write.actorUserId,
                retired_by_role: write.actorRole,
              }
            : {
                lost_at: transactionClock(trx),
                lost_by: write.actorUserId,
                lost_by_role: write.actorRole,
              };

        const moved = await trx('rfid_assignments')
          .update({ status: write.endedAs, ...ending })
          .where({ id: write.assignmentId, status: 'assigned' })
          .returning<AssignmentDbRow>('*');
        const movedRow = firstOf(moved);
        if (!movedRow) throw new Error('RFID assignment ending returned no row.');
        const assignment = toAssignment(movedRow);

        // Loss atomicity is this transaction's promise, not the schema's: the assignment's loss and
        // the card's move to `lost` commit together or not at all. The card's loss carries no
        // attribution (W-3); a retirement carries the office's. The from-set is the live pair: an
        // assignment ends the same way whether or not the office switched the plastic off first.
        const after =
          write.endedAs === 'retired'
            ? await moveCard(trx, card.id, RFID_CARD_LIVE_STATUSES, 'retired', write)
            : await moveCard(trx, card.id, RFID_CARD_LIVE_STATUSES, 'lost');

        return { kind: 'ended', assignment, card: after } satisfies EndAssignmentOutcome;
      });
    },

    async cardInventory(filter) {
      const base = db('rfid_cards');
      if (filter.uid) void base.where({ uid_normalized: filter.uid });
      if (filter.stockStatus) void base.where({ stock_status: filter.stockStatus });

      const [rows, countRow] = await Promise.all([
        base
          .clone()
          .orderBy('registered_at', 'asc')
          .orderBy('id', 'asc')
          .limit(filter.limit)
          .offset(filter.offset) as unknown as Promise<CardDbRow[]>,
        base.clone().count('id as count').first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toCard), total: Number(countRow?.count ?? 0) };
    },

    /**
     * The plastic the office took out of service, most recent retirement first.
     *
     * Ordered by the act rather than the registration, because the inventory list already answers
     * "what is on the shelf" in the order a desk hands things out. Nobody asks which retired card was
     * bought first; they ask which one was retired last and by whom.
     *
     * The join is LEFT, for the same reason the assignment list leaves `student_accounts` left: the
     * card outlives the login that retired it. `retired_by` is set null when that administrator's own
     * account is deleted, and a retirement with no name is still a retirement that happened.
     */
    async retiredCards(filter) {
      const base = () =>
        db('rfid_cards')
          .where({ stock_status: 'retired' })
          .leftJoin('users', 'users.id', 'rfid_cards.retired_by');

      const [rows, countRow] = await Promise.all([
        base()
          .select(
            'rfid_cards.*',
            'users.full_name as retired_by_full_name',
            // Read beside the row so the shelf can say what Delete forever will do before it is
            // asked. Neither is the gate - the erase re-reads both under the card's lock - and each is
            // the same RESTRICT the transaction would meet, read from the row that would be stranded
            // rather than from this one. The first is a refusal (a newer card's history runs through
            // this plastic); the second is a scope notice (the visit book goes with the pass).
            db.raw(
              `EXISTS (
                 SELECT 1 FROM rfid_assignments succ
                  WHERE succ.replacement_of_assignment_id IN (
                    SELECT a.id FROM rfid_assignments a WHERE a.rfid_card_id = rfid_cards.id
                  )
               ) as has_successor`,
            ),
            db.raw(
              'EXISTS (SELECT 1 FROM visitors visit WHERE visit.rfid_card_id = rfid_cards.id) as has_visits',
            ),
          )
          .orderBy('rfid_cards.retired_at', 'desc')
          .orderBy('rfid_cards.id', 'desc')
          .limit(filter.limit)
          .offset(filter.offset) as unknown as Promise<RetiredCardDbRow[]>,
        base().count('rfid_cards.id as count').first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toRetiredCard), total: Number(countRow?.count ?? 0) };
    },

    /**
     * Take one retired card out of the register entirely: the plastic, the credentials named on it, the
     * visits booked with it, the passages made with it.
     *
     * The lock comes first, and it is the same card lock every other writer on this table takes - the
     * desk's `retire`, a booking, a gate scan - so the erase cannot slip between a status read and the
     * rows it decides about. Nothing else can be mid-flight on this card while the transaction holds
     * it, which is what makes the two reads below the last word rather than a race.
     *
     * The deletions run dependant-first, in the order the foreign keys demand: `campus_events.card_id`,
     * then `visitors.rfid_card_id`, then `rfid_assignments.rfid_card_id`, and the card itself last.
     * Those three are the whole set of tables naming `rfid_cards` (the register's own migration and the
     * campus one, each RESTRICT), so no fourth row can be left stranded and the card delete would fail
     * loudly if one were. Removing the visitor rows does cascade a `SET NULL` into any *other* card's
     * passages that named them; that edge was written to survive a departed account and the book's own
     * rows are what is being erased.
     *
     * `app.erase_rfid_of` is `SET LOCAL` - transaction-scoped, `is_local` true - so the value is gone at
     * commit or rollback and no connection on the pool can carry the door open into the next request.
     * It names one card id, which is what binds the three guards to this erasure: a gate log entry for
     * different plastic is not reachable from here.
     */
    async purgeCard(cardId) {
      return db.transaction(async (trx) => {
        const card = await lockCard(trx, cardId);
        if (!card) return { kind: 'card_not_found' } satisfies PurgeCardOutcome;

        // The shelf is the only door to this path. A card still on it - spare, booked, worn, switched
        // off, or a successor waiting to be written off - has a future the office has not decided
        // about, and erasing one would skip the act that made the destruction deliberate.
        if (card.stock_status !== 'retired') {
          return {
            kind: 'not_retired',
            status: card.stock_status as RfidCardStockStatus,
          } satisfies PurgeCardOutcome;
        }

        // The one thing an erase still refuses. The link lives on the *successor* row, so this reads
        // outward from this card's assignments: a row anywhere in the ledger naming one of them as its
        // predecessor is a newer credential whose history runs through this plastic, and
        // `replacement_of_assignment_id ... ON DELETE RESTRICT` is the schema saying so. A successor of
        // this same card cannot exist (a replacement always moves to fresh stock, and a retired card
        // never holds a credential again), so the unqualified search is both the gate and the flag the
        // shelf prints.
        const held = await trx('rfid_assignments')
          .where({ rfid_card_id: cardId })
          .select<{ id: string }[]>('id');

        if (held.length > 0) {
          const chained = await trx('rfid_assignments')
            .whereIn(
              'replacement_of_assignment_id',
              held.map((row) => row.id),
            )
            .first('id');

          if (chained) return { kind: 'has_successor' } satisfies PurgeCardOutcome;
        }

        await trx.raw("select set_config('app.erase_rfid_of', ?, true)", [cardId]);

        const eventsErased = await trx('campus_events').where({ card_id: cardId }).del();
        const visitsErased = await trx('visitors').where({ rfid_card_id: cardId }).del();
        const assignmentsErased = await trx('rfid_assignments')
          .where({ rfid_card_id: cardId })
          .del();

        const erased = await trx('rfid_cards').where({ id: cardId }).del();
        if (erased !== 1) {
          throw new Error('RFID erasure deleted a card the locked register row did not hold.');
        }

        return {
          kind: 'purged',
          uidNormalized: card.uid_normalized,
          assignmentsErased,
          visitsErased,
          eventsErased,
        } satisfies PurgeCardOutcome;
      });
    },

    async assignmentList(filter) {
      const base = db('rfid_assignments')
        .join('students', 'students.id', 'rfid_assignments.student_id')
        .join('rfid_cards', 'rfid_cards.id', 'rfid_assignments.rfid_card_id')
        // Left, and unique per student, so the count below still counts assignments. An assignment
        // only ever exists for a student who was verified when it was made, but the account can be
        // deleted afterwards - and "no account behind this name" is a fact the list has to be able
        // to show rather than a row that vanishes from it.
        .leftJoin('student_accounts', 'student_accounts.student_id', 'students.id');

      if (filter.studentId) void base.where('rfid_assignments.student_id', filter.studentId);
      if (filter.status) void base.where('rfid_assignments.status', filter.status);

      // The ledger is keyed on people, so the office looks a credential up by the person holding it.
      // `concat_ws` rather than `||` because a student with no middle name still has a full name, and
      // ILIKE with the wildcards escaped because a search box is not a way to probe for a row
      // containing a literal percent sign - both the same rules the print desk's search follows.
      if (filter.search) {
        const pattern = `%${filter.search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
        void base.where(function buildSearch(this: Knex.QueryBuilder) {
          void this.where('students.student_number', 'ILIKE', pattern).orWhereRaw(
            "btrim(concat_ws(' ', students.first_name, students.middle_name, students.last_name)) ILIKE ?",
            [pattern],
          );
        });
      }

      const [rows, countRow] = await Promise.all([
        base
          .clone()
          .select(
            'rfid_assignments.*',
            'students.student_number',
            'students.first_name',
            'students.middle_name',
            'students.last_name',
            'rfid_cards.uid_normalized',
            'student_accounts.status as account_status',
          )
          .orderBy('rfid_assignments.assigned_at', 'desc')
          .orderBy('rfid_assignments.id', 'desc')
          .limit(filter.limit)
          .offset(filter.offset) as unknown as Promise<AssignmentDetailDbRow[]>,
        base.clone().count('rfid_assignments.id as count').first<{ count: string | number }>(),
      ]);

      return { items: rows.map(toListRow), total: Number(countRow?.count ?? 0) };
    },
  };
}
