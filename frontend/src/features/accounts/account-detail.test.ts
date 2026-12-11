import { describe, expect, it } from 'vitest';

import type { WireStudentRecord } from './types';

import { registrationRows } from './account-detail';

/**
 * What the office reads before it decides.
 *
 * The list row carries a name, a number and an email, which is not enough to tell a real student from
 * a good guess at one, so the modal asks for the record behind the row and draws these. A test file
 * exists because the interesting property is negative: the nine rows are the nine boxes the sign-up
 * form had, and anything the student did not type there - the programme the registrar entered, the
 * contact a later phase added, the picture a desk cropped - belongs to a different decision and would
 * read as evidence about identity if it appeared beside Approve and Reject.
 *
 * The email is the one row that does not come from the record, and the shape of the arguments is the
 * only place that choice can be caught. `GET /students/:id` answers with the correspondence address
 * the school issues, which for most of these students is nothing at all; the login the modal is
 * judging sits on the list row, so passing the record alone would silently print "Not on file" over
 * the address this person signed up with.
 */

function record(overrides: Partial<WireStudentRecord> = {}): WireStudentRecord {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    studentNumber: '2026-90403',
    firstName: 'Dana',
    middleName: 'Lacsamana',
    lastName: 'Ocampo',
    course: 'BS Information Technology',
    gradeLevel: '11',
    yearLevel: '3',
    address: 'Brgy. Alungon, Bacolod City',
    contactNumber: '+63 917 555 0142',
    emergencyContact: { name: 'Rosa Ocampo', relation: 'Mother', number: '+63 917 555 0143' },
    schoolEmail: 'd.ocampo@rh-sti.example',
    dateOfBirth: '2005-11-02',
    sex: 'female',
    profilePhoto: null,
    createdAt: '2026-06-01T09:00:00',
    account: { id: '44444444-4444-4444-8444-444444444444', status: 'pending', verifiedAt: null },
    ...overrides,
  };
}

function valueOf(rows: readonly { label: string; value: string }[], label: string): string {
  const row = rows.find((candidate) => candidate.label === label);
  if (!row) throw new Error(`No row labelled "${label}".`);
  return row.value;
}

const LOGIN = 'd.ocampo@gmail.com';

describe('the sign-up answers', () => {
  it('draws the nine boxes the registration form had, in the order it had them', () => {
    expect(registrationRows(record(), LOGIN).map((row) => row.label)).toEqual([
      'First name',
      'Middle name',
      'Last name',
      'Student number',
      'Date of birth',
      'Address',
      'Contact number',
      'Email address',
      'Registered',
    ]);
  });

  it('leaves out what the student did not type at sign-up', () => {
    // These arrive on the record because later phases put them there. Shown beside a decision about
    // who this is, a programme the office entered looks like something the student claimed.
    const rows = registrationRows(record(), LOGIN);

    for (const label of [
      'Course / programme',
      'Grade level',
      'Year level',
      'Emergency contact',
      'School email',
      'Sex',
      'Profile photo',
    ])
      expect(rows.map((row) => row.label)).not.toContain(label);
  });

  it('holds nothing that could be read back as a secret', () => {
    // The form asked for a password twice and this is the screen opened beside those answers.
    for (const row of registrationRows(record(), LOGIN)) {
      expect(row.label.toLowerCase()).not.toMatch(/pass|secret|token/);
      expect(row.value).not.toMatch(/pass|secret|token/i);
    }
  });

  it('carries the answers across as the record holds them', () => {
    const rows = registrationRows(record(), LOGIN);

    expect(valueOf(rows, 'First name')).toBe('Dana');
    expect(valueOf(rows, 'Middle name')).toBe('Lacsamana');
    expect(valueOf(rows, 'Last name')).toBe('Ocampo');
    expect(valueOf(rows, 'Student number')).toBe('2026-90403');
    expect(valueOf(rows, 'Address')).toBe('Brgy. Alungon, Bacolod City');
    expect(valueOf(rows, 'Contact number')).toBe('+63 917 555 0142');
  });

  it('prints the birthday as the day the student gave, not as a instant', () => {
    // The column is a date and the API answers 'YYYY-MM-DD'; a Date here would move the day by the
    // reader's offset and show a student a birthday they did not type.
    expect(valueOf(registrationRows(record(), LOGIN), 'Date of birth')).toBe('2005-11-02');
  });

  it('shows the login the modal was opened for, not the correspondence address', () => {
    expect(valueOf(registrationRows(record(), LOGIN), 'Email address')).toBe(LOGIN);
    expect(valueOf(registrationRows(record(), LOGIN), 'Email address')).not.toBe(
      'd.ocampo@rh-sti.example',
    );
  });

  it('names the absence instead of leaving a blank beside a decision', () => {
    // A student imported from the roster before the form asked for these has an empty column, and the
    // office has to be able to tell that apart from a window that never finished loading.
    const rows = registrationRows(
      record({ middleName: null, address: null, contactNumber: null, dateOfBirth: null }),
      null,
    );

    expect(valueOf(rows, 'Middle name')).toBe('Not on file');
    expect(valueOf(rows, 'Address')).toBe('Not on file');
    expect(valueOf(rows, 'Contact number')).toBe('Not on file');
    expect(valueOf(rows, 'Date of birth')).toBe('Not on file');
    expect(valueOf(rows, 'Email address')).toBe('Not on file');
  });

  it('formats when they registered rather than printing the wire string', () => {
    const value = valueOf(registrationRows(record(), LOGIN), 'Registered');

    expect(value).not.toBe('2026-06-01T09:00:00');
    expect(value).toContain('2026');
  });
});
