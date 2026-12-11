import { randomUUID } from 'node:crypto';
import type { ApplicationStatus, StudentAccountStatus } from '@rh-sti/shared';

import {
  type ApplicationInformationPatch,
  type ApplicationListFilter,
  type ApplicationListResult,
  type ApplicationsExecutor,
  type ApplicationsRepository,
  type ApplicationRow,
  type DeletedListResult,
  type DeletedRequestRow,
  type DeletionOutcome,
  type DraftOutcome,
  type DraftWrite,
  type PurgeOutcome,
  type RecordedDecision,
  type SubmitOutcome,
  type TransitionActor,
} from '../../src/modules/applications/repository.js';
import type { StudentRow, StudentsRepository } from '../../src/modules/students/repository.js';
import { FakeStatusHistoryRepository } from './fake-status-history.js';

/**
 * The slice of the roster the fake needs: enough to snapshot a name the way the real insert does
 * and to read the account verdict the way the real submit transaction does, and nothing more.
 */
type StudentsLookup = Pick<StudentsRepository, 'findById' | 'accountByStudentId'>;

/** Mirrors the real `fullNameOf`, including the blank-part rule. */
function fullNameOf(student: StudentRow): string {
  return [student.firstName, student.middleName, student.lastName]
    .filter((part) => part !== null && part.trim().length > 0)
    .join(' ');
}

/**
 * In-memory stand-in for `id_applications`.
 *
 * The rules it reproduces are the ones the service depends on and PostgreSQL enforces:
 * a guarded status predicate (so a double submit updates zero rows rather than stamping a
 * second time) and the one-editable-draft-per-student assumption. Numbers come from a
 * counter instead of a sequence, which is exactly equivalent for these tests.
 *
 * What it does not reproduce is the `id_applications_require_documents` trigger: the
 * readiness gate in the service is the thing under test, so a fake that refused
 * submission without documents would make the 422 case untestable.
 *
 * `createOrContinueDraft`'s transaction is not simulated either - there is no locking here to lose.
 * What the fake does model is every *answer* the real transaction can return, because each answer
 * is what the service turns into a status code, and a test needs to be able to ask for one.
 */
export class FakeApplicationsRepository implements ApplicationsRepository {
  /**
   * The roster lookup the real transaction reads under the student lock. `createOrContinueDraft`
   * needs it to snapshot a name, so the fake is given the same view of `students` the app runs on.
   */
  constructor(private readonly students: StudentsLookup) {}

  readonly rows: ApplicationRow[] = [];

  /**
   * The history this fake writes, held by the fake rather than passed in because every
   * transition has to land somewhere: the applications service reads the timeline through
   * the same object, and a test asserts on it.
   */
  readonly history = new FakeStatusHistoryRepository();

  private sequence = 0;

  /** Test hook: the UPDATE matches zero rows, as it would if another request won. */
  loseSubmitRace = false;

  /** Test hook: the decision finds the row but not the status it was made from. */
  loseDecisionRace = false;

  /** Test hook: the locked re-read finds an editable row that the guarded UPDATE then loses. */
  loseContinueRace = false;

  /** Test hook: the roster row is gone, so a new draft has no name to snapshot. */
  hideStudent = false;

  /**
   * Test hook: the account verdict changes between the two reads one submit makes.
   *
   * Set it to what `student_accounts` says by the time the transaction locks the application. The
   * unqualified read - the one the service performs first, to answer before it touches anything -
   * still reports the row as it stands, so the request is refused with the verdict it actually
   * landed on rather than the one it set out with. That window is real and no route can leave a
   * fixture inside it, which is why this is the one state here that is supplied instead of earned.
   */
  verdictChangesAfterPrecheck?: StudentAccountStatus | null;

  /**
   * Recently Deleted: `deleted_at` and `deleted_by` as the real columns hold them, keyed by
   * application, so `ApplicationRow` stays exactly the live-request shape the service reads.
   *
   * A row is deleted when this map holds it, which is the same single source of truth the SQL gives:
   * the mark, the operator who set it, and the time, written and cleared together.
   */
  private readonly deletions = new Map<
    string,
    { readonly deletedAt: Date; readonly deletedBy: string | null }
  >();

  /**
   * Test hooks, one entry per fact the purge transaction finds beside the row.
   *
   * `cardOf` stands in for the `id_records` lookup the real repository makes: `'issued'` is a card the
   * purge erases along with the request, `'superseded'` is that card with a living successor - one of
   * the two refusals. `openReplacementOf` stands in for the `replacement_requests` lookup on either half
   * of the filing, which is the other. `storedKeys` stands in for the `student_documents` rows the
   * cascade takes with the application, and `adminNames` for the `users` row the folder left-joins to
   * show who deleted it.
   */
  readonly cardOf = new Map<string, 'issued' | 'superseded'>();

  readonly openReplacementOf = new Set<string>();

  readonly storedKeys = new Map<string, readonly string[]>();

  readonly adminNames = new Map<string, string>();

  /** The verdict `student_accounts` holds for this student. */
  private async verdictFor(studentId: string): Promise<StudentAccountStatus | null> {
    const account = await this.students.accountByStudentId(studentId);
    return account?.status ?? null;
  }

  add(overrides: Partial<ApplicationRow> & { studentId: string }): ApplicationRow {
    this.sequence += 1;
    const row: ApplicationRow = {
      id: randomUUID(),
      applicationNumber: `APP-2026-${String(this.sequence).padStart(6, '0')}`,
      type: 'new',
      status: 'draft',
      // The portal is the door every fixture came through until a test says otherwise, which is the
      // same default the column carries in PostgreSQL.
      source: 'student',
      fullName: 'Test Student',
      grade: null,
      section: null,
      track: null,
      cluster: null,
      address: null,
      contactNumber: null,
      submittedAt: null,
      createdAt: new Date(Date.UTC(2026, 0, 1 + this.sequence)),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      photoReviewStatus: 'pending',
      signatureReviewStatus: 'pending',
      infoReviewStatus: 'pending',
      reviewedBy: null,
      decisionReason: null,
      ...overrides,
    };
    this.rows.push(row);
    return row;
  }

  /** Mirrors `EDITABLE_STATUSES` in the real repository. */
  private static isEditable(status: ApplicationStatus): boolean {
    return status === 'draft' || status === 'needs_correction';
  }

  /**
   * The rows the reads that filter - `findById`, `list`, `findEditable` - surface: everything except
   * what an operator put in Recently Deleted.
   *
   * Public for the other fakes, which answer the same two questions about the same `rows` array and
   * have to agree about which of them a deleted request is still part of.
   */
  liveRows(): ApplicationRow[] {
    return this.rows.filter((row) => !this.deletions.has(row.id));
  }

  /**
   * The row, deletion mark and all.
   *
   * The card-driven repositories do not read an application through this module's filtered lookup -
   * they issue their own `trx('id_applications')` statement against an id a card names, because a
   * card that exists stays printable, releasable and replaceable whatever the office did to the
   * paperwork that produced it. A fake that borrowed `findById` for those reads would refuse them.
   */
  rowById(applicationId: string): ApplicationRow | null {
    return this.rows.find((row) => row.id === applicationId) ?? null;
  }

  async findById(applicationId: string): Promise<ApplicationRow | null> {
    return this.liveRows().find((row) => row.id === applicationId) ?? null;
  }

  /**
   * The real method takes a transaction because the answer has to be read under a lock. There is
   * no lock here to read under, so the runner is accepted and ignored - a test that cares about
   * the guarantee is an integration test against PostgreSQL.
   */
  async findEditableByStudent(
    _executor: ApplicationsExecutor,
    studentId: string,
  ): Promise<ApplicationRow | null> {
    return this.editableFor(studentId);
  }

  /**
   * The same predicate, reached without the executor argument.
   *
   * Public because the other fakes need this answer (Stage A's editable slot) and have no
   * transaction to hand; the interface method above is the one the applications service sees.
   */
  editableFor(studentId: string): ApplicationRow | null {
    const editable = this.liveRows()
      .filter(
        (row) => row.studentId === studentId && FakeApplicationsRepository.isEditable(row.status),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return editable[0] ?? null;
  }

  /**
   * The same decision tree as the real transaction: the editable read comes first, the roster row
   * is consulted only on the branch that has to snapshot a name into a new application, and every
   * exit is an outcome rather than an exception.
   */
  async createOrContinueDraft(write: DraftWrite): Promise<DraftOutcome> {
    const editable = this.editableFor(write.studentId);

    if (editable) {
      if (!write.patch) {
        return { kind: 'continued', application: editable } satisfies DraftOutcome;
      }
      if (this.loseContinueRace) {
        return { kind: 'editable_lost', applicationId: editable.id } satisfies DraftOutcome;
      }
      const patched = await this.updateInformation(editable.id, write.patch);
      if (!patched) {
        return { kind: 'editable_lost', applicationId: editable.id } satisfies DraftOutcome;
      }
      return { kind: 'continued', application: patched } satisfies DraftOutcome;
    }

    const student = this.hideStudent ? null : await this.students.findById(write.studentId);
    if (!student) return { kind: 'student_not_found' } satisfies DraftOutcome;

    const created = this.add({
      studentId: write.studentId,
      source: write.source,
      fullName: fullNameOf(student),
      grade: write.patch?.grade ?? null,
      section: write.patch?.section ?? null,
      track: write.patch?.track ?? null,
      cluster: write.patch?.cluster ?? null,
      address: write.patch?.address ?? null,
      contactNumber: write.patch?.contactNumber ?? null,
    });
    return { kind: 'created', application: created } satisfies DraftOutcome;
  }

  async list({ studentId, limit, offset }: ApplicationListFilter): Promise<ApplicationListResult> {
    const filtered = this.liveRows()
      .filter((row) => !studentId || row.studentId === studentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }

  async updateInformation(
    applicationId: string,
    patch: ApplicationInformationPatch,
  ): Promise<ApplicationRow | null> {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    const current = this.rows[index];
    if (!current || !FakeApplicationsRepository.isEditable(current.status)) return null;

    const updated: ApplicationRow = {
      ...current,
      grade: patch.grade === undefined ? current.grade : (patch.grade ?? null),
      section: patch.section === undefined ? current.section : (patch.section ?? null),
      track: patch.track === undefined ? current.track : (patch.track ?? null),
      cluster: patch.cluster === undefined ? current.cluster : (patch.cluster ?? null),
      address: patch.address === undefined ? current.address : (patch.address ?? null),
      contactNumber:
        patch.contactNumber === undefined ? current.contactNumber : (patch.contactNumber ?? null),
      updatedAt: new Date(),
    };
    this.rows[index] = updated;
    return updated;
  }

  async markSubmitted(applicationId: string, actor: TransitionActor): Promise<SubmitOutcome> {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    const current = this.rows[index];
    if (!current || !FakeApplicationsRepository.isEditable(current.status)) {
      return { kind: 'not_editable' };
    }
    // The same two-condition stand-down the real transaction applies: a request the office stamped
    // at the counter has no account to wait for, and only the office may submit it as such. The same
    // pair of facts also decides where the row lands, per the advisor's ruling of 2026-11-26 - the
    // counter's own request is approved by the submission that sent it.
    const filedAtCounter = current.source === 'office' && actor.role === 'admin';
    if (!filedAtCounter) {
      const accountStatus =
        this.verdictChangesAfterPrecheck === undefined
          ? await this.verdictFor(current.studentId)
          : this.verdictChangesAfterPrecheck;
      if (accountStatus !== 'verified') {
        return { kind: 'account_not_verified', accountStatus };
      }
    }
    if (this.loseSubmitRace) return { kind: 'not_editable' };

    const path = filedAtCounter
      ? (['submitted', 'under_review', 'approved'] as const)
      : (['submitted'] as const);
    const landed = path[path.length - 1];
    if (!landed) throw new Error('A submission must name at least one status to move to.');

    const submitted: ApplicationRow = {
      ...current,
      status: landed,
      submittedAt: new Date(),
      updatedAt: new Date(),
      // Same reset the real UPDATE performs: a submission opens a new round, so the previous
      // decision's verdicts, remark and reviewer stop describing the current row. A request the
      // office sent opens no round, so its three verdicts say what an approval writes them.
      photoReviewStatus: filedAtCounter ? 'approved' : 'pending',
      signatureReviewStatus: filedAtCounter ? 'approved' : 'pending',
      infoReviewStatus: filedAtCounter ? 'approved' : 'pending',
      decisionReason: null,
      reviewedBy: filedAtCounter ? actor.userId : null,
    };
    this.rows[index] = submitted;

    // The real method writes both in one transaction; the fake keeps that pairing visible by
    // recording the transition next to the row it describes - one row per step, as the review
    // screen's two-step path does.
    let from = current.status;
    for (const to of path) {
      this.history.append({
        applicationId,
        fromStatus: from,
        toStatus: to,
        changedBy: actor.userId,
        changedByRole: actor.role,
        reason: null,
      });
      from = to;
    }

    return { kind: 'submitted', application: submitted };
  }

  async accountStatusOf(studentId: string): Promise<StudentAccountStatus | null> {
    return this.verdictFor(studentId);
  }

  async recordDecision(decision: RecordedDecision): Promise<ApplicationRow | null> {
    const index = this.rows.findIndex((row) => row.id === decision.applicationId);
    const current = this.rows[index];

    // Same guard the transaction's row lock gives: the decision was made about a status the
    // row may no longer hold - including the case where the row is in Recently Deleted, which is a
    // status nobody decided and the real locked read also refuses.
    if (
      !current ||
      this.deletions.has(decision.applicationId) ||
      current.status !== decision.fromStatus ||
      this.loseDecisionRace
    ) {
      return null;
    }

    const landed = decision.path[decision.path.length - 1];
    if (!landed) throw new Error('A decision must name at least one status to move to.');

    // A verdict the administrator did not type keeps its current value, which is what the
    // real UPDATE does with its omitted columns.
    const updated: ApplicationRow = {
      ...current,
      status: landed,
      reviewedBy: decision.decidedBy.userId,
      decisionReason: decision.reason,
      photoReviewStatus: decision.items.photo ?? current.photoReviewStatus,
      signatureReviewStatus: decision.items.signature ?? current.signatureReviewStatus,
      infoReviewStatus: decision.items.info ?? current.infoReviewStatus,
      updatedAt: new Date(),
    };
    this.rows[index] = updated;

    let from = decision.fromStatus;
    for (const to of decision.path) {
      this.history.append({
        applicationId: decision.applicationId,
        fromStatus: from,
        toStatus: to,
        changedBy: decision.decidedBy.userId,
        changedByRole: decision.decidedBy.role,
        reason: to === landed ? decision.reason : null,
      });
      from = to;
    }

    return updated;
  }

  async markDeletion(applicationId: string, actorUserId: string): Promise<DeletionOutcome> {
    if (!this.rows.some((row) => row.id === applicationId)) return 'missing';
    if (this.deletions.has(applicationId)) return 'already_deleted';

    this.deletions.set(applicationId, {
      deletedAt: new Date(),
      deletedBy: actorUserId,
    });
    return 'deleted';
  }

  async markRestoration(applicationId: string): Promise<DeletionOutcome> {
    if (!this.rows.some((row) => row.id === applicationId)) return 'missing';
    if (!this.deletions.has(applicationId)) return 'not_deleted';

    this.deletions.delete(applicationId);
    return 'restored';
  }

  async listDeleted({
    limit,
    offset,
  }: {
    limit: number;
    offset: number;
  }): Promise<DeletedListResult> {
    const entries = [...this.deletions.entries()]
      .sort((a, b) => b[1].deletedAt.getTime() - a[1].deletedAt.getTime())
      .slice(offset, offset + limit);

    const items: DeletedRequestRow[] = [];
    for (const [applicationId, deletion] of entries) {
      const row = this.rows.find((candidate) => candidate.id === applicationId);
      if (!row) continue;

      const student = await this.students.findById(row.studentId);
      items.push({
        applicationId: row.id,
        applicationNumber: row.applicationNumber,
        studentId: row.studentId,
        studentNumber: student?.studentNumber ?? '',
        fullName: row.fullName,
        status: row.status,
        submittedAt: row.submittedAt,
        deletedAt: deletion.deletedAt,
        deletedByFullName: deletion.deletedBy
          ? (this.adminNames.get(deletion.deletedBy) ?? null)
          : null,
        hasCard: this.cardOf.has(applicationId),
        hasSuccessor: this.cardOf.get(applicationId) === 'superseded',
        hasOpenReplacement: this.openReplacementOf.has(applicationId),
      });
    }

    return {
      items,
      total: this.deletions.size,
    };
  }

  /**
   * The purge, as the transaction performs it: refuse on either surviving RESTRICT, then drop the row,
   * its decisions, its card and the keys whose document rows went with it by cascade.
   *
   * The refusals come from `id_records.replaced_from_record_id` and `replacement_requests.status =
   * 'open'` in the real query, which is why they are supplied through the hooks rather than earned. What
   * no fake can show is the trigger: that a `DELETE` on the history, the print log or the card is refused
   * for every statement except the one holding the purge ticket is a PostgreSQL rule, and the integration
   * suite proves it.
   */
  async purge(applicationId: string): Promise<PurgeOutcome> {
    const row = this.rows.find((candidate) => candidate.id === applicationId);
    if (!row) return { kind: 'missing' } satisfies PurgeOutcome;
    if (!this.deletions.has(applicationId)) return { kind: 'not_deleted' } satisfies PurgeOutcome;

    const card = this.cardOf.get(applicationId);
    if (card === 'superseded') return { kind: 'has_successor' } satisfies PurgeOutcome;
    if (this.openReplacementOf.has(applicationId)) {
      return { kind: 'has_open_replacement' } satisfies PurgeOutcome;
    }

    const storageKeys = this.storedKeys.get(applicationId) ?? [];

    const index = this.rows.findIndex((candidate) => candidate.id === applicationId);
    if (index !== -1) void this.rows.splice(index, 1);
    this.deletions.delete(applicationId);
    this.cardOf.delete(applicationId);
    this.storedKeys.delete(applicationId);
    this.history.removeFor(applicationId);

    return {
      kind: 'purged',
      applicationNumber: row.applicationNumber,
      storageKeys,
      cardErased: card === 'issued',
    } satisfies PurgeOutcome;
  }

  /** Test hook: move a row into a state no student action can reach, e.g. `approved`. */
  setStatus(
    applicationId: string,
    status: ApplicationStatus,
    judged?: { readonly reviewedBy: string; readonly decisionReason: string | null },
  ): void {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    if (index !== -1 && this.rows[index]) {
      this.rows[index] = {
        ...this.rows[index]!,
        status,
        ...(judged ? { reviewedBy: judged.reviewedBy, decisionReason: judged.decisionReason } : {}),
      };
    }
  }

  /**
   * Test hook: overwrite columns `setStatus` does not touch - `student_id` and `type` in
   * particular - as a writer outside this system would.
   *
   * The routes only ever write the row of the student they are acting for, and Stage A only ever
   * creates a `replacement` application, so the ways a row can contradict the ledger that names it
   * are reachable here and nowhere else.
   */
  edit(applicationId: string, patch: Partial<ApplicationRow>): void {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    if (index !== -1 && this.rows[index]) {
      this.rows[index] = { ...this.rows[index]!, ...patch };
    }
  }
}
