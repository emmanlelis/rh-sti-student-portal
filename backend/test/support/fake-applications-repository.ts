import { randomUUID } from 'node:crypto';
import type { ApplicationStatus } from '@rh-sti/shared';

import {
  type ApplicationInformationPatch,
  type ApplicationListFilter,
  type ApplicationListResult,
  type ApplicationsRepository,
  type ApplicationRow,
  type NewApplicationInput,
  type RecordedDecision,
  type TransitionActor,
} from '../../src/modules/applications/repository.js';
import { FakeStatusHistoryRepository } from './fake-status-history.js';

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
 */
export class FakeApplicationsRepository implements ApplicationsRepository {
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

  add(overrides: Partial<ApplicationRow> & { studentId: string }): ApplicationRow {
    this.sequence += 1;
    const row: ApplicationRow = {
      id: randomUUID(),
      applicationNumber: `APP-2026-${String(this.sequence).padStart(6, '0')}`,
      type: 'new',
      status: 'draft',
      fullName: 'Test Student',
      course: null,
      yearLevel: null,
      address: null,
      contactNumber: null,
      schoolEmail: null,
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

  async findById(applicationId: string): Promise<ApplicationRow | null> {
    return this.rows.find((row) => row.id === applicationId) ?? null;
  }

  async findEditableByStudent(studentId: string): Promise<ApplicationRow | null> {
    const editable = this.rows
      .filter(
        (row) => row.studentId === studentId && FakeApplicationsRepository.isEditable(row.status),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return editable[0] ?? null;
  }

  async list({ studentId, limit, offset }: ApplicationListFilter): Promise<ApplicationListResult> {
    const filtered = this.rows
      .filter((row) => !studentId || row.studentId === studentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }

  async create(input: NewApplicationInput): Promise<ApplicationRow> {
    return this.add({
      studentId: input.studentId,
      fullName: input.fullName,
      course: input.course ?? null,
      yearLevel: input.yearLevel ?? null,
      address: input.address ?? null,
      contactNumber: input.contactNumber ?? null,
      schoolEmail: input.schoolEmail ?? null,
    });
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
      course: patch.course === undefined ? current.course : (patch.course ?? null),
      yearLevel: patch.yearLevel === undefined ? current.yearLevel : (patch.yearLevel ?? null),
      address: patch.address === undefined ? current.address : (patch.address ?? null),
      contactNumber:
        patch.contactNumber === undefined ? current.contactNumber : (patch.contactNumber ?? null),
      schoolEmail:
        patch.schoolEmail === undefined ? current.schoolEmail : (patch.schoolEmail ?? null),
      updatedAt: new Date(),
    };
    this.rows[index] = updated;
    return updated;
  }

  async markSubmitted(
    applicationId: string,
    actor: TransitionActor,
  ): Promise<ApplicationRow | null> {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    const current = this.rows[index];
    if (!current || !FakeApplicationsRepository.isEditable(current.status)) return null;
    if (this.loseSubmitRace) return null;

    const submitted: ApplicationRow = {
      ...current,
      status: 'submitted',
      submittedAt: new Date(),
      updatedAt: new Date(),
      // Same reset the real UPDATE performs: a submission opens a new round, so the previous
      // decision's verdicts, remark and reviewer stop describing the current row.
      photoReviewStatus: 'pending',
      signatureReviewStatus: 'pending',
      infoReviewStatus: 'pending',
      decisionReason: null,
      reviewedBy: null,
    };
    this.rows[index] = submitted;

    // The real method writes both in one transaction; the fake keeps that pairing visible by
    // recording the transition next to the row it describes.
    this.history.append({
      applicationId,
      fromStatus: current.status,
      toStatus: 'submitted',
      changedBy: actor.userId,
      changedByRole: actor.role,
      reason: null,
    });

    return submitted;
  }

  async recordDecision(decision: RecordedDecision): Promise<ApplicationRow | null> {
    const index = this.rows.findIndex((row) => row.id === decision.applicationId);
    const current = this.rows[index];

    // Same guard the transaction's row lock gives: the decision was made about a status the
    // row may no longer hold.
    if (!current || current.status !== decision.fromStatus || this.loseDecisionRace) return null;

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

  /** Test hook: move a row into a state no student action can reach, e.g. `approved`. */
  setStatus(applicationId: string, status: ApplicationStatus): void {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    if (index !== -1 && this.rows[index]) {
      this.rows[index] = { ...this.rows[index]!, status };
    }
  }
}
