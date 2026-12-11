import { formatDateTime } from '../../lib/status-presentation';
import { infoRow, type InfoRow } from '../student-account/profile-view';
import type { WireStudentRecord } from './types';

/**
 * The answers one sign-up gave, in the order the student typed them.
 *
 * The roster list keeps its rows short on purpose - a name, a number, an email - and everything else
 * the form asked for lives on the record behind it. This is the list the office reads before it
 * decides, so it holds exactly what the student supplied and nothing the school rather than the
 * student attests to: no course and no emergency contact. And never a password, which the
 * form asked for twice and the API never stores in a readable column anyway.
 *
 * The picture is not a row either - a text grid is the wrong place for it - but it is on the same
 * window, beside the heading, since 2026-11-30.
 *
 * A blank is a sentence, not an empty cell, because a missing address and a screen that failed to
 * load must not look the same to whoever is deciding whether to let this person order a card.
 */
export function registrationRows(
  record: WireStudentRecord,
  loginEmail: string | null,
): readonly InfoRow[] {
  return [
    infoRow('First name', record.firstName),
    infoRow('Middle name', record.middleName),
    infoRow('Last name', record.lastName),
    infoRow('Student number', record.studentNumber),
    infoRow('Date of birth', record.dateOfBirth),
    infoRow('Address', record.address),
    infoRow('Contact number', record.contactNumber),
    // The address they sign in with, which the record does not hold: `schoolEmail` is the
    // correspondence address the school issues, and a roster row imported without either is honest
    // about that rather than guessing one from the login.
    infoRow('Email address', loginEmail),
    infoRow('Registered', formatDateTime(record.createdAt)),
  ];
}
