/**
 * Application completeness gate (requirements section 5).
 *
 * "The system should identify missing Photo / Signature / Student information
 * before allowing the application to proceed." Both the API guard and the student
 * form render this result, so the rule lives once, here.
 */

export const MISSING_ITEM_CODES = ['student_information', 'photograph', 'signature'] as const;

export type MissingItemCode = (typeof MISSING_ITEM_CODES)[number];

export type ApplicationReadinessInput = {
  readonly hasStudentNumber: boolean;
  readonly hasFullName: boolean;
  readonly hasCourseAndYear: boolean;
  readonly hasAddress: boolean;
  readonly hasContactNumber: boolean;
  readonly hasSchoolEmail: boolean;
  readonly hasPhotograph: boolean;
  readonly hasSignature: boolean;
};

export type ApplicationReadiness = {
  readonly canSubmit: boolean;
  readonly missing: readonly MissingItemCode[];
};

const REQUIRED_INFORMATION_FIELDS: readonly (keyof ApplicationReadinessInput)[] = [
  'hasStudentNumber',
  'hasFullName',
  'hasCourseAndYear',
  'hasAddress',
  'hasContactNumber',
  'hasSchoolEmail',
];

export function computeApplicationReadiness(
  input: ApplicationReadinessInput,
): ApplicationReadiness {
  const missing: MissingItemCode[] = [];

  if (REQUIRED_INFORMATION_FIELDS.some((field) => input[field] === false)) {
    missing.push('student_information');
  }
  if (!input.hasPhotograph) missing.push('photograph');
  if (!input.hasSignature) missing.push('signature');

  return { canSubmit: missing.length === 0, missing };
}
