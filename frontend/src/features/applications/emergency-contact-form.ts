import {
  CONTACT_NUMBER_MESSAGE,
  EMERGENCY_CONTACT_TEXT_LIMITS,
  emergencyContactLimitMessage,
  isContactNumberFormat,
  type EmergencyContact,
  type EmergencyContactTextField,
} from '@rh-sti/shared';

/**
 * The emergency contact, corrected from inside an application.
 *
 * The same pure-function treatment the application's own five fields get, for the same reason: the
 * rules below decide when a student may press Save and when the review step may be reached, and a
 * rule that exists only inside a component can only be checked by clicking.
 *
 * This contact does not belong to the application. It belongs to the account, and the form is a
 * doorway to it - which is why the values here travel to `PATCH /students/:id/emergency-contact`
 * and not to `PATCH /applications/:id`, and why saving a draft neither writes nor loses them.
 *
 * The three boxes used to be answered once, at sign-up, and the application page borrowed that list.
 * Sign-up does not ask about anybody to call any more, so the description of the boxes - labels,
 * hints, ceilings - lives here, next to the only form that renders them.
 */

export type EmergencyContactField =
  'emergencyContactName' | 'emergencyContactRelation' | 'emergencyContactNumber';

/**
 * One row per input, in the order a student reads them.
 *
 * `limit` doubles as the character counter under the box. There is no `required` flag: whether a
 * blank box is an error is a question about its siblings, and `validateEmergencyContact` below is
 * the only place allowed to answer it.
 */
export type EmergencyContactFieldSpec = {
  readonly field: EmergencyContactField;
  readonly label: string;
  readonly type: 'text' | 'tel';
  readonly autoComplete: string;
  readonly limit?: number;
  readonly hint?: string;
  readonly placeholder?: string;
};

/** Which box each shared ceiling governs. The number is checked as a number, not a text. */
export const EMERGENCY_CONTACT_TEXT_FIELDS: Partial<
  Record<EmergencyContactField, EmergencyContactTextField>
> = {
  emergencyContactName: 'name',
  emergencyContactRelation: 'relation',
};

export const EMERGENCY_CONTACT_FIELDS: readonly EmergencyContactFieldSpec[] = [
  {
    field: 'emergencyContactName',
    label: 'Emergency contact name',
    type: 'text',
    autoComplete: 'off',
    limit: EMERGENCY_CONTACT_TEXT_LIMITS.name,
    hint: 'Who we call if you cannot be reached.',
  },
  {
    field: 'emergencyContactRelation',
    label: 'Relationship to you',
    type: 'text',
    autoComplete: 'off',
    limit: EMERGENCY_CONTACT_TEXT_LIMITS.relation,
    placeholder: 'For example Mother or Guardian.',
  },
  {
    field: 'emergencyContactNumber',
    label: 'Emergency contact number',
    type: 'tel',
    autoComplete: 'off',
    placeholder: '+63 917 555 0123',
    hint: 'A number somebody will answer.',
  },
];

/** Strings, not `string | null`: an empty input is an empty string, and that is what `value` holds. */
export type EmergencyContactValues = Record<EmergencyContactField, string>;

export type EmergencyContactErrors = Partial<Record<EmergencyContactField, string>>;

export function emptyEmergencyContact(): EmergencyContactValues {
  const values = {} as EmergencyContactValues;
  for (const spec of EMERGENCY_CONTACT_FIELDS) values[spec.field] = '';
  return values;
}

/** The account's current answer, as form values. A contact that was never recorded is three blanks. */
export function emergencyContactFromAccount(
  contact: EmergencyContact | undefined,
): EmergencyContactValues {
  return contact
    ? {
        emergencyContactName: contact.name,
        emergencyContactRelation: contact.relation,
        emergencyContactNumber: contact.number,
      }
    : emptyEmergencyContact();
}

/** Trimmed in place: the API trims too, so the counter under a box and the request agree. */
export function normalizeEmergencyContact(values: EmergencyContactValues): EmergencyContactValues {
  return {
    emergencyContactName: values.emergencyContactName.trim(),
    emergencyContactRelation: values.emergencyContactRelation.trim(),
    emergencyContactNumber: values.emergencyContactNumber.trim(),
  };
}

/**
 * Every problem with the typed contact, per box.
 *
 * The empty boxes are only blamed when a sibling has something in it. A contact nobody has typed
 * yet - an account opened before the field existed, left alone on this page - is three blanks that
 * ask for nothing, and the Save control is shut because there is nothing to send. The moment one box
 * is filled the other two are required, because the request replaces the whole contact and cannot
 * say what a part of one means.
 *
 * The ceilings and the phone shape come from the shared rules, so this refuses what the API refuses
 * and with the API's own sentence.
 */
export function validateEmergencyContact(values: EmergencyContactValues): EmergencyContactErrors {
  const trimmed = normalizeEmergencyContact(values);
  const errors: EmergencyContactErrors = {};
  const anyTyped = Object.values(trimmed).some((value) => value.length > 0);

  for (const spec of EMERGENCY_CONTACT_FIELDS) {
    const value = trimmed[spec.field];

    if (value.length === 0) {
      if (anyTyped) errors[spec.field] = `${spec.label} is required.`;
      continue;
    }

    const ceiling = EMERGENCY_CONTACT_TEXT_FIELDS[spec.field];
    if (ceiling) {
      if (value.length > EMERGENCY_CONTACT_TEXT_LIMITS[ceiling]) {
        errors[spec.field] = emergencyContactLimitMessage(ceiling);
      }
      continue;
    }
    if (!isContactNumberFormat(value)) errors[spec.field] = CONTACT_NUMBER_MESSAGE;
  }

  return errors;
}

/**
 * The body for the PATCH, or `null` when the boxes still say what the account says.
 *
 * Compared trimmed on both sides, so a student who typed a name and then deleted it is not sent a
 * request that would rewrite the same three values.
 */
export function buildEmergencyContactPatch(
  values: EmergencyContactValues,
  baseline: EmergencyContactValues,
): EmergencyContactValues | null {
  const current = normalizeEmergencyContact(values);
  const saved = normalizeEmergencyContact(baseline);

  for (const spec of EMERGENCY_CONTACT_FIELDS) {
    if (current[spec.field] !== saved[spec.field]) return current;
  }

  return null;
}

/**
 * The contact as one line, for a screen that shows it rather than edits it.
 *
 * The relation sits between the two because that is the question a reader is asking when they look
 * at the line: who is this person. `''` is what an account with nothing recorded gives back, and the
 * screens decide whether to print a dash or a warning - this function is not allowed to invent a
 * contact for a student who never named one.
 */
export function formatEmergencyContact(contact: EmergencyContact): string {
  if (!contact) return '';

  return `${contact.name} (${contact.relation}) ${contact.number}`;
}
