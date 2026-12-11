import { z } from 'zod';

import { phoneSchema } from './identifiers.js';

/**
 * The emergency contact held on a student's account.
 *
 * Three values: who to call if the student cannot be reached, how that person is related to them,
 * and the number to ring. They live on the account rather than on an application for the same
 * reason the roster does - the office has to be able to reach somebody about a student before that
 * student has asked for anything. What an application carries is a pointer at the account's current
 * value, not a copy of it, so the contact read off an old request is the number the student last
 * corrected rather than the one that was true when the form was filled.
 *
 * It is worth naming what does *not* read it: the printed card renders the frozen snapshot, so
 * these three are on the office's screens and not on the plastic. Anything that later puts them on
 * the card should read them from here, not from a copy the submit wrote.
 *
 * The relation is free text, not a list. The school has not said which words it accepts, and a
 * dropdown would decide that question by default - it would refuse `Ate` or `Lola` for no reason
 * anybody can cite. What it does have to be is short, because it was specified as one line.
 *
 * The ceilings and the three field rules are declared here rather than inside any one request
 * schema, because two requests now carry this contact: registration, where it is asked for, and
 * `PATCH /students/:studentId/emergency-contact`, where it is corrected. A second literal in either
 * would be a second rule free to drift from the first.
 */

/**
 * The two text ceilings, in the shape a form reads them.
 *
 * Mirrors `APPLICATION_TEXT_LIMITS` on purpose: the counter under a box and the sentence the API
 * refuses with are both built from these numbers, so neither can drift from the other.
 */
export const EMERGENCY_CONTACT_TEXT_LIMITS = {
  /** The person to call. Same ceiling as the student's own name fields. */
  name: 80,
  /** How they are related - `Mother`, `Guardian`, `Older sister`. */
  relation: 40,
} as const;

export type EmergencyContactTextField = keyof typeof EMERGENCY_CONTACT_TEXT_LIMITS;

export function emergencyContactLimitMessage(field: EmergencyContactTextField): string {
  return `Keep this to ${EMERGENCY_CONTACT_TEXT_LIMITS[field]} characters or fewer.`;
}

/**
 * The two text parts, as the API sees them.
 *
 * Trimmed, then required, then capped - the same three sentences registration used before this
 * file held them, kept word-for-word so an existing refusal does not change its wording because
 * the rule moved. `students_emergency_contact_coherent` accepts all three or none, so in the
 * request these are one field split into three boxes: a body that answers two of them is refused,
 * and the frontend refuses it before sending.
 *
 * The number takes `phoneSchema`, the same rule as the student's own contact number, rather than a
 * looser one: a number the printer cannot dial is not an emergency contact, and two formats for the
 * same kind of value is how one of them ends up wrong.
 */
const contactField = (label: string, limit: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required.`)
    .max(limit, `${label} must be ${limit} characters or fewer.`);

export const emergencyContactNameSchema = contactField(
  'Emergency contact name',
  EMERGENCY_CONTACT_TEXT_LIMITS.name,
);

export const emergencyContactRelationSchema = contactField(
  'Relationship to you',
  EMERGENCY_CONTACT_TEXT_LIMITS.relation,
);

export const emergencyContactNumberSchema = phoneSchema;

/**
 * One object, because three nullable columns that arrive separately are three chances to store
 * half a contact. A caller either names who to call, how, and on what number, or says nothing.
 */
export type EmergencyContactInput = {
  readonly name: string;
  readonly relation: string;
  readonly number: string;
};

export type EmergencyContact = EmergencyContactInput | null;
