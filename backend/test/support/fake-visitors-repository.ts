import { randomUUID } from 'node:crypto';

import { classifyVisitorWindow, normalizeVisitorIdNumber } from '@rh-sti/shared';

import type {
  CloseOutcome,
  CloseWrite,
  IdReturnOutcome,
  IdReturnWrite,
  IssueOutcome,
  IssueWrite,
  VisitorListFilter,
  VisitorPassRow,
  VisitorsRepository,
} from '../../src/modules/visitors/repository.js';
import type { FakeCampusRepository, FakeVisitorPass } from './fake-campus-repository.js';
import type { FakeRfidRepository } from './fake-rfid-repository.js';
import type { FakeAuthRepository } from './fake-auth-repository.js';

/**
 * The visitor book in memory, written into the gate's own list of passes.
 *
 * The register is one array (`campus.visitors`), not two: a test that books a visitor through `/visitors`
 * has also put that pass in front of the door, which is what makes an acceptance, a `pass_closed` refusal
 * and a `pass_expired` refusal testable through the HTTP surface without a second fixture to keep in step.
 * The rows carry the book's own fields - the plastic's UID, the three admin names and the document at the
 * counter - so the gate, which reads only the visit, sees everything the desk sees.
 *
 * What it cannot model is the part the database owns: the card's `FOR UPDATE`, the partial unique index that
 * catches two desks booking the same plastic in the same instant, the guard trigger that decides which
 * columns an UPDATE may touch at all, and `transaction_timestamp()`. The single thread of a test makes the
 * first two unreachable, and the third is answered with the process clock - the same stand-in the gate fake
 * uses to classify a window. The index's and the guard's behaviour belongs to the PostgreSQL suite.
 */
export class FakeVisitorsRepository implements VisitorsRepository {
  constructor(
    private readonly rfid: FakeRfidRepository,
    private readonly campus: FakeCampusRepository,
    private readonly auth: FakeAuthRepository,
  ) {}

  /** The name the book prints beside a visit, read live from the account as the SQL join does. */
  private nameOf(userId: string): string | null {
    return this.auth.users.find((user) => user.id === userId)?.fullName ?? null;
  }

  /** The card the write is about, addressed the way the register's assign route addresses it. */
  private cardOf(write: IssueWrite) {
    return (
      (write.cardId !== undefined
        ? this.rfid.cards.find((card) => card.id === write.cardId)
        : this.rfid.cards.find((card) => card.uidNormalized === write.uid)) ?? null
    );
  }

  private openPassOn(cardId: string) {
    return this.campus.visitors.find(
      (pass) => pass.rfidCardId === cardId && pass.status === 'active',
    );
  }

  /**
   * A row of the gate's array, seen as the book's.
   *
   * The UID is derived from the plastic rather than stored with the visit - which is the same join the SQL
   * reads, and why a pass opened directly with `campus.issuePass` still gets one. The three actor names and
   * the document at the counter are the book's own columns and so travel on the rows this class wrote; a
   * gate-created pass simply shows none of them.
   *
   * `readAt` is stamped here, because the SQL selects `transaction_timestamp()` per row: a test that sets a
   * window relative to `Date.now()` sees the row answer `current` or `lapsed` at read time, not at booking time.
   */
  private booked(pass: FakeVisitorPass): VisitorPassRow {
    const card = this.rfid.cards.find((row) => row.id === pass.rfidCardId);
    if (!card)
      throw new Error(`A visitor pass names card ${pass.rfidCardId}, which is not registered.`);

    return {
      id: pass.id,
      fullName: pass.fullName,
      host: pass.host,
      purpose: pass.purpose,
      rfidCardId: pass.rfidCardId,
      validFrom: pass.validFrom,
      validUntil: pass.validUntil,
      status: pass.status,
      closedAt: pass.closedAt,
      uidNormalized: card.uidNormalized,
      issuedByName: pass.issuedByName ?? null,
      closedByName: pass.closedByName ?? null,
      // A pass opened straight through `campus.issuePass` has no custody record, which is the fake's own
      // version of a row the book wrote before the drawer existed: not an empty document, no document.
      presentedIdType: pass.presentedIdType ?? null,
      presentedIdNumber: pass.presentedIdNumber ?? null,
      idReturnedAt: pass.idReturnedAt ?? null,
      idReturnedByName: pass.idReturnedByName ?? null,
      readAt: new Date(),
    };
  }

  async findPass(visitorId: string): Promise<VisitorPassRow | null> {
    const pass = this.campus.visitors.find((row) => row.id === visitorId);

    return pass ? this.booked(pass) : null;
  }

  async findActivePassByCard(cardId: string): Promise<VisitorPassRow | null> {
    const pass = this.openPassOn(cardId);

    return pass ? this.booked(pass) : null;
  }

  async issue(write: IssueWrite): Promise<IssueOutcome> {
    const card = this.cardOf(write);
    if (!card) return { kind: 'card_not_found' } satisfies IssueOutcome;

    if (card.stockStatus !== 'visitor_pass') {
      return { kind: 'card_not_pass_stock', status: card.stockStatus } satisfies IssueOutcome;
    }

    const open = this.openPassOn(card.id);
    if (open) return { kind: 'card_has_active_pass', passId: open.id } satisfies IssueOutcome;

    const row: VisitorPassRow = {
      id: randomUUID(),
      fullName: write.fullName,
      host: write.host,
      purpose: write.purpose,
      rfidCardId: card.id,
      uidNormalized: card.uidNormalized,
      presentedIdType: write.presentedIdType,
      presentedIdNumber: write.presentedIdNumber,
      validFrom: write.validFrom,
      validUntil: write.validUntil,
      status: 'active',
      closedAt: null,
      issuedByName: this.nameOf(write.actorUserId),
      closedByName: null,
      // Nothing has been given back yet: the visit is open, and the document is in the drawer because of it.
      idReturnedAt: null,
      idReturnedByName: null,
      readAt: new Date(),
    };

    this.campus.visitors.push(row);

    return { kind: 'issued', pass: row } satisfies IssueOutcome;
  }

  /**
   * The ending, written as the desk writes it: the state and its attribution in one move.
   *
   * `closedAt` is not left to the caller, because `visitors_state_pairing` makes an ending without one
   * illegal - a fake that allowed it would let a test assert a state no row could hold. The entry is
   * replaced rather than mutated, so a pass the gate has already answered for keeps that answer.
   */
  async close(write: CloseWrite): Promise<CloseOutcome> {
    const index = this.campus.visitors.findIndex((pass) => pass.id === write.visitorId);
    if (index === -1) return { kind: 'pass_not_found' } satisfies CloseOutcome;

    const seen = this.booked(this.campus.visitors[index]!);
    if (seen.status !== 'active') {
      return (
        seen.status === write.endedAs
          ? { kind: 'already_closed', pass: seen }
          : { kind: 'pass_ended_otherwise', pass: seen }
      ) satisfies CloseOutcome;
    }

    // One departure, two debts: a Return hands the plastic and the document back over the same counter in
    // the same statement, so both endings carry the same instant. A Revoke stamps nothing - the visitor
    // leaves with the pass taken and the ID still held - and a visit booked with no document has nothing in
    // the drawer to take out of it, which is why the release is conditioned on the row and not on the route.
    const at = new Date();
    const releases = write.endedAs === 'returned' && seen.presentedIdNumber !== null;
    const ended: VisitorPassRow = {
      ...seen,
      status: write.endedAs,
      closedAt: at,
      closedByName: this.nameOf(write.actorUserId),
      idReturnedAt: releases ? at : seen.idReturnedAt,
      idReturnedByName: releases ? this.nameOf(write.actorUserId) : seen.idReturnedByName,
      readAt: at,
    };

    this.campus.visitors[index] = ended;

    return { kind: 'closed', pass: ended } satisfies CloseOutcome;
  }

  /**
   * What the recovery route may say about this row, in the order the desk can act on it.
   *
   * The same ladder the SQL runs, and for the same reason: a release that is already in the book is one
   * answer however it got there, an open visit has a different route, and a visit with no document has no
   * release to write. `null` is the state this fake exists to test - revoked, held, unstamped.
   */
  private releaseRefusal(pass: VisitorPassRow): IdReturnOutcome | null {
    if (pass.idReturnedAt !== null) return { kind: 'already_recorded', pass };
    if (pass.status === 'active') return { kind: 'pass_is_open', pass };
    if (pass.presentedIdNumber === null) return { kind: 'no_id_recorded', pass };

    return null;
  }

  /**
   * The exceptional write: the document a revoked visitor left behind, collected later.
   *
   * Attributed to the token and to the process clock, and nothing else about the row moves - the state, the
   * window and the document it was booked with stay exactly as the visit ended.
   */
  async recordIdReturn(write: IdReturnWrite): Promise<IdReturnOutcome> {
    const index = this.campus.visitors.findIndex((pass) => pass.id === write.visitorId);
    if (index === -1) return { kind: 'pass_not_found' } satisfies IdReturnOutcome;

    const seen = this.booked(this.campus.visitors[index]!);
    const refusal = this.releaseRefusal(seen);
    if (refusal) return refusal;

    const released: VisitorPassRow = {
      ...seen,
      idReturnedAt: new Date(),
      idReturnedByName: this.nameOf(write.actorUserId),
      readAt: new Date(),
    };

    this.campus.visitors[index] = released;

    return { kind: 'recorded', pass: released } satisfies IdReturnOutcome;
  }

  async list(
    filter: VisitorListFilter,
  ): Promise<{ items: readonly VisitorPassRow[]; total: number }> {
    const term = filter.search?.toLowerCase();

    const matching = this.campus.visitors
      .map((pass) => this.booked(pass))
      .filter((pass) => filter.status === undefined || pass.status === filter.status)
      // The window on the row's own read instant, with the shared classifier - which is the same pairing the
      // SQL has, where the clause and the `read_at` both come out of one `transaction_timestamp()`. So a pass
      // this filter finds is a pass the service then reports under the same word.
      .filter(
        (pass) =>
          filter.window === undefined ||
          classifyVisitorWindow(pass.readAt.getTime(), {
            fromMs: pass.validFrom.getTime(),
            untilMs: pass.validUntil.getTime(),
          }) === filter.window,
      )
      // Three names, because the desk finds a visit by whoever it is about: the visitor, the person they
      // came to see, and the admin who wrote it.
      .filter(
        (pass) =>
          term === undefined ||
          pass.fullName.toLowerCase().includes(term) ||
          pass.host.toLowerCase().includes(term) ||
          (pass.issuedByName ?? '').toLowerCase().includes(term),
      )
      // The whole number, folded the way the desk typed it, and equal rather than beginning with. The list
      // renders this value masked, so a fragment query would be a way of reading the mask - and a visit with
      // no document cannot match one, however the desk types it.
      .filter((pass) => {
        if (filter.idNumber === undefined) return true;
        const wanted = normalizeVisitorIdNumber(filter.idNumber);

        return wanted !== '' && normalizeVisitorIdNumber(pass.presentedIdNumber ?? '') === wanted;
      })
      // The register's comparator, tiebreak included: `valid_from DESC, id DESC` is the order the office
      // reads, and it has to survive a page boundary.
      .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime() || (a.id < b.id ? 1 : -1));

    return {
      items: matching.slice(filter.offset, filter.offset + filter.limit),
      total: matching.length,
    };
  }
}
