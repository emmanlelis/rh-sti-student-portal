import type { WireStudentRecord } from '../accounts/types';
import { formatEmergencyContact } from '../applications/emergency-contact-form';
import { formatStatusLabel } from '../../lib/status-presentation';

/**
 * The part of the student's record that the student cannot write.
 *
 * Every other fact on the roster row is an input on the profile page, so what is left here is what
 * the school owns outright: the number the registrar matched this account to, the contact that is
 * corrected on the application form, and the verdict the office gave the login. A value the student
 * cannot change is shown as text precisely so that it does not look like a box they forgot to fill.
 *
 * A blank is written as a sentence rather than left empty. An empty box reads as a page that failed
 * to load, and the honest answer here is that the school simply does not hold that fact yet.
 */

export type InfoRow = {
  readonly label: string;
  readonly value: string;
};

const NOT_ON_FILE = 'Not on file';

export function infoRow(label: string, value: string | null | undefined): InfoRow {
  return { label, value: value && value.trim().length > 0 ? value : NOT_ON_FILE };
}

export function officeRows(record: WireStudentRecord): readonly InfoRow[] {
  return [
    infoRow('Student number', record.studentNumber),
    infoRow('Emergency contact', formatEmergencyContact(record.emergencyContact)),
    infoRow('Account status', record.account ? formatStatusLabel(record.account.status) : null),
  ];
}
