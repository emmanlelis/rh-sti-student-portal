import type { Knex } from 'knex';
import {
  normalizeVisitorIdNumber,
  type RfidCardStockStatus,
  type VisitorIdType,
  type VisitorPassStatus,
  type VisitorWindowState,
} from '@rh-sti/shared';

import { isUniqueViolation } from '../users/repository.js';

/**
 * The visitor book's data layer: one card locked, one row written, one register read.
 *
 * Four rules are worth naming, because each is a decision about who may say what about a pass.
 *
 * 1. **The book never writes the register.** No statement here touches `rfid_cards`. A pass is plastic the
 *    office already marked `visitor_pass` when it registered it, and the book only says who is holding it
 *    and for how long. That is what keeps the two surfaces from arguing: a returned pass does not "put the
 *    card back on the shelf", it stops claiming the card, and the shelf row was never said to be anything
 *    else. The `FOR UPDATE` an issue takes on the card makes a booking queue behind a retirement instead of
 *    racing one.
 * 2. **One open pass per card, and the database is what holds the line.** `visitors_one_active_per_card` is a
 *    partial unique index, so a second open booking for the same plastic cannot be written by any
 *    transaction - including two desks whose pre-checks both passed. The pre-check exists to name the pass
 *    the desk is standing on; the index exists for the race, and is why the gate's newest-pass read needs no
 *    tie-break.
 * 3. **An ending is one statement.** `reject_visitor_pass_write` accepts a close only when the state and its
 *    attribution - when, who, in what capacity - arrive together, and refuses to reopen a pass that has
 *    ended. So `close` writes all four columns in a single UPDATE, never two, and a pass the office returned
 *    is not one it can afterwards revoke.
 * 4. **The document goes back in the statement that ends the visit, or in its own.** A Return is the visitor
 *    walking out with both their pass and their passport, so `close` stamps the release triple in the same
 *    UPDATE - and only when the row actually carries a number, because a visit booked before the book kept
 *    custody has nothing to hand back. A Revoke writes no release clause at all, which is the guard's rule
 *    rather than this file's preference, and the later collection of that document is `recordIdReturn`: the
 *    one exceptional UPDATE the guard lets through on an ended row, with its own name and its own moment.
 *
 * The moments are the server's. `valid_from` and `valid_until` are what the desk typed; `closed_at`,
 * `id_returned_at` and the `read_at` every row carries come from `transaction_timestamp()` - the same clock
 * the gate classifies a window against. A book stamped from the app's clock would show the desk a pass as
 * open while the gate refused the tap.
 */

/** One visit, as the book keeps it, plus the two facts the desk reads beside it. */
export type VisitorPassRow = {
  readonly id: string;
  readonly fullName: string;
  readonly host: string;
  readonly purpose: string;
  readonly rfidCardId: string;
  /** Carried in from `rfid_cards`, because every screen that names a pass names its plastic too. */
  readonly uidNormalized: string;
  /** The document in the drawer, or `null` on a visit booked before the book kept custody. */
  readonly presentedIdType: VisitorIdType | null;
  readonly presentedIdNumber: string | null;
  readonly validFrom: Date;
  readonly validUntil: Date;
  readonly status: VisitorPassStatus;
  readonly closedAt: Date | null;
  readonly issuedByName: string | null;
  readonly closedByName: string | null;
  /** The moment the document went back, and the admin who gave it - both `null` while the school holds it. */
  readonly idReturnedAt: Date | null;
  readonly idReturnedByName: string | null;
  /** The instant this row was read, from the server's clock, so its window is judged against something. */
  readonly readAt: Date;
};

export type IssueWrite = {
  /** Exactly one of these names the plastic, as the register's assign route is named. */
  readonly uid?: string;
  readonly cardId?: string;
  readonly fullName: string;
  readonly host: string;
  readonly purpose: string;
  /** Both halves of the custody pair, which the request schema makes required of a new visit. */
  readonly presentedIdType: VisitorIdType;
  readonly presentedIdNumber: string;
  readonly validFrom: Date;
  readonly validUntil: Date;
  readonly actorUserId: string;
  readonly actorRole: string;
};

export type IssueOutcome =
  | { readonly kind: 'issued'; readonly pass: VisitorPassRow }
  | { readonly kind: 'card_not_found' }
  | { readonly kind: 'card_not_pass_stock'; readonly status: RfidCardStockStatus }
  /** `passId` is the open booking in the way, so the desk can be told which visit to close. */
  | { readonly kind: 'card_has_active_pass'; readonly passId: string };

export type CloseWrite = {
  readonly visitorId: string;
  /** Which of the two endings the route being called means; `active` is not an ending. */
  readonly endedAs: Exclude<VisitorPassStatus, 'active'>;
  readonly actorUserId: string;
  readonly actorRole: string;
};

export type CloseOutcome =
  | { readonly kind: 'closed'; readonly pass: VisitorPassRow }
  /** The same ending asked for twice: the first call's name and time, and nothing added. */
  | { readonly kind: 'already_closed'; readonly pass: VisitorPassRow }
  /** The pass has ended, but as the other word - which the book will not rewrite. */
  | { readonly kind: 'pass_ended_otherwise'; readonly pass: VisitorPassRow }
  | { readonly kind: 'pass_not_found' };

/** The exceptional write: a document the book still holds against a visit that was revoked. */
export type IdReturnWrite = {
  readonly visitorId: string;
  readonly actorUserId: string;
  readonly actorRole: string;
};

/**
 * What the recovery route may be told about the visit it was pointed at.
 *
 * `already_recorded` covers both ways a release gets into the book - this route, or the Return statement
 * that ended the visit - because the desk's question is "is the document back?", not "which button wrote
 * it". The two refusals are the two states where the answer is not yet written and cannot be: the visit is
 * still open, so handing the ID back is a departure rather than a correction, and the visit was booked
 * with no document recorded, so there is nothing this row could honestly say went back.
 */
export type IdReturnOutcome =
  | { readonly kind: 'recorded'; readonly pass: VisitorPassRow }
  | { readonly kind: 'already_recorded'; readonly pass: VisitorPassRow }
  | { readonly kind: 'pass_is_open'; readonly pass: VisitorPassRow }
  | { readonly kind: 'no_id_recorded'; readonly pass: VisitorPassRow }
  | { readonly kind: 'pass_not_found' };

export type VisitorListFilter = {
  readonly status?: VisitorPassStatus;
  /**
   * Which side of the booked window the server's moment falls on.
   *
   * Independent of `status`, because the two are answers to different questions: `status` is what the desk
   * did to the visit, `window` is what the clock did to it. A `returned` visit whose booking ran out
   * yesterday is an expired window and a returned state at once, and filtering on either has to leave the
   * other alone.
   */
  readonly window?: VisitorWindowState;
  readonly search?: string;
  /** A document number, folded the way the desk typed it; matched whole, never as a fragment. */
  readonly idNumber?: string;
  readonly limit: number;
  readonly offset: number;
};

export interface VisitorsRepository {
  findPass(visitorId: string): Promise<VisitorPassRow | null>;
  findActivePassByCard(cardId: string): Promise<VisitorPassRow | null>;
  issue(write: IssueWrite): Promise<IssueOutcome>;
  close(write: CloseWrite): Promise<CloseOutcome>;
  recordIdReturn(write: IdReturnWrite): Promise<IdReturnOutcome>;
  list(filter: VisitorListFilter): Promise<{ items: readonly VisitorPassRow[]; total: number }>;
}

type PassDbRow = {
  id: string;
  full_name: string;
  host: string;
  purpose: string;
  rfid_card_id: string;
  presented_id_type: string | null;
  presented_id_number: string | null;
  valid_from: Date;
  valid_until: Date;
  status: string;
  closed_at: Date | null;
  uid_normalized: string;
  issued_by_name: string | null;
  closed_by_name: string | null;
  id_returned_at: Date | null;
  id_returned_by_name: string | null;
  read_at: Date;
};

/** The card row a write needs before it can decide anything: what it is called, and what it is. */
type CardRefDbRow = { id: string; uid_normalized: string; stock_status: string };

/**
 * What a write's `RETURNING` gives back: the row, plus the two names a scalar subselect reaches for.
 *
 * The UID is absent rather than joined, because it is the value the write decided on - it comes from the
 * locked card row, which is the row the decision was made about. The two actor names have no such source,
 * and `visitors.*` alone does not carry them: a response built from the bare row answers the desk with a
 * blank where the list of the same row says who wrote it.
 */
type WrittenPassDbRow = Omit<PassDbRow, 'uid_normalized'>;

/**
 * The reading shape, and the two expressions that are `db.raw` rather than strings.
 *
 * knex takes a select-list string containing ` as ` apart and re-quotes both halves as identifiers, so an
 * aliased column expression has to be handed over as SQL - the same split, and for the same reason, as
 * `eventColumns` in the campus repository. The unaliased join column needs no raw.
 */
function passColumns(db: Knex): (string | Knex.Raw)[] {
  return [
    'visitors.id',
    'visitors.full_name',
    'visitors.host',
    'visitors.purpose',
    'visitors.rfid_card_id',
    'visitors.presented_id_type',
    'visitors.presented_id_number',
    'visitors.valid_from',
    'visitors.valid_until',
    'visitors.status',
    'visitors.closed_at',
    'visitors.id_returned_at',
    'rfid_cards.uid_normalized',
    db.raw('issuer.full_name AS issued_by_name'),
    db.raw('closer.full_name AS closed_by_name'),
    db.raw('returner.full_name AS id_returned_by_name'),
    db.raw('transaction_timestamp() AS read_at'),
  ];
}

/** The server's own instant, which is what the book measures a window against and what each row prints. */
const serverNow = 'transaction_timestamp()';

/**
 * The three window filters, written as predicates rather than as values.
 *
 * These are the half-open rule of `classifyVisitorWindow` in SQL: `valid_from` opens the window and
 * `valid_until` is the first instant that no longer opens it. Each clause reads `transaction_timestamp()`
 * - the very instant `passColumns` puts on the row as `read_at` - so the window a row is found under is
 * always the window the row itself reports, whatever word the desk then reads beside it. A timestamp handed
 * in by the API would break that: the caller's clock would decide which visits are called expired while the
 * server's clock decides what each row says about itself, and one visit could answer to two filters.
 *
 * The strings are static and take no bindings, so nothing a caller types reaches them.
 */
const windowClauses: Record<VisitorWindowState, string> = {
  current: `(visitors.valid_from <= ${serverNow} AND ${serverNow} < visitors.valid_until)`,
  lapsed: `visitors.valid_until <= ${serverNow}`,
  future: `visitors.valid_from > ${serverNow}`,
};

/**
 * The book joined to what makes a row readable: its plastic, and the three admins it is attributed to.
 *
 * Every actor join is `LEFT` because each attribution column is `ON DELETE SET NULL`: deleting an account is
 * allowed, and a book that loses its visits when the person who wrote one leaves would not be evidence of
 * anything. The name is the one the account carries now rather than a snapshot, which is the same choice the
 * register makes about its own actor columns - and the same choice the release column makes, which is why a
 * hand-back outlives the admin who recorded it as a time with no name beside it.
 */
function bookedQuery(db: Knex): Knex.QueryBuilder {
  return db('visitors')
    .join('rfid_cards', 'rfid_cards.id', 'visitors.rfid_card_id')
    .leftJoin({ issuer: 'users' }, 'issuer.id', 'visitors.issued_by')
    .leftJoin({ closer: 'users' }, 'closer.id', 'visitors.closed_by')
    .leftJoin({ returner: 'users' }, 'returner.id', 'visitors.id_returned_by');
}

function readPass(db: Knex, where: (query: Knex.QueryBuilder) => Knex.QueryBuilder) {
  return where(bookedQuery(db)).select<PassDbRow[]>(...passColumns(db));
}

/**
 * The three names a write's `RETURNING` has to reach for itself.
 *
 * `visitors.*` is the table's own columns, so the issuer, the closer and the admin who gave the document back
 * are absent from it, and a view built from that row answers the office with a blank name for a visit the
 * list of the same row attributes. These are the same joins `bookedQuery` makes, written as scalar subselects
 * - which `RETURNING` accepts, unlike a join - so the write and the read describe the row identically. The
 * release subselect reads the row *after* the statement, which is what lets a Return answer with the name it
 * just wrote rather than with the null the row held a moment earlier.
 */
const actorNames = `(SELECT issuer.full_name FROM users AS issuer WHERE issuer.id = visitors.issued_by) AS issued_by_name,
  (SELECT closer.full_name FROM users AS closer WHERE closer.id = visitors.closed_by) AS closed_by_name,
  (SELECT returner.full_name FROM users AS returner WHERE returner.id = visitors.id_returned_by) AS id_returned_by_name`;

function toPass(row: PassDbRow): VisitorPassRow {
  return {
    id: row.id,
    fullName: row.full_name,
    host: row.host,
    purpose: row.purpose,
    rfidCardId: row.rfid_card_id,
    uidNormalized: row.uid_normalized,
    presentedIdType: row.presented_id_type as VisitorIdType | null,
    presentedIdNumber: row.presented_id_number,
    validFrom: new Date(row.valid_from),
    validUntil: new Date(row.valid_until),
    status: row.status as VisitorPassStatus,
    closedAt: row.closed_at === null ? null : new Date(row.closed_at),
    issuedByName: row.issued_by_name,
    closedByName: row.closed_by_name,
    idReturnedAt: row.id_returned_at === null ? null : new Date(row.id_returned_at),
    idReturnedByName: row.id_returned_by_name,
    readAt: new Date(row.read_at),
  };
}

/**
 * The write shape: the row the desk booked, and the plastic it was booked on.
 *
 * `RETURNING` of an INSERT or UPDATE sees only its own table - there is no join to reach `rfid_cards` from
 * it - so the UID travels in from the locked card row instead. It is the same value the join above reads,
 * and it is the value the write decided on, which is the one this row has to describe.
 */
function writtenPass(row: WrittenPassDbRow, uidNormalized: string): VisitorPassRow {
  return toPass({ ...row, uid_normalized: uidNormalized });
}

export function createVisitorsRepository(db: Knex): VisitorsRepository {
  /**
   * The card, unlocked, for its address.
   *
   * The register's ruled ladder is that lock addresses come from pre-reads and the decision is made under
   * `FOR UPDATE` inside the transaction; a booking is no different. Whatever this read says about the status
   * is discarded by the caller, which re-reads it under the lock.
   */
  async function findCard(write: IssueWrite): Promise<CardRefDbRow | undefined> {
    const query =
      write.cardId !== undefined
        ? db('rfid_cards').where({ id: write.cardId })
        : db('rfid_cards').where({ uid_normalized: write.uid });

    return query.select('id', 'uid_normalized', 'stock_status').first<CardRefDbRow>();
  }

  async function lockCard(
    trx: Knex.Transaction,
    cardId: string,
  ): Promise<CardRefDbRow | undefined> {
    return trx('rfid_cards')
      .select('id', 'uid_normalized', 'stock_status')
      .where({ id: cardId })
      .forUpdate()
      .first<CardRefDbRow>();
  }

  async function findPass(visitorId: string): Promise<VisitorPassRow | null> {
    const rows = await readPass(db, (query) => query.where('visitors.id', visitorId));
    const row = rows[0];

    return row ? toPass(row) : null;
  }

  async function findActivePassByCard(cardId: string): Promise<VisitorPassRow | null> {
    const rows = await readPass(db, (query) =>
      query.where('visitors.rfid_card_id', cardId).where('visitors.status', 'active'),
    );
    const row = rows[0];

    return row ? toPass(row) : null;
  }

  async function issue(write: IssueWrite): Promise<IssueOutcome> {
    const candidate = await findCard(write);
    if (!candidate) return { kind: 'card_not_found' } satisfies IssueOutcome;

    try {
      return await db.transaction(async (trx) => {
        const card = await lockCard(trx, candidate.id);
        if (!card) return { kind: 'card_not_found' } satisfies IssueOutcome;

        const stockStatus = card.stock_status as RfidCardStockStatus;
        if (stockStatus !== 'visitor_pass') {
          return { kind: 'card_not_pass_stock', status: stockStatus } satisfies IssueOutcome;
        }

        // Under the card's lock this read is the whole answer about committed rows: any writer that could open
        // a pass on this plastic takes the same lock first. What it cannot see is the transaction that has
        // decided to book this card and not yet committed - which is what the index is for, and the catch
        // below is what translates.
        const [open] = await trx('visitors')
          .select('id')
          .where({ rfid_card_id: card.id, status: 'active' })
          .then((rows) => rows as { id: string }[]);
        if (open) return { kind: 'card_has_active_pass', passId: open.id } satisfies IssueOutcome;

        // `status` and `closed_*` are absent on purpose: the column default opens the pass, and a pass that has
        // not ended has nothing to attribute. `issued_by_role` is the capacity the token was issued in, which
        // `visitors_issued_by_role_admin` accepts only as 'admin' - the same snapshot the register writes.
        // The custody pair is written here or never, which is the office's own rule about the counter; the
        // hand-back columns stay out of the statement, because a visitor who has not left holds nothing back.
        const inserted = await trx.raw<{ rows: WrittenPassDbRow[] }>(
          `INSERT INTO visitors
             (full_name, host, purpose, rfid_card_id, presented_id_type, presented_id_number,
              valid_from, valid_until, issued_by, issued_by_role)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           RETURNING visitors.*, ${actorNames}, transaction_timestamp() AS read_at`,
          [
            write.fullName,
            write.host,
            write.purpose,
            card.id,
            write.presentedIdType,
            write.presentedIdNumber,
            write.validFrom,
            write.validUntil,
            write.actorUserId,
            write.actorRole,
          ],
        );

        const row = inserted.rows[0];
        if (!row) throw new Error('Visitor pass insert returned no row.');

        return {
          kind: 'issued',
          pass: writtenPass(row, card.uid_normalized),
        } satisfies IssueOutcome;
      });
    } catch (error) {
      // Read outside the transaction, which the failed statement has already aborted: the index refused a
      // second open pass on this card, which is the same fact the pre-check reports, so it gets the same
      // answer rather than a 500.
      if (!isUniqueViolation(error, 'visitors_one_active_per_card')) throw error;

      const rival = await findActivePassByCard(candidate.id);
      // No row to name means the transaction that tripped the index has still not committed, so its pass is
      // not this book's to describe - and the desk's re-read will find it. Not a silent refusal.
      if (!rival) throw error;

      return { kind: 'card_has_active_pass', passId: rival.id } satisfies IssueOutcome;
    }
  }

  async function close(write: CloseWrite): Promise<CloseOutcome> {
    // The unlocked read serves two purposes: it says whether there is a row at all, and it supplies the card
    // address for the lock. A pass that has already ended is answered from it without taking any lock, which
    // is what makes a replay cheap and, more to the point, legal - the guard trigger refuses a second ending
    // in the statement that makes it, so the restatement must be read rather than written.
    const rows = await readPass(db, (query) => query.where('visitors.id', write.visitorId));
    const seen = rows[0];
    if (!seen) return { kind: 'pass_not_found' } satisfies CloseOutcome;

    const status = seen.status as VisitorPassStatus;
    if (status !== 'active') {
      return status === write.endedAs
        ? { kind: 'already_closed', pass: toPass(seen) }
        : { kind: 'pass_ended_otherwise', pass: toPass(seen) };
    }

    return db.transaction(async (trx) => {
      const card = await lockCard(trx, seen.rfid_card_id);
      if (!card) throw new Error('A visitor pass names a card row that is not in the register.');

      // A Return is the visitor standing at the counter leaving, and the plastic and the document go back over
      // the same desk in the same moment - so the same statement writes both endings. The CASE is what keeps
      // a legacy row honest: a visit booked before the book kept custody has no document to hand back, and
      // stamping one would write a release the drawer cannot confirm. A Revoke carries no release clause at
      // all, because a refusal does not give anything back - `reject_visitor_pass_write` says so in the
      // statement that would try.
      const releases = write.endedAs === 'returned';
      // The casts are not decoration: a parameter inside a `CASE` has no assignment target to borrow a type
      // from, and PostgreSQL answers the uncast one with 42804 before the statement ever runs.
      const handBack = releases
        ? `,
                id_returned_at = CASE WHEN presented_id_number IS NOT NULL THEN transaction_timestamp() END,
                id_returned_by = CASE WHEN presented_id_number IS NOT NULL THEN ?::uuid END,
                id_returned_by_role = CASE WHEN presented_id_number IS NOT NULL THEN ?::text END`
        : '';

      // The four columns the guard admits, in one statement: the state, and the when/who/capacity that make it
      // an ending rather than a suggestion. Guarded on the state read from the locked row, because a pass that
      // moved under this transaction is a contradiction the book should not quietly re-answer.
      const ended = await trx.raw<{ rows: WrittenPassDbRow[] }>(
        `UPDATE visitors
            SET status = ?,
                closed_at = transaction_timestamp(),
                closed_by = ?,
                closed_by_role = ?${handBack}
          WHERE id = ?
            AND status = 'active'
          RETURNING visitors.*, ${actorNames}, transaction_timestamp() AS read_at`,
        [
          write.endedAs,
          write.actorUserId,
          write.actorRole,
          ...(releases ? [write.actorUserId, write.actorRole] : []),
          write.visitorId,
        ],
      );

      const row = ended.rows[0];
      if (row)
        return {
          kind: 'closed',
          pass: writtenPass(row, card.uid_normalized),
        } satisfies CloseOutcome;

      // Zero rows means the pass ended after the unlocked read above and while this transaction waited for
      // the card - the two-clicks-too-fast case, which the pre-read could not see and the guard refuses to
      // write twice. Re-reading inside this transaction settles it: the writer that moved the row has
      // committed by now (this statement blocked on it), so the book answers a concurrent ending exactly
      // as it answers a replayed one, rather than with a 500 about its own read.
      const [settled] = await readPass(trx, (query) => query.where('visitors.id', write.visitorId));
      if (!settled) throw new Error('Visitor pass closing lost the row it had read as open.');

      return (
        settled.status === write.endedAs
          ? { kind: 'already_closed', pass: toPass(settled) }
          : { kind: 'pass_ended_otherwise', pass: toPass(settled) }
      ) satisfies CloseOutcome;
    });
  }

  /**
   * Whether this row still has a release to be written, and if not, why.
   *
   * Three questions in the order the desk can answer them. The release first, because a document that is
   * already back is the same fact however it got into the book - the Return statement or this route - and a
   * replay must not become a second date. Then the open pass, because the office has a `/return` route for
   * that visit and an early stamp would empty the drawer on paper while the passport is on the counter. Then
   * the visit with no document recorded, which is every row the book wrote before it kept custody: there is
   * nothing to state about it, and inventing a release for an unknown document is how a drawer gets a lie in
   * it. `null` means the row is revoked, held, and stamped by nobody yet - which this route exists to write.
   */
  function releaseRefusal(pass: VisitorPassRow): IdReturnOutcome | null {
    if (pass.idReturnedAt !== null) return { kind: 'already_recorded', pass };
    if (pass.status === 'active') return { kind: 'pass_is_open', pass };
    if (pass.presentedIdNumber === null) return { kind: 'no_id_recorded', pass };

    return null;
  }

  /**
   * The one write the book allows against a visit that has ended: the document, given back.
   *
   * Shaped exactly like `close`, because it is the same kind of act - read unlocked, decide under the card's
   * lock, write once with its attribution, and re-read rather than guess when the row moved underneath. The
   * lock is the card's, taken the same way and in the same order, so a recovery cannot interleave with a
   * booking or an ending on the same plastic.
   *
   * The guarded columns arrive together, from `transaction_timestamp()` and the token, and the `WHERE` carries
   * the whole precondition (`revoked`, held, not yet released) so that a concurrent recovery loses the race
   * inside this transaction and is answered from the row the other writer committed - not by writing a second
   * release date for one passport.
   */
  async function recordIdReturn(write: IdReturnWrite): Promise<IdReturnOutcome> {
    const rows = await readPass(db, (query) => query.where('visitors.id', write.visitorId));
    const seen = rows[0];
    if (!seen) return { kind: 'pass_not_found' } satisfies IdReturnOutcome;

    const refusal = releaseRefusal(toPass(seen));
    if (refusal) return refusal;

    return db.transaction(async (trx) => {
      const card = await lockCard(trx, seen.rfid_card_id);
      if (!card) throw new Error('A visitor pass names a card row that is not in the register.');

      const released = await trx.raw<{ rows: WrittenPassDbRow[] }>(
        `UPDATE visitors
            SET id_returned_at = transaction_timestamp(),
                id_returned_by = ?,
                id_returned_by_role = ?
          WHERE id = ?
            AND status = 'revoked'
            AND presented_id_number IS NOT NULL
            AND id_returned_at IS NULL
          RETURNING visitors.*, ${actorNames}, transaction_timestamp() AS read_at`,
        [write.actorUserId, write.actorRole, write.visitorId],
      );

      const row = released.rows[0];
      if (row)
        return {
          kind: 'recorded',
          pass: writtenPass(row, card.uid_normalized),
        } satisfies IdReturnOutcome;

      const [settled] = await readPass(trx, (query) => query.where('visitors.id', write.visitorId));
      if (!settled) throw new Error('Visitor ID recovery lost the row it had read as held.');

      const answer = releaseRefusal(toPass(settled));
      // The row is ended, holds a document and carries no release, yet the guarded write found nothing to
      // change: that is a book whose rows no write of ours can produce, and the office should hear about it
      // rather than read a success the drawer does not match.
      if (!answer)
        throw new Error('Visitor ID recovery was refused by a state the guard should allow.');

      return answer;
    });
  }

  async function list(
    filter: VisitorListFilter,
  ): Promise<{ items: readonly VisitorPassRow[]; total: number }> {
    // One read transaction, so one list request answers to one instant. `transaction_timestamp()` is fixed
    // when a transaction opens, which makes the page's `read_at`, the window clauses and the total the same
    // moment instead of three: run as separate statements, a visit whose boundary passed between them could
    // be counted under the filter and classified out of it, and the desk would read "3 visits" above two
    // rows. Read-only, and narrower than any lock - the requests below are unchanged.
    return db.transaction(async (trx) => {
      const base = bookedQuery(trx);

      if (filter.status) void base.where('visitors.status', filter.status);

      // The window on its own, apart from the desk's state: an expired booking is an expired booking
      // whether the visitor walked out, was cut off, or never came back for the plastic.
      if (filter.window) void base.whereRaw(windowClauses[filter.window]);

      // The book is keyed on people, so the desk finds a visit by any of the three names written on it: the
      // visitor, the person visited, and the admin who booked it. ILIKE with the wildcards escaped, which is the
      // register's own rule for a search box.
      if (filter.search) {
        const pattern = `%${filter.search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
        void base.where(function buildSearch(this: Knex.QueryBuilder) {
          void this.where('visitors.full_name', 'ILIKE', pattern)
            .orWhere('visitors.host', 'ILIKE', pattern)
            .orWhere('issuer.full_name', 'ILIKE', pattern);
        });
      }

      // The document, by its whole number. The fold is done in the statement, so the passport the desk typed
      // with spaces and the one pasted from a spreadsheet answer to the same query - and exact rather than
      // partial, because the list renders this value masked and a fragment match would turn the mask into a
      // way of reading it. Rows with no number recorded cannot match: nothing was held for them.
      if (filter.idNumber) {
        void base.whereRaw(
          "upper(regexp_replace(visitors.presented_id_number, '[^A-Za-z0-9]', '', 'g')) = ?",
          [normalizeVisitorIdNumber(filter.idNumber)],
        );
      }

      const [rows, countRow] = await Promise.all([
        base
          .clone()
          .select<PassDbRow[]>(...passColumns(trx))
          .orderBy('visitors.valid_from', 'desc')
          .orderBy('visitors.id', 'desc')
          .limit(filter.limit)
          .offset(filter.offset),
        base.clone().count('visitors.id as count').first<{ count: string | number }>(),
      ]);

      return {
        items: rows.map(toPass),
        total: Number(countRow?.count ?? 0),
      };
    });
  }

  return { findPass, findActivePassByCard, issue, close, recordIdReturn, list };
}
