import { randomUUID } from 'node:crypto';

import {
  isRfidCardActionable,
  isRfidCardUnissued,
  type RfidAssignmentStatus,
  type RfidCardStockStatus,
} from '@rh-sti/shared';

import type {
  AssignOutcome,
  AssignWrite,
  CardActionWrite,
  DisableCardOutcome,
  EndAssignmentOutcome,
  MarkFoundCardOutcome,
  MarkLostCardOutcome,
  PurgeCardOutcome,
  RegisterCardOutcome,
  RegisterCardWrite,
  ReinstateCardOutcome,
  ReplaceOutcome,
  RetireCardOutcome,
  RfidAssignmentListRow,
  RfidAssignmentRow,
  RfidCardRow,
  RfidRepository,
  RfidRetiredCardRow,
  VoidCardOutcome,
} from '../../src/modules/rfid/repository.js';
import type { FakeAuthRepository } from './fake-auth-repository.js';

type FakeStudentRow = FakeAuthRepository['students'][number];

/**
 * The two tables an erasure reaches that the register does not own: the visitor book and the gate log.
 *
 * The campus fake holds both arrays - one book the desk writes and the door reads - and the SQL
 * repository deletes from `visitors` and `campus_events` directly, so the fake needs the same reach
 * rather than a copy of the rows nobody keeps in step. Structural, not imported: the campus fake is
 * built *after* the register, and it already points at this one.
 */
export type FakeCardDependants = {
  /** Whether the book has ever been written against this plastic. */
  bookedOn(cardId: string): boolean;
  /** Remove the book's and the gate's rows naming this card, and say how many went. */
  eraseCard(cardId: string): { visitsErased: number; eventsErased: number };
};

/** The name the ledger prints, and the name its search matches against. */
function studentLabel(student: FakeStudentRow): string {
  return [student.firstName, student.middleName, student.lastName]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(' ');
}

/**
 * The RFID register in memory, with the same outcomes the SQL repository answers.
 *
 * The lifecycle rules are restated here rather than mocked away, because the unit tests are about
 * the service's translation of those outcomes: fresh stock is the only assignable status, a UID is
 * registered once, endings replay as restatements, and the one-live rules refuse a second live row
 * per student or per card. What the fake cannot model is the lock ladder and the partial unique
 * indexes under concurrency - those are the dedicated PostgreSQL suite's assertions, not this one's.
 *
 * Eligibility is read from the same fake auth repository the rest of the harness uses, so a test
 * that verifies an account through the real route earns the state this fake then sees.
 */
export class FakeRfidRepository implements RfidRepository {
  readonly cards: RfidCardRow[] = [];
  readonly assignments: RfidAssignmentRow[] = [];

  /**
   * The book and the gate log, wired by the harness once the campus fake exists. Absent means this
   * register has no door beside it: nothing was ever booked on its plastic and nothing tapped with it.
   */
  dependants?: FakeCardDependants;

  constructor(private readonly auth: FakeAuthRepository) {}

  async findCardByUid(uid: string): Promise<RfidCardRow | null> {
    return this.cards.find((card) => card.uidNormalized === uid) ?? null;
  }

  async findAssignmentById(assignmentId: string): Promise<RfidAssignmentRow | null> {
    return this.assignments.find((row) => row.id === assignmentId) ?? null;
  }

  async findLiveAssignmentByStudent(studentId: string): Promise<RfidAssignmentRow | null> {
    return (
      this.assignments.find((row) => row.studentId === studentId && row.status === 'assigned') ??
      null
    );
  }

  async studentEligibility(studentId: string) {
    const student = this.auth.students.find((row) => row.id === studentId);
    if (!student) return null;
    return {
      studentId,
      deletedAt: this.auth.deletedAtFor(studentId),
      accountStatus: this.auth.accountStatusFor(studentId),
    };
  }

  async registerCard(write: RegisterCardWrite): Promise<RegisterCardOutcome> {
    const existing = await this.findCardByUid(write.uid);
    if (existing) {
      return isRfidCardUnissued(existing.stockStatus)
        ? { kind: 'already_registered', card: existing }
        : { kind: 'uid_not_reusable', card: existing };
    }

    const now = new Date();
    const card: RfidCardRow = {
      id: randomUUID(),
      uidNormalized: write.uid,
      stockStatus: write.stockStatus,
      registeredAt: now,
      registeredBy: write.actorUserId,
      registeredByRole: write.actorRole,
      retiredAt: null,
      retiredBy: null,
      retiredByRole: null,
      createdAt: now,
      updatedAt: now,
    };
    this.cards.push(card);
    return { kind: 'registered', card };
  }

  async retireCard(write: CardActionWrite): Promise<RetireCardOutcome> {
    const card = this.cardById(write.cardId);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus === 'retired') return { kind: 'already_retired', card };
    if (!isRfidCardActionable(card.stockStatus)) {
      return { kind: 'card_not_retirable', status: card.stockStatus };
    }

    const now = new Date();
    this.closeLiveAssignment(card.id, write);
    const after = this.patchCard(card.id, {
      stockStatus: 'retired',
      retiredAt: now,
      retiredBy: write.actorUserId,
      retiredByRole: write.actorRole,
      updatedAt: now,
    });
    return { kind: 'retired', card: after };
  }

  async voidCard(write: CardActionWrite): Promise<VoidCardOutcome> {
    const card = this.cardById(write.cardId);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus === 'voided') return { kind: 'already_voided', card };
    if (!isRfidCardActionable(card.stockStatus)) {
      return { kind: 'card_not_voidable', status: card.stockStatus };
    }

    // A void carries no attribution on the card, the same ruling the SQL writer keeps; the ledger
    // row it ends is still a retirement, and so still carries one.
    this.closeLiveAssignment(card.id, write);
    const after = this.patchCard(card.id, { stockStatus: 'voided', updatedAt: new Date() });
    return { kind: 'voided', card: after };
  }

  async markLostCard(write: CardActionWrite): Promise<MarkLostCardOutcome> {
    const card = this.cardById(write.cardId);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus === 'lost') return { kind: 'already_lost', card };
    if (!isRfidCardActionable(card.stockStatus)) {
      return { kind: 'card_not_losable', status: card.stockStatus };
    }

    // The card's own loss is unattributed (W-3); the credential the button closes is retired.
    this.closeLiveAssignment(card.id, write);
    const after = this.patchCard(card.id, { stockStatus: 'lost', updatedAt: new Date() });
    return { kind: 'lost', card: after };
  }

  async disableCard(write: CardActionWrite): Promise<DisableCardOutcome> {
    const card = this.cardById(write.cardId);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus === 'disabled') return { kind: 'already_disabled', card };
    if (!isRfidCardActionable(card.stockStatus)) {
      return { kind: 'card_not_disableable', status: card.stockStatus };
    }

    // The ledger row is left where it is: the credential is off, the assignment is not over.
    const after = this.patchCard(card.id, { stockStatus: 'disabled', updatedAt: new Date() });
    return { kind: 'disabled', card: after };
  }

  async reinstateCard(write: CardActionWrite): Promise<ReinstateCardOutcome> {
    const card = this.cardById(write.cardId);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus === 'in_stock') return { kind: 'already_reinstated', card };
    if (card.stockStatus !== 'disabled' && card.stockStatus !== 'voided') {
      return { kind: 'card_not_reinstateable', status: card.stockStatus };
    }

    // Onto the shelf means nobody is holding it, so a live row naming this card ends as a retirement.
    this.closeLiveAssignment(card.id, write);
    const after = this.patchCard(card.id, { stockStatus: 'in_stock', updatedAt: new Date() });
    return { kind: 'reinstated', card: after };
  }

  async markFoundCard(write: CardActionWrite): Promise<MarkFoundCardOutcome> {
    const card = this.cardById(write.cardId);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus === 'in_stock') return { kind: 'already_found', card };
    if (card.stockStatus !== 'lost') return { kind: 'card_not_findable', status: card.stockStatus };

    // Back onto the shelf, with the assignment that ended as `lost` still ended.
    const after = this.patchCard(card.id, { stockStatus: 'in_stock', updatedAt: new Date() });
    return { kind: 'found', card: after };
  }

  async assign(write: AssignWrite): Promise<AssignOutcome> {
    // The same two names the SQL writer accepts: the scanner gives a UID, the inventory row gives
    // its own id, because every UID this surface prints is masked.
    const card = write.cardId
      ? this.cardById(write.cardId)
      : this.cards.find((candidate) => candidate.uidNormalized === write.uid);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus !== 'in_stock') {
      return { kind: 'card_not_assignable', status: card.stockStatus };
    }

    // The holder is named by the number printed on their roster card, resolved the way the SQL
    // writer's unlocked pre-read resolves it: one student with that number, or nobody.
    const holder = this.auth.students.find(
      (student) => student.studentNumber === write.studentNumber,
    );
    if (!holder) return { kind: 'student_not_found' };

    const eligibility = await this.studentEligibility(holder.id);
    if (!eligibility) return { kind: 'student_not_found' };
    if (eligibility.deletedAt !== null) return { kind: 'student_deleted' };
    if (eligibility.accountStatus !== 'verified') {
      return { kind: 'student_not_verified', accountStatus: eligibility.accountStatus };
    }

    const live = await this.findLiveAssignmentByStudent(holder.id);
    if (live) return { kind: 'student_has_live_assignment', assignmentId: live.id };

    const assignment = this.insertAssignment({
      cardId: card.id,
      studentId: holder.id,
      actorUserId: write.actorUserId,
      actorRole: write.actorRole,
    });
    const after = this.patchCard(card.id, { stockStatus: 'assigned', updatedAt: new Date() });
    return { kind: 'assigned', assignment, card: after };
  }

  async replace(write: {
    assignmentId: string;
    studentId: string;
    uid: string;
    actorUserId: string;
    actorRole: string;
  }): Promise<ReplaceOutcome> {
    const predecessorRow = await this.findAssignmentById(write.assignmentId);
    if (!predecessorRow) return { kind: 'assignment_not_found' };

    const newCard = await this.findCardByUid(write.uid);
    if (!newCard) return { kind: 'card_not_found' };

    const eligibility = await this.studentEligibility(write.studentId);
    if (!eligibility) return { kind: 'student_not_found' };
    if (eligibility.deletedAt !== null) return { kind: 'student_deleted' };
    if (eligibility.accountStatus !== 'verified') {
      return { kind: 'student_not_verified', accountStatus: eligibility.accountStatus };
    }

    if (predecessorRow.status !== 'assigned') {
      return { kind: 'assignment_not_active', status: predecessorRow.status };
    }
    if (predecessorRow.studentId !== write.studentId) return { kind: 'identity_mismatch' };
    if (predecessorRow.rfidCardId === newCard.id) return { kind: 'same_card' };
    if (newCard.stockStatus !== 'in_stock') {
      return { kind: 'card_not_assignable', status: newCard.stockStatus };
    }

    const now = new Date();
    const predecessor = this.patchAssignment(predecessorRow.id, {
      status: 'replaced',
      updatedAt: now,
    });
    const predecessorCard = this.patchCard(predecessorRow.rfidCardId, {
      stockStatus: 'retired',
      retiredAt: now,
      retiredBy: write.actorUserId,
      retiredByRole: write.actorRole,
      updatedAt: now,
    });
    const card = this.patchCard(newCard.id, { stockStatus: 'assigned', updatedAt: now });
    const assignment = this.insertAssignment({
      cardId: newCard.id,
      studentId: write.studentId,
      actorUserId: write.actorUserId,
      actorRole: write.actorRole,
      replacementOf: write.assignmentId,
    });

    return { kind: 'replaced', assignment, card, predecessor, predecessorCard };
  }

  async endAssignment(write: {
    assignmentId: string;
    endedAs: 'retired' | 'lost';
    actorUserId: string;
    actorRole: string;
  }): Promise<EndAssignmentOutcome> {
    const row = await this.findAssignmentById(write.assignmentId);
    if (!row) return { kind: 'assignment_not_found' };

    const card = this.cardById(row.rfidCardId);
    if (!card) throw new Error('RFID assignment names a card row that is not in the register.');

    if (row.status === write.endedAs) {
      return { kind: 'already_ended', assignment: row, card };
    }
    if (row.status !== 'assigned') {
      return { kind: 'assignment_not_active', status: row.status };
    }

    const now = new Date();
    const ending =
      write.endedAs === 'retired'
        ? { retiredAt: now, retiredBy: write.actorUserId, retiredByRole: write.actorRole }
        : { lostAt: now, lostBy: write.actorUserId, lostByRole: write.actorRole };
    const assignment = this.patchAssignment(row.id, {
      status: write.endedAs,
      ...ending,
      updatedAt: now,
    });

    // Loss metadata lives on the assignment only (W-3); a retirement is attributed on both rows.
    const after =
      write.endedAs === 'retired'
        ? this.patchCard(card.id, {
            stockStatus: 'retired',
            retiredAt: now,
            retiredBy: write.actorUserId,
            retiredByRole: write.actorRole,
            updatedAt: now,
          })
        : this.patchCard(card.id, { stockStatus: 'lost', updatedAt: now });

    return { kind: 'ended', assignment, card: after };
  }

  async cardInventory(filter: {
    uid?: string;
    stockStatus?: RfidCardStockStatus;
    limit: number;
    offset: number;
  }) {
    const matched = this.cards
      .filter((card) => (filter.uid ? card.uidNormalized === filter.uid : true))
      .filter((card) => (filter.stockStatus ? card.stockStatus === filter.stockStatus : true))
      .sort(
        (a, b) => a.registeredAt.getTime() - b.registeredAt.getTime() || a.id.localeCompare(b.id),
      );

    return {
      items: matched.slice(filter.offset, filter.offset + filter.limit),
      total: matched.length,
    };
  }

  /**
   * Retired plastic, newest ending first, each row naming the administrator behind it - or not, when
   * that login was since deleted, which is the null the SQL LEFT JOIN answers with.
   */
  async retiredCards(filter: { limit: number; offset: number }) {
    const matched = this.cards
      .filter((card) => card.stockStatus === 'retired')
      .sort(
        (a, b) =>
          (b.retiredAt?.getTime() ?? 0) - (a.retiredAt?.getTime() ?? 0) || b.id.localeCompare(a.id),
      );

    const items: RfidRetiredCardRow[] = matched
      .slice(filter.offset, filter.offset + filter.limit)
      .map((card) => ({
        ...card,
        retiredByFullName:
          this.auth.users.find((user) => user.id === card.retiredBy)?.fullName ?? null,
        hasSuccessor: this.hasSuccessor(card.id),
        hasVisits: this.dependants?.bookedOn(card.id) ?? false,
      }));

    return { items, total: matched.length };
  }

  /**
   * Erase a retired card: the plastic, its credentials, and whatever the book or the gate log named it
   * as. The same four answers the SQL writer gives - missing, still on the shelf, chained forward, gone
   * - with no lock and no ticket, which is what the dedicated PostgreSQL suite is for.
   */
  async purgeCard(cardId: string): Promise<PurgeCardOutcome> {
    const card = this.cardById(cardId);
    if (!card) return { kind: 'card_not_found' };
    if (card.stockStatus !== 'retired') {
      return { kind: 'not_retired', status: card.stockStatus };
    }
    if (this.hasSuccessor(cardId)) return { kind: 'has_successor' };

    const dependants = this.dependants?.eraseCard(cardId) ?? {
      visitsErased: 0,
      eventsErased: 0,
    };

    const kept = this.assignments.filter((row) => row.rfidCardId !== cardId);
    const assignmentsErased = this.assignments.length - kept.length;
    this.assignments.length = 0;
    this.assignments.push(...kept);

    this.cards.splice(
      this.cards.findIndex((row) => row.id === cardId),
      1,
    );

    return {
      kind: 'purged',
      uidNormalized: card.uidNormalized,
      assignmentsErased,
      visitsErased: dependants.visitsErased,
      eventsErased: dependants.eventsErased,
    };
  }

  /**
   * Whether a newer credential chains back through this card's rows - the same outward read the SQL
   * gate makes, and the reason a replacement of a retired card's assignment keeps the predecessor
   * alive: the link is the newer card's own history.
   */
  private hasSuccessor(cardId: string): boolean {
    const predecessors = new Set(
      this.assignments.filter((row) => row.rfidCardId === cardId).map((row) => row.id),
    );

    return (
      predecessors.size > 0 &&
      this.assignments.some((row) =>
        row.replacementOfAssignmentId ? predecessors.has(row.replacementOfAssignmentId) : false,
      )
    );
  }

  async assignmentList(filter: {
    studentId?: string;
    status?: RfidAssignmentStatus;
    search?: string;
    limit: number;
    offset: number;
  }) {
    // The real ledger searches the holder, not the row: a case-insensitive substring of the student
    // number or of the full name the register would print.
    const term = filter.search?.trim().toLocaleUpperCase();
    const matched = this.assignments
      .filter((row) => (filter.studentId ? row.studentId === filter.studentId : true))
      .filter((row) => (filter.status ? row.status === filter.status : true))
      .filter((row) => {
        if (!term) return true;
        const student = this.auth.students.find((candidate) => candidate.id === row.studentId);
        if (!student) return false;
        const haystack = `${student.studentNumber} ${studentLabel(student)}`.toLocaleUpperCase();
        return haystack.includes(term);
      })
      .sort((a, b) => b.assignedAt.getTime() - a.assignedAt.getTime() || b.id.localeCompare(a.id));

    const items: RfidAssignmentListRow[] = matched
      .slice(filter.offset, filter.offset + filter.limit)
      .map((row) => {
        const student = this.auth.students.find((candidate) => candidate.id === row.studentId);
        const card = this.cardById(row.rfidCardId);
        if (!student || !card) {
          throw new Error('RFID list row names a student or card the register does not hold.');
        }
        return {
          ...row,
          studentNumber: student.studentNumber,
          studentName: studentLabel(student),
          uidNormalized: card.uidNormalized,
          accountStatus: this.auth.accountStatusFor(row.studentId),
        };
      });

    return { items, total: matched.length };
  }

  private cardById(cardId: string): RfidCardRow | undefined {
    return this.cards.find((card) => card.id === cardId);
  }

  /**
   * The credential a card-level button ends (owner's ruling of 2026-11-24): the ledger closes as
   * `retired` whichever button was pressed, attributed to the office, and nothing is written for a
   * card nobody is holding.
   */
  private closeLiveAssignment(cardId: string, write: CardActionWrite): void {
    const live = this.assignments.find(
      (row) => row.rfidCardId === cardId && row.status === 'assigned',
    );
    if (!live) return;

    const now = new Date();
    this.patchAssignment(live.id, {
      status: 'retired',
      retiredAt: now,
      retiredBy: write.actorUserId,
      retiredByRole: write.actorRole,
      updatedAt: now,
    });
  }

  private patchCard(cardId: string, patch: Partial<RfidCardRow>): RfidCardRow {
    const index = this.cards.findIndex((card) => card.id === cardId);
    const updated = { ...this.cards[index]!, ...patch };
    this.cards[index] = updated;
    return updated;
  }

  private patchAssignment(
    assignmentId: string,
    patch: Partial<RfidAssignmentRow>,
  ): RfidAssignmentRow {
    const index = this.assignments.findIndex((row) => row.id === assignmentId);
    const updated = { ...this.assignments[index]!, ...patch };
    this.assignments[index] = updated;
    return updated;
  }

  private insertAssignment(values: {
    cardId: string;
    studentId: string;
    actorUserId: string;
    actorRole: string;
    replacementOf?: string;
  }): RfidAssignmentRow {
    const now = new Date();
    const row: RfidAssignmentRow = {
      id: randomUUID(),
      rfidCardId: values.cardId,
      studentId: values.studentId,
      status: 'assigned',
      assignedAt: now,
      assignedBy: values.actorUserId,
      assignedByRole: values.actorRole,
      retiredAt: null,
      retiredBy: null,
      retiredByRole: null,
      lostAt: null,
      lostBy: null,
      lostByRole: null,
      replacementOfAssignmentId: values.replacementOf ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.assignments.push(row);
    return row;
  }
}
