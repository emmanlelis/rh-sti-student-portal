import { randomUUID } from 'node:crypto';
import { canTransition, type IdRecordIssueType, type IdRecordStatus } from '@rh-sti/shared';

import type { DocumentRow } from '../../src/modules/documents/repository.js';
import {
  DECISION_APPLICATION_STATUSES,
  REPLACEMENT_ELIGIBLE_CARD_STATUSES,
  type CopyableDocument,
  type DecisionOutcome,
  type DecisionTarget,
  type DecisionWrite,
  type IssuanceOutcome,
  type IssuanceWrite,
  type NewDocumentCopy,
  type ReplacementCardRow,
  type ReplacementRequestRow,
  type ReplacementsRepository,
  type StageACandidate,
  type StageAOutcome,
  type StageAWrite,
} from '../../src/modules/replacements/repository.js';
import type { FakeApplicationsRepository } from './fake-applications-repository.js';
import type { FakeDocumentsRepository } from './fake-documents-repository.js';
import type { FakeStudentEligibility } from './fake-id-records-repository.js';

/**
 * In-memory stand-in for `id_records`, `replacement_requests`, and the Stage A, B and C
 * transactions.
 *
 * The fake is handed the applications and documents fakes because Stage A does not own most of
 * what it decides: which application a card came from, what status that application holds, which
 * student owns it and whether an editable slot is taken are all facts living in those rows.
 * Answering from a private copy of the world would let a test pass on a state the real
 * repository cannot produce, so the guards re-read the same objects the service reads, in the
 * same order the real transaction uses.
 *
 * What it does not reproduce is locking. Two calls in one Node process cannot interleave inside a
 * transaction, so the concurrency questions belong to the integration suite, which asks
 * PostgreSQL. This fake offers {@link loseOpenRace} only to exercise the loss branch of the
 * service's error handling.
 *
 * Eligibility comes from the same `FakeStudentEligibility` the id-records fake reads - the account
 * row `recordAccountDecision` writes and the withdrawal `deleteStudent` leaves - because a
 * replacement is a second card for the same student, and a test should not be able to earn the right
 * to open one by asking a second, more obliging registry.
 */
export type FakeCard = {
  readonly idRecordId: string;
  readonly applicationId: string;
  /** `id_records.student_id`, kept separate from the application's because the schema allows it. */
  readonly cardStudentId: string;
  readonly applicationStudentId: string;
  cardStatus: IdRecordStatus;
  /** Carried from the superseded card by {@link FakeReplacementsRepository.issueReplacement}. */
  readonly idNumber: string;
  readonly issueType: IdRecordIssueType;
  readonly replacedFromRecordId: string | null;
  readonly createdAt: Date;
  updatedAt: Date;
};

export class FakeReplacementsRepository implements ReplacementsRepository {
  readonly cards: FakeCard[] = [];
  readonly requests: ReplacementRequestRow[] = [];

  /** Every write attempted, in order, including the ones this fake refused. */
  readonly writes: StageAWrite[] = [];

  /** Every resolution attempted, in order, including the ones this fake refused. */
  readonly decisionWrites: DecisionWrite[] = [];

  /** Every issuance attempted, in order, including the ones this fake refused. */
  readonly issuanceWrites: IssuanceWrite[] = [];

  /** Test hook: the ledger insert dies on the open-request index, as a lost race does. */
  loseOpenRace = false;

  /**
   * Test hook: change the world between the service's unlocked pre-read and the read the
   * resolution performs after it locates the ledger row.
   *
   * A single process cannot interleave two transactions, so this is how a unit test reaches the
   * guards that exist because the pre-read can be stale - the disagreement outcomes, a ledger
   * closed by another decision, an application moved out from under the request. The real
   * version of each of those is a second writer, and the integration suite asks PostgreSQL about
   * those.
   */
  interfereWithDecision:
    ((ledger: ReplacementRequestRow, write: DecisionWrite) => void | Promise<void>) | null = null;

  /**
   * Test hook: the same window one step later, between the issuance's pre-read and the row it
   * locks. The name of the field it stands in for is the ledger's: an issuance reads the card, the
   * applications and the ledger, and any of them may have moved since the pre-read named them.
   */
  interfereWithIssuance:
    ((ledger: ReplacementRequestRow, write: IssuanceWrite) => void | Promise<void>) | null = null;

  /** Test hook: put a ledger row into a state no implemented route can reach, e.g. `issued`. */
  setStatus(requestId: string, status: string): void {
    this.editRequest(requestId, { status });
  }

  /** Test hook: overwrite fields of a ledger row, as a writer outside this system would. */
  editRequest(requestId: string, patch: Partial<ReplacementRequestRow>): void {
    const index = this.requests.findIndex((request) => request.id === requestId);
    if (index !== -1 && this.requests[index]) {
      this.requests[index] = { ...this.requests[index]!, ...patch };
    }
  }

  /**
   * Test hook: overwrite fields of a card row, as a writer outside this system would.
   *
   * Nothing in the implemented phases updates `id_records` except this group's issuance, which
   * moves `status` and nothing else, so the disagreements a card can have with the ledger - a
   * different application, a different student - only exist because the schema lets them.
   */
  editCard(idRecordId: string, patch: Partial<FakeCard>): void {
    const index = this.cards.findIndex((card) => card.idRecordId === idRecordId);
    if (index !== -1 && this.cards[index]) {
      this.cards[index] = { ...this.cards[index]!, ...patch };
    }
  }

  constructor(
    private readonly applications: FakeApplicationsRepository,
    private readonly documents: FakeDocumentsRepository,
    private readonly eligibility: FakeStudentEligibility,
  ) {}

  /** A card for an application that is already in the applications fake. */
  addCard(options: {
    applicationId: string;
    applicationStudentId: string;
    cardStudentId?: string;
    cardStatus?: IdRecordStatus;
    idNumber?: string;
    issueType?: IdRecordIssueType;
    replacedFromRecordId?: string | null;
  }): FakeCard {
    const now = new Date();
    const card: FakeCard = {
      idRecordId: randomUUID(),
      applicationId: options.applicationId,
      cardStudentId: options.cardStudentId ?? options.applicationStudentId,
      applicationStudentId: options.applicationStudentId,
      cardStatus: options.cardStatus ?? 'released',
      // The integration fixture sets `id_number` from `students.student_number`, so the fake's
      // default says the same thing: a card's printed number is its student's number.
      idNumber: options.idNumber ?? options.applicationStudentId,
      issueType: options.issueType ?? 'new',
      replacedFromRecordId: options.replacedFromRecordId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.cards.push(card);
    return card;
  }

  private findCard(idRecordId: string): FakeCard | undefined {
    return this.cards.find((card) => card.idRecordId === idRecordId);
  }

  /** The current photo and signature rows of an application, in the order a scan returns them. */
  private currentFiles(applicationId: string): readonly DocumentRow[] {
    return this.documents.rows
      .filter(
        (row) =>
          row.applicationId === applicationId &&
          row.isCurrent &&
          (row.documentType === 'photo' || row.documentType === 'signature'),
      )
      .sort((a, b) => (a.documentType < b.documentType ? -1 : 1));
  }

  async findStageACandidate(idRecordId: string): Promise<StageACandidate | null> {
    const card = this.findCard(idRecordId);
    if (!card) return null;

    // The card's own application, read the way `findStageACandidate` reads it: a `LEFT JOIN` with
    // no `deleted_at` predicate. A card cut from paperwork the office has put away is still a card.
    const application = this.applications.rowById(card.applicationId);
    if (!application) return null;

    return {
      idRecordId: card.idRecordId,
      cardStudentId: card.cardStudentId,
      cardStatus: card.cardStatus,
      applicationId: card.applicationId,
      applicationStudentId: card.applicationStudentId,
      applicationStatus: application.status,
      // The two columns the real read joins for, from the same registry a first issue consults.
      studentDeletedAt: this.eligibility.deletedAtFor(card.applicationStudentId),
      accountStatus: this.eligibility.accountStatusFor(card.applicationStudentId),
    };
  }

  async findOpenByStudent(studentId: string): Promise<ReplacementRequestRow | null> {
    return (
      this.requests.find(
        (request) => request.studentId === studentId && request.status === 'open',
      ) ?? null
    );
  }

  async findEditableApplicationId(studentId: string): Promise<string | null> {
    const editable = this.applications.editableFor(studentId);
    return editable?.id ?? null;
  }

  async copyableDocuments(applicationId: string): Promise<readonly CopyableDocument[]> {
    return this.currentFiles(applicationId).map((row) => ({
      documentType: row.documentType,
      storageKey: row.storageKey,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      widthPx: row.widthPx,
      heightPx: row.heightPx,
    }));
  }

  async openStageA(write: StageAWrite): Promise<StageAOutcome> {
    this.writes.push(write);

    const card = this.findCard(write.idRecordId);
    if (!card) return { kind: 'card_not_found' };

    // `application` keeps pointing at the row object as it was before the suspension below,
    // which is exactly what `previous_application_status` is: the status captured first.
    // Unfiltered, because the real Tier 3 lock names the row by id and never asks about `deleted_at`.
    const application = this.applications.rowById(card.applicationId);
    if (!application) return { kind: 'application_not_found' };

    const previousStatus = application.status;

    if (card.applicationStudentId !== write.studentId) return { kind: 'not_owner' };

    if (card.cardStudentId !== card.applicationStudentId) {
      return {
        kind: 'pairing_broken',
        cardStudentId: card.cardStudentId,
        applicationStudentId: card.applicationStudentId,
      };
    }

    const open = await this.findOpenByStudent(write.studentId);
    if (open) return { kind: 'already_open', request: open, idRecordId: open.idRecordId };

    // The student's own half of eligibility, in the locked transaction's order: after the questions
    // about whether the rows agree, before the question about the card's status.
    if (this.eligibility.deletedAtFor(write.studentId) !== null) {
      return { kind: 'student_deleted', studentId: write.studentId };
    }

    const accountStatus = this.eligibility.accountStatusFor(write.studentId);
    if (accountStatus !== 'verified') {
      return { kind: 'student_not_verified', studentId: write.studentId, accountStatus };
    }

    if (!REPLACEMENT_ELIGIBLE_CARD_STATUSES.includes(card.cardStatus)) {
      return { kind: 'card_status', cardStatus: card.cardStatus };
    }

    if (!canTransition(previousStatus, 'replacement_requested')) {
      return { kind: 'application_status', applicationStatus: previousStatus };
    }

    const editable = await this.findEditableApplicationId(write.studentId);
    if (editable) return { kind: 'editable_slot_taken', applicationId: editable };

    if (this.loseOpenRace) {
      this.loseOpenRace = false;
      throw uniqueViolation('replacement_requests_one_open_per_student');
    }

    // The committed half, in the order the real transaction performs it.
    this.applications.setStatus(application.id, 'replacement_requested');
    this.applications.history.append({
      applicationId: application.id,
      fromStatus: previousStatus,
      toStatus: 'replacement_requested',
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: null,
    });

    const replacement = this.applications.add({
      studentId: write.studentId,
      type: 'replacement',
      fullName: application.fullName,
      grade: application.grade,
      section: application.section,
      track: application.track,
      cluster: application.cluster,
      address: application.address,
      contactNumber: application.contactNumber,
    });

    const request: ReplacementRequestRow = {
      id: randomUUID(),
      studentId: write.studentId,
      idRecordId: card.idRecordId,
      resultingApplicationId: replacement.id,
      requestedBy: write.actorUserId,
      requestedByRole: write.actorRole,
      reasonType: write.reasonType,
      reasonDetail: write.reasonDetail,
      status: 'open',
      previousApplicationStatus: previousStatus,
      reviewedBy: null,
      reviewedByRole: null,
      reviewedAt: null,
      reviewNotes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.requests.push(request);

    // The copies become rows here and not through the documents fake's `replaceCurrent`, because
    // that method derives its metadata from a fresh image inspection. These bytes were inspected
    // when the original was uploaded; a replacement carries the recorded facts over.
    for (const copy of write.documents) {
      this.documents.rows.push(toDocumentRow(copy, write, replacement.id));
    }

    return { kind: 'created', request };
  }

  async findRequestById(requestId: string): Promise<ReplacementRequestRow | null> {
    return this.requests.find((request) => request.id === requestId) ?? null;
  }

  async findDecisionTarget(requestId: string): Promise<DecisionTarget | null> {
    const request = await this.findRequestById(requestId);
    if (!request) return null;

    // The real read is a join to `id_records`, so a card that has gone answers null here too.
    const card = this.findCard(request.idRecordId);
    if (!card) return null;

    return {
      requestId: request.id,
      studentId: request.studentId,
      idRecordId: request.idRecordId,
      newApplicationId: request.resultingApplicationId,
      oldApplicationId: card.applicationId,
      ledgerStatus: request.status,
      previousApplicationStatus: request.previousApplicationStatus,
    };
  }

  async decideReplacement(write: DecisionWrite): Promise<DecisionOutcome> {
    this.decisionWrites.push(write);

    const index = this.requests.findIndex((request) => request.id === write.requestId);
    const found = index === -1 ? undefined : this.requests[index];
    if (!found) return { kind: 'request_not_found' };

    await this.interfereWithDecision?.(found, write);

    // Re-read rather than keep the row found above: the hook stands in for the writer that would
    // have changed it, and the locked row is the one the real transaction decides from.
    const ledger = this.requests[index] ?? found;

    if (ledger.status !== 'open') return { kind: 'already_resolved', request: ledger };

    if (ledger.studentId !== write.studentId) {
      return { kind: 'ledger_disagreed', field: 'student_id' };
    }

    if (write.actorStudentId !== null && write.actorStudentId !== ledger.studentId) {
      return { kind: 'not_owner' };
    }

    if (ledger.resultingApplicationId !== write.newApplicationId) {
      return { kind: 'ledger_disagreed', field: 'resulting_application_id' };
    }

    if (ledger.idRecordId !== write.idRecordId) {
      return { kind: 'ledger_disagreed', field: 'id_record_id' };
    }

    const card = this.findCard(ledger.idRecordId);
    if (!card || card.applicationId !== write.oldApplicationId) {
      return { kind: 'ledger_disagreed', field: 'application_id' };
    }

    // Both applications named by id, with no `deleted_at` predicate - the same read the real
    // Tier 2 `FOR UPDATE` loop performs, and the reason `rowById` exists next to `findById`.
    const oldApplication = this.applications.rowById(write.oldApplicationId);
    if (!oldApplication) {
      return { kind: 'application_missing', applicationId: write.oldApplicationId };
    }

    const newApplication = this.applications.rowById(write.newApplicationId);
    if (!newApplication) {
      return { kind: 'application_missing', applicationId: write.newApplicationId };
    }

    if (newApplication.studentId !== ledger.studentId) {
      return { kind: 'ledger_disagreed', field: 'application_student_id' };
    }

    const landing = DECISION_APPLICATION_STATUSES[write.decision];
    if (!canTransition(newApplication.status, landing)) {
      return {
        kind: 'new_application_not_decidable',
        applicationId: newApplication.id,
        applicationStatus: newApplication.status,
        decision: write.decision,
      };
    }

    if (oldApplication.status !== 'replacement_requested') {
      return {
        kind: 'old_application_not_suspended',
        applicationStatus: oldApplication.status,
      };
    }

    const restoreTo = ledger.previousApplicationStatus;
    if (!canTransition('replacement_requested', restoreTo)) {
      return { kind: 'restore_unreachable', previousApplicationStatus: restoreTo };
    }

    // The committed half, in the order the real transaction performs it: the replacement, the
    // restoration, the ledger, then the history of both applications.
    this.applications.setStatus(
      newApplication.id,
      landing,
      write.decision === 'rejected'
        ? { reviewedBy: write.actorUserId, decisionReason: write.reason }
        : undefined,
    );

    this.applications.setStatus(oldApplication.id, restoreTo);

    const resolved: ReplacementRequestRow = {
      ...ledger,
      status: write.decision,
      reviewedBy: write.actorUserId,
      reviewedByRole: write.actorRole,
      reviewedAt: new Date(),
      reviewNotes: write.reason,
      updatedAt: new Date(),
    };
    this.requests[index] = resolved;

    this.applications.history.append({
      applicationId: newApplication.id,
      fromStatus: newApplication.status,
      toStatus: landing,
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: write.decision === 'rejected' ? write.reason : null,
    });
    this.applications.history.append({
      applicationId: oldApplication.id,
      fromStatus: 'replacement_requested',
      toStatus: restoreTo,
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: null,
    });

    return { kind: 'resolved', request: resolved };
  }

  async findRecordByApplicationId(applicationId: string): Promise<ReplacementCardRow | null> {
    // `id_records_application_unique` is the reason one match is enough: one application, one card.
    const card = this.cards.find((row) => row.applicationId === applicationId);
    return card ? toCardRow(card) : null;
  }

  async issueReplacement(write: IssuanceWrite): Promise<IssuanceOutcome> {
    this.issuanceWrites.push(write);

    const first = this.findCard(write.idRecordId);
    if (!first) return { kind: 'card_not_found' };

    const index = this.requests.findIndex((request) => request.id === write.requestId);
    const found = index === -1 ? undefined : this.requests[index];
    if (!found) return { kind: 'request_not_found' };

    await this.interfereWithIssuance?.(found, write);

    // Both rows again, not the ones found above: the hook stands in for the writer that would have
    // changed them, and the real transaction decides from what its locks return.
    const card = this.findCard(write.idRecordId);
    if (!card) return { kind: 'card_not_found' };

    const ledger = this.requests[index] ?? found;

    if (ledger.status !== 'open') return { kind: 'already_resolved', request: ledger };

    if (ledger.studentId !== write.studentId) {
      return { kind: 'ledger_disagreed', field: 'student_id' };
    }

    if (ledger.resultingApplicationId !== write.newApplicationId) {
      return { kind: 'ledger_disagreed', field: 'resulting_application_id' };
    }

    if (ledger.idRecordId !== write.idRecordId) {
      return { kind: 'ledger_disagreed', field: 'id_record_id' };
    }

    if (card.applicationId !== write.oldApplicationId) {
      return { kind: 'ledger_disagreed', field: 'application_id' };
    }

    if (card.cardStudentId !== ledger.studentId) {
      return { kind: 'ledger_disagreed', field: 'card_student_id' };
    }

    // The same unfiltered by-id lock as `decideReplacement` above.
    const oldApplication = this.applications.rowById(write.oldApplicationId);
    const newApplication = this.applications.rowById(write.newApplicationId);
    if (!oldApplication) {
      return { kind: 'application_missing', applicationId: write.oldApplicationId };
    }
    if (!newApplication) {
      return { kind: 'application_missing', applicationId: write.newApplicationId };
    }

    // The student's own half of eligibility, read after the ledger stopped contradicting itself and
    // before the card's status is asked - and therefore after `already_resolved`, so an issuance that
    // repeats one that already produced a card restates that card whatever the account says now.
    if (this.eligibility.deletedAtFor(write.studentId) !== null) {
      return { kind: 'student_deleted', studentId: write.studentId };
    }

    const accountStatus = this.eligibility.accountStatusFor(write.studentId);
    if (accountStatus !== 'verified') {
      return { kind: 'student_not_verified', studentId: write.studentId, accountStatus };
    }

    if (!REPLACEMENT_ELIGIBLE_CARD_STATUSES.includes(card.cardStatus)) {
      return { kind: 'card_status', cardStatus: card.cardStatus };
    }

    if (newApplication.studentId !== ledger.studentId) {
      return { kind: 'ledger_disagreed', field: 'application_student_id' };
    }

    if (newApplication.type !== 'replacement') {
      return {
        kind: 'new_application_not_replacement',
        applicationId: newApplication.id,
        applicationType: newApplication.type,
      };
    }

    if (newApplication.status !== 'approved') {
      return {
        kind: 'new_application_not_approvable',
        applicationId: newApplication.id,
        applicationStatus: newApplication.status,
      };
    }

    if (oldApplication.status !== 'replacement_requested') {
      return { kind: 'old_application_not_suspended', applicationStatus: oldApplication.status };
    }

    if (!canTransition('replacement_requested', 'replaced')) {
      return { kind: 'issue_unreachable' };
    }

    // The committed half, in the order the real transaction performs it: the old card closes
    // before the new one is inserted, because a live card in the same name is what the one-live-
    // per-student rule refuses.
    card.cardStatus = 'replaced';
    card.updatedAt = new Date();

    const issued: FakeCard = {
      idRecordId: randomUUID(),
      applicationId: newApplication.id,
      // From the ledger, which is the half with a foreign key behind it, exactly as the INSERT is.
      cardStudentId: ledger.studentId,
      applicationStudentId: newApplication.studentId,
      cardStatus: 'pending_print',
      idNumber: card.idNumber,
      issueType: 'replacement',
      replacedFromRecordId: card.idRecordId,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.cards.push(issued);

    this.applications.setStatus(oldApplication.id, 'replaced');
    this.applications.setStatus(newApplication.id, 'for_printing');

    const resolved: ReplacementRequestRow = {
      ...ledger,
      status: 'issued',
      reviewedBy: write.actorUserId,
      reviewedByRole: write.actorRole,
      reviewedAt: new Date(),
      reviewNotes: null,
      updatedAt: new Date(),
    };
    this.requests[index] = resolved;

    this.applications.history.append({
      applicationId: oldApplication.id,
      fromStatus: 'replacement_requested',
      toStatus: 'replaced',
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: null,
    });

    this.applications.history.append({
      applicationId: newApplication.id,
      fromStatus: newApplication.status,
      toStatus: 'for_printing',
      changedBy: write.actorUserId,
      changedByRole: write.actorRole,
      reason: null,
    });

    return { kind: 'issued', request: resolved, record: toCardRow(issued) };
  }
}

/** A `FakeCard` as `id_records` returns it. */
function toCardRow(card: FakeCard): ReplacementCardRow {
  return {
    id: card.idRecordId,
    idNumber: card.idNumber,
    studentId: card.cardStudentId,
    applicationId: card.applicationId,
    issueType: card.issueType,
    replacedFromRecordId: card.replacedFromRecordId,
    status: card.cardStatus,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
  };
}

function toDocumentRow(
  copy: NewDocumentCopy,
  write: StageAWrite,
  applicationId: string,
): DocumentRow {
  return {
    id: copy.documentId,
    studentId: write.studentId,
    applicationId,
    documentType: copy.documentType,
    storageKey: copy.storageKey,
    mimeType: copy.mimeType,
    sizeBytes: copy.sizeBytes,
    sha256: copy.sha256,
    widthPx: copy.widthPx,
    heightPx: copy.heightPx,
    reviewStatus: 'pending',
    version: 1,
    isCurrent: true,
    replacedAt: null,
    createdBy: write.actorUserId,
    createdAt: new Date(),
  };
}

function uniqueViolation(constraint: string): Error {
  // `code` and `message` are exactly what `isUniqueViolation` reads from the real driver.
  return Object.assign(
    new Error(`duplicate key value violates unique constraint "${constraint}"`),
    {
      code: '23505',
      constraint,
    },
  );
}
