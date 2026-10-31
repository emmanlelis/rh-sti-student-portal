import { randomUUID } from 'node:crypto';
import type { ApplicationStatus } from '@rh-sti/shared';

import {
  type ApplicationInformationPatch,
  type ApplicationListFilter,
  type ApplicationListResult,
  type ApplicationsRepository,
  type ApplicationRow,
  type NewApplicationInput,
} from '../../src/modules/applications/repository.js';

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

  private sequence = 0;

  /** Test hook: the UPDATE matches zero rows, as it would if another request won. */
  loseSubmitRace = false;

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

  async markSubmitted(applicationId: string): Promise<ApplicationRow | null> {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    const current = this.rows[index];
    if (!current || !FakeApplicationsRepository.isEditable(current.status)) return null;
    if (this.loseSubmitRace) return null;

    const submitted: ApplicationRow = {
      ...current,
      status: 'submitted',
      submittedAt: new Date(),
      updatedAt: new Date(),
    };
    this.rows[index] = submitted;
    return submitted;
  }

  /** Test hook: move a row into a state no student action can reach, e.g. `approved`. */
  setStatus(applicationId: string, status: ApplicationStatus): void {
    const index = this.rows.findIndex((row) => row.id === applicationId);
    if (index !== -1 && this.rows[index]) {
      this.rows[index] = { ...this.rows[index]!, status };
    }
  }
}
