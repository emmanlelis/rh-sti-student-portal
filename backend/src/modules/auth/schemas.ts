import { z } from 'zod';
import {
  APPLICATION_TEXT_LIMITS,
  STUDENT_NUMBER_PATTERN,
  dateOfBirthSchema,
  emailSchema,
  passwordSchema,
  phoneSchema,
  studentNumberSchema,
} from '@rh-sti/shared';

import { normalizeTotpSecret } from './totp.js';

/**
 * Every accepted shape for the auth endpoints.
 *
 * Length limits are not decoration: the password is handed to argon2 and the name
 * fields reach a `text` column, so an unbounded string is an unbounded cost. 200
 * characters is far past any real password and well inside what a user can paste.
 * The password rule itself lives in `@rh-sti/shared` because the sign-up screen has to
 * promise the same thing the API will enforce.
 */

const nameField = (label: string) =>
  z.string().trim().min(1, `${label} is required.`).max(80, `${label} is too long.`);

const middleNameField = z
  .string()
  .trim()
  .max(80, 'Middle name is too long.')
  .optional()
  .transform((value) => (value ? value : null));

/**
 * The details a student adds to their name when they open their own account.
 *
 * They are written to `students`, whose columns for them already existed - this is a wider
 * contract, not a wider schema. The ceilings are the application form's, because the same
 * limit governs the same words there and a second literal here would be a second rule to keep
 * in sync. They are required: the point of asking at registration is that the ID office can
 * reach the student before their first application exists. Course and year level are not among
 * them - the student states those on the application the card is made from, and an account is not
 * a second copy of a programme that can go out of date. The emergency contact left the list for
 * the same reason: it belongs to the request that needs somebody to call, and to the record the
 * student corrects - see `20261114000001_student_emergency_contact.ts` for the columns it lives in.
 *
 * The date of birth is the exception to that reasoning. `students.date_of_birth` existed before any
 * form asked for it and nothing in this system wrote it - signing up is the only door onto the row -
 * so it is required here, and correctable afterwards on the profile through
 * `PATCH /students/:studentId/profile`.
 */
const profileField = (label: string, limit: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required.`)
    .max(limit, `${label} must be ${limit} characters or fewer.`);

/**
 * Both password-confirming schemas enforce the match server-side rather than trusting
 * the form, and neither trims: a leading space the user typed is part of their password.
 *
 * No emergency-contact field sits here. `POST /auth/register` opens an account, and an account on
 * its own has nothing to reach anybody about; the contact arrives with the application that needs it
 * and is corrected by `PATCH /students/:studentId/emergency-contact`, whose schema is in the
 * students module and shares the same three rules from `@rh-sti/shared`.
 */
export const registerStudentSchema = z
  .object({
    studentNumber: studentNumberSchema,
    firstName: nameField('First name'),
    middleName: middleNameField,
    lastName: nameField('Last name'),
    dateOfBirth: dateOfBirthSchema,
    address: profileField('Complete address', APPLICATION_TEXT_LIMITS.address),
    contactNumber: phoneSchema,
    email: emailSchema,
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((values) => values.password === values.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
  });

export type RegisterStudentForm = z.infer<typeof registerStudentSchema>;

/**
 * The credential half of the login form: an email address or a student number, in one field.
 *
 * One field because that is what the user sees - a single box holding whichever of the two they
 * remember. A value is a student number if and only if it matches `STUDENT_NUMBER_PATTERN`, and
 * no email address can match it, so the two lookups can never claim the same input. The normalised
 * result is one string; nothing downstream has to know which door it came through.
 */
const loginCredentialSchema = z
  .string()
  .trim()
  .min(1, 'Enter your email address or student ID number.')
  .max(320, 'That is too long to be an email address or a student number.')
  .transform((raw, ctx) => {
    if (STUDENT_NUMBER_PATTERN.test(raw)) return raw;

    const email = emailSchema.safeParse(raw);
    if (email.success) return email.data;

    ctx.addIssue({
      code: 'custom',
      message: 'Enter a valid email address or a student ID number, for example 2026-00001.',
    });
    return z.NEVER;
  });

/** The shape the service receives: one credential, plus the secret it has to match. */
export type LoginForm = {
  readonly credential: string;
  readonly password: string;
};

export const loginSchema = z
  .object({
    identifier: loginCredentialSchema.optional(),
    // `email` is still read so that every client written before student-number login keeps
    // signing in unchanged. It takes an address only - the number door is `identifier`'s.
    email: emailSchema.optional(),
    // Login does not re-check the composition rules: a password set elsewhere still has
    // to be verifiable, and rejecting on shape would publish the policy to attackers.
    password: z.string().min(1, 'Enter your password.').max(512, 'That password is too long.'),
  })
  .transform((form, ctx) => {
    // A caller that sends both keys gets the new one, always: the resolution has to be a rule,
    // not the order in which two optional properties happen to appear in the body.
    const credential = form.identifier ?? form.email;
    if (credential === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['identifier'],
        message: 'Enter your email address or student ID number.',
      });
      return z.NEVER;
    }

    return { credential, password: form.password } satisfies LoginForm;
  });

export const changePasswordSchema = z
  .object({
    currentPassword: z
      .string()
      .min(1, 'Enter your current password.')
      .max(512, 'That password is too long.'),
    newPassword: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((values) => values.newPassword === values.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
  });

export type ChangePasswordForm = z.infer<typeof changePasswordSchema>;

/**
 * The administrator's new secret, asked for without the old one.
 *
 * `changePasswordSchema` above verifies the current password because that form is open to anyone who
 * is signed in. This one sits behind an administrator's token and can only ever rewrite the login that
 * token belongs to, so the verification would prove nothing the role has not already proved. Ruled on
 * 2026-11-24, when the Admin accounts section was built: the office holds one administrator, and the
 * screen at the end of its menu has to settle that credential without somebody first remembering it.
 *
 * No `confirmPassword`, unlike the two schemas above - the same choice the student reset made, where
 * the second box exists on the desk and never on the wire.
 */
export const adminPasswordResetSchema = z.object({ password: passwordSchema });

export type AdminPasswordResetForm = z.infer<typeof adminPasswordResetSchema>;

/**
 * The six digits, as a string.
 *
 * A string because `012345` is a code and the number `12345` is not: a JSON number would drop the leading
 * zero and refuse a valid device about one time in ten. Exactly six, not "up to six" - an authenticator
 * that is showing five digits is showing something that is not this account's code, and a 7-digit value
 * would be accepted by a lenient check and then fail to match anything.
 *
 * Not trimmed: unlike a name field, whitespace here means the box was mis-filled, and folding it in would
 * be a second spelling of a code the device never printed.
 */
const totpCodeField = z
  .string()
  .regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app.');

/**
 * A key the API issued, read back.
 *
 * The value passes through `normalizeTotpSecret`, so an administrator who copies it out of the on-screen
 * QR with a stray space still gets it accepted; anything the RFC's alphabet cannot spell is refused here
 * rather than at the database, where a rejected row would say less about what went wrong.
 */
const totpSecretField = z.string().transform((raw, ctx) => {
  const secret = normalizeTotpSecret(raw);
  if (secret === null) {
    ctx.addIssue({
      code: 'custom',
      message: 'That authenticator key is not one this system issued.',
    });
    return z.NEVER;
  }
  return secret;
});

/** The second half of an administrator sign-in: the ticket the password bought, plus the digits. */
export const totpVerifySchema = z.object({
  // A JWT is three base64url segments; the ceiling is a generous frame around what this API signs,
  // so an oversized body is refused before the verifier is asked to look at it.
  challenge: z.string().min(20, 'Sign in again.').max(2048, 'Sign in again.'),
  code: totpCodeField,
});

export type TotpVerifyForm = z.infer<typeof totpVerifySchema>;

/**
 * The sentence a caller needs when the field is absent, too short, or not a string at all.
 *
 * Stated once and reused for every refusal of the field's *presence*, because the operator's next action is
 * identical in all three shapes: go to the server and get a grant.
 */
const ENROLLMENT_GRANT_REQUIRED_MESSAGE =
  'Run npm run db:grant-totp on the server and paste the enrollment grant.';

/**
 * The key, the code, and the grant that authorises the binding.
 *
 * All three are required because there is no pending state to store: `users_totp_binding_coherent` refuses a
 * secret with no confirmation timestamp, so the write that binds the device is the same write that proves the
 * device works, and a caller cannot bind a key it has not demonstrated. The grant is the third leg, minted by
 * `npm run db:grant-totp` on the server - see `modules/auth/enrollment-grant.ts` for why the session alone is
 * not enough to create a second factor.
 *
 * Its shape is checked here and its meaning nowhere else in this file: a JWT is three base64url segments, so
 * the frame is generous around what this API signs, and an oversized body is refused before the verifier is
 * asked to look at it. The messages are fixed sentences that name the command, never the value, so a 422's
 * `details` cannot echo a live grant back to the caller - or into whatever log the request body reaches.
 */
export const totpEnableSchema = z.object({
  secret: totpSecretField,
  code: totpCodeField,
  grant: z
    .string({ error: ENROLLMENT_GRANT_REQUIRED_MESSAGE })
    .min(20, ENROLLMENT_GRANT_REQUIRED_MESSAGE)
    .max(2048, 'That enrollment grant is not one this system minted.'),
});

export type TotpEnableForm = z.infer<typeof totpEnableSchema>;

/**
 * Unbinding, proven by the device.
 *
 * A code is required to remove a binding, because the token that guards the endpoint is the same token an
 * attacker holding the password would have - and the point of the second factor is that losing the laptop
 * does not lose the account. Without this, `POST /auth/totp/disable` would be a one-call downgrade.
 */
export const totpDisableSchema = z.object({ code: totpCodeField });

export type TotpDisableForm = z.infer<typeof totpDisableSchema>;
