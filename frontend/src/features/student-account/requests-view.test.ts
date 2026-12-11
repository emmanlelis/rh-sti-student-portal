import { describe, expect, it } from 'vitest';

import type { WireApplication } from '../applications/types';
import { formatDateTime } from '../../lib/status-presentation';

import {
  partitionRequests,
  requestDateLabel,
  requestOverviewRows,
  requestTypeLabel,
} from './requests-view';

/**
 * Which request is which, and what one line of it says.
 *
 * The page is a list of these rows, so the two mistakes a student would pay for are decided here:
 * putting an unsent form among the ones the office has, and describing the snapshot the request wrote
 * down as though it were the record. Both are arithmetic over fields the API already answered with,
 * which is what the applications integration suite proves is on the wire.
 */

function application(overrides: Partial<WireApplication> = {}): WireApplication {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationNumber: 'APP-2026-0041',
    status: 'submitted',
    type: 'new',
    source: 'student',
    submittedAt: '2026-06-10T09:00:00',
    createdAt: '2026-06-01T09:00:00',
    isEditable: false,
    information: {
      fullName: 'Dana Lacsamana Ocampo',
      studentNumber: '2026-90403',
      grade: '12',
      section: 'Mabini',
      track: 'Academic Track',
      cluster: 'Science, Technology, Engineering, and Mathematics (STEM)',
      address: 'Brgy. Alungon, Bacolod City',
      contactNumber: '+63 917 555 0142',
    },
    emergencyContact: { name: 'Rosa Ocampo', relation: 'Mother', number: '+63 917 555 0143' },
    documents: { photo: null, signature: null, affidavit: null },
    readiness: { canSubmit: true, missing: [] },
    review: { photo: 'pending', signature: 'pending', info: 'pending', reason: null },
    ...overrides,
  };
}

function valueOf(rows: readonly { label: string; value: string }[], label: string): string {
  const row = rows.find((candidate) => candidate.label === label);
  if (!row) throw new Error(`No row labelled "${label}".`);
  return row.value;
}

describe('the requests a student has made', () => {
  it('keeps the unsent ones away from the ones the office holds', () => {
    const sent = application({ id: 'a', status: 'approved' });
    const draft = application({ id: 'b', status: 'draft' });
    const correction = application({ id: 'c', status: 'needs_correction' });

    const groups = partitionRequests([sent, draft, correction]);

    expect(groups.submitted.map((row) => row.id)).toEqual(['a', 'c']);
    expect(groups.drafts.map((row) => row.id)).toEqual(['b']);
  });

  it('keeps the newest first order the API answers in', () => {
    // The ids name the position the row arrived at, not how old it is: the page must not sort the
    // list again and disagree with the read the application form uses for the same rows.
    const groups = partitionRequests([
      application({ id: 'first' }),
      application({ id: 'second', status: 'draft' }),
      application({ id: 'third', status: 'rejected' }),
      application({ id: 'fourth', status: 'under_review' }),
    ]);

    expect(groups.submitted.map((row) => row.id)).toEqual(['first', 'third', 'fourth']);
  });

  it('says what the student called the request, not what the column is named', () => {
    expect(requestTypeLabel('new')).toBe('First ID');
    expect(requestTypeLabel('replacement')).toBe('Replacement card');
  });

  it('dates a sent request by the send and a draft by the start', () => {
    const sent = application({ submittedAt: '2026-06-10T09:00:00' });
    const draft = application({
      status: 'draft',
      submittedAt: null,
      createdAt: '2026-06-01T09:00:00',
    });

    expect(requestDateLabel(sent)).toBe(`Submitted ${formatDateTime('2026-06-10T09:00:00')}`);
    expect(requestDateLabel(draft)).toBe(`Started ${formatDateTime('2026-06-01T09:00:00')}`);
  });
});

describe('the overview of one request', () => {
  it('reads the snapshot this request wrote down', () => {
    // Not the roster row: a card printed in March carries the programme the student chose in March,
    // and a page that showed today's record beside it would be explaining a card the student is not
    // holding. The record is the profile page's job.
    const rows = requestOverviewRows(application());

    expect(rows.map((row) => row.label)).toEqual([
      'Grade',
      'Section',
      'Tracks',
      'Cluster',
      'Address',
      'Contact number',
    ]);
    expect(valueOf(rows, 'Grade')).toBe('12');
    expect(valueOf(rows, 'Cluster')).toContain('(STEM)');
  });

  it('leaves a field the student never filled visibly empty', () => {
    const rows = requestOverviewRows(
      application({
        information: {
          fullName: 'Dana Ocampo',
          studentNumber: '2026-90403',
          grade: null,
          section: null,
          track: null,
          cluster: null,
          address: null,
          contactNumber: null,
        },
      }),
    );

    expect(rows.every((row) => row.value === 'Not on file')).toBe(true);
  });
});
