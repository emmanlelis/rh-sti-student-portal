import { describe, expect, it } from 'vitest';

import type { WireStudentRecord } from '../accounts/types';

import { infoRow, officeRows } from './profile-view';

/**
 * The rows behind the "held by the office" panel.
 *
 * Three of them, and the reason there are only three is the reason this file exists: everything else
 * the student reads on the profile page is an input now, so a row here is a fact the student cannot
 * move. Which ones those are used to be a matter of taste in the page; written down, a fourth box that
 * quietly stops being editable has to be argued for here first.
 *
 * The screen itself is a `<dl>` over these rows, so the thing a student would notice as wrong - a blank
 * where the school simply holds nothing - is decided here, where it can be read. The read behind the
 * row is the API's, and the integration suite already proves what `GET /students/:studentId` answers.
 */

function record(overrides: Partial<WireStudentRecord> = {}): WireStudentRecord {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    studentNumber: '2026-90403',
    firstName: 'Dana',
    middleName: 'Lacsamana',
    lastName: 'Ocampo',
    course: 'BS Information Technology',
    gradeLevel: null,
    yearLevel: '3',
    address: 'Brgy. Alungon, Bacolod City',
    contactNumber: '+63 917 555 0142',
    emergencyContact: { name: 'Rosa Ocampo', relation: 'Mother', number: '+63 917 555 0143' },
    schoolEmail: 'd.ocampo@rh-sti.example',
    dateOfBirth: null,
    sex: null,
    profilePhoto: null,
    createdAt: '2026-06-01T09:00:00',
    account: { id: '44444444-4444-4444-8444-444444444444', status: 'verified', verifiedAt: null },
    ...overrides,
  };
}

function valueOf(rows: readonly { label: string; value: string }[], label: string): string {
  const row = rows.find((candidate) => candidate.label === label);
  if (!row) throw new Error(`No row labelled "${label}".`);
  return row.value;
}

describe('the rows the student cannot write', () => {
  it('holds exactly the three the office owns', () => {
    expect(officeRows(record()).map((row) => row.label)).toEqual([
      'Student number',
      'Emergency contact',
      'Account status',
    ]);
  });

  it('leaves the editable facts out of the panel', () => {
    // A name that appears twice on one screen - once as a box and once as a row beside it - is a name
    // the student cannot tell which of the two the save writes. Nothing the form above submits may be
    // restated down here.
    const labels = officeRows(record()).map((row) => row.label);

    for (const kept of [
      'Full name',
      'First name',
      'Email',
      'Course / programme',
      'Year level',
      'Address',
      'Contact number',
    ])
      expect(labels).not.toContain(kept);
  });

  it('carries the roster answers across as the record holds them', () => {
    const rows = officeRows(record());

    expect(valueOf(rows, 'Student number')).toBe('2026-90403');
    expect(valueOf(rows, 'Emergency contact')).toBe('Rosa Ocampo (Mother) +63 917 555 0143');
    expect(valueOf(rows, 'Account status')).toBe('Verified');
  });

  it('writes a sentence where the school holds nothing', () => {
    // An import can leave a column empty for years, and a student who reads an empty box cannot tell
    // that from a page that failed to fill in.
    const rows = officeRows(record({ emergencyContact: null, account: null }));

    expect(valueOf(rows, 'Emergency contact')).toBe('Not on file');
    expect(valueOf(rows, 'Account status')).toBe('Not on file');
  });

  it('shows the verdict the office gave, in the words the rest of the system uses', () => {
    expect(
      valueOf(
        officeRows(record({ account: { id: 'a', status: 'pending', verifiedAt: null } })),
        'Account status',
      ),
    ).toBe('Pending');
    expect(
      valueOf(
        officeRows(record({ account: { id: 'a', status: 'rejected', verifiedAt: null } })),
        'Account status',
      ),
    ).toBe('Rejected');
  });
});

describe('a single row', () => {
  it('treats an absent value and a blank one alike', () => {
    expect(infoRow('Address', null)).toEqual({ label: 'Address', value: 'Not on file' });
    expect(infoRow('Address', '')).toEqual({ label: 'Address', value: 'Not on file' });
    expect(infoRow('Address', '   ')).toEqual({ label: 'Address', value: 'Not on file' });
    expect(infoRow('Address', 'Brgy. Alungon')).toEqual({
      label: 'Address',
      value: 'Brgy. Alungon',
    });
  });
});
