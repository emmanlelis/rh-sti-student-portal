import { z } from 'zod';

import {
  APPLICATION_TEXT_LIMITS,
  emailSchema,
  emergencyContactNameSchema,
  emergencyContactNumberSchema,
  emergencyContactRelationSchema,
  optionalContactNumberSchema,
  optionalDateOfBirthSchema,
  optionalTextField,
  passwordSchema,
  profileNameSchema,
  PROFILE_NAME_LIMITS,
  STUDENT_ACCOUNT_STATUSES,
} from '@rh-sti/shared';

/**
 * Query string for the admin roster. The cap is a performance guard, not a policy.
 *
 * `search` reaches the four things an administrator actually types into a box: the student number,
 * the name, the school's own address, and the address the student signs in with - which is the one
 * that finds an account before its roster row has anything recorded on it.
 *
 * `accountStatus` is what turns the roster into a work queue: `?accountStatus=pending` is the list
 * of accounts waiting to be verified. It filters, so `total` counts the filtered set and the paging
 * stays honest.
 *
 * `card=none` asks the delivery question instead of the account question: show the students who hold
 * no live credential. The owner's ruling of 2026-11-28 is the *no live credential* rule, so only an
 * assignment with `status = 'assigned'` excludes a row - a student whose card was lost, replaced or
 * retired comes back into the list, since the plastic in their pocket is no longer usable. It
 * composes with `accountStatus` and `search` rather than replacing them, and like them it narrows
 * the set the count describes.
 */
export const studentListQuerySchema = z.object({
  search: z.string().trim().min(1).max(120).optional(),
  accountStatus: z.enum(STUDENT_ACCOUNT_STATUSES).optional(),
  card: z.enum(['none']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});

export type StudentListQuery = z.infer<typeof studentListQuerySchema>;

/**
 * Query string for the deletion ledger.
 *
 * Page and size only, with no search box: the set is the accounts this office has destroyed, and it
 * is measured in rows a year rather than the thousands the roster runs to. The names on it are
 * snapshots of rows that no longer exist, so a search would have to be written against text that is
 * no longer indexed by anything - which is a different feature from the one that was asked for.
 */
export const deletedAccountListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});

export type DeletedAccountListQuery = z.infer<typeof deletedAccountListQuerySchema>;

/** A student id always arrives as a path parameter, so it is validated at the edge. */
export const studentIdParamSchema = z.object({
  studentId: z.string().uuid('Student id is not valid.'),
});

/**
 * Verification decision.
 *
 * `pending` is not settable: a fresh account is pending by default, and going backwards
 * from a decision to pending would erase the audit trail. Withdrawing access means
 * `rejected` (the number did not match) or `disabled` (it did, then something changed).
 *
 * One value in this list is also a lock, and the body cannot say otherwise: `disabled` shuts the
 * login and every other value opens it again, which is what makes restoring access an ordinary
 * decision rather than a second verb. There is no `isActive` field to send, because a request that
 * could state the status and the lock separately is how the two would start disagreeing.
 *
 * `verified` is the only status that unlocks an application, and this schema cannot
 * express "verified requires who verified it" - the migration's
 * `student_accounts_verification_coherent` CHECK does, so the administrator id from the
 * token must reach the repository or the write fails.
 */
export const accountStatusUpdateSchema = z.object({
  status: z.enum(['verified', 'rejected', 'disabled']),
});

export type AccountStatusUpdate = z.infer<typeof accountStatusUpdateSchema>;

/**
 * The secret an administrator types for a student who cannot get into their own account.
 *
 * `passwordSchema` is the registration rule imported from `@rh-sti/shared`, and it is imported
 * rather than re-typed here on purpose: a reset that accepted a weaker secret than sign-up would
 * have created the one account in the system that cannot be used, and a student told to use the
 * new password would meet a refusal they were never warned about.
 *
 * There is no `currentPassword`, which is the whole difference between this and
 * `POST /auth/change-password`: this call is made by somebody who has already proved they run the
 * office, so the old secret is not evidence of anything. It is also why the route answers with a
 * count of the sessions it ended rather than a session - the person who typed this is not the
 * person who will sign in with it.
 */
export const passwordResetSchema = z.object({
  password: passwordSchema,
});

export type PasswordReset = z.infer<typeof passwordResetSchema>;

/**
 * The emergency contact, corrected after sign-up.
 *
 * The three fields are the registration fields, imported rather than restated: the same three
 * values go on the same three columns, and a rule that accepted a shorter name on the way back in
 * than it asked for on the way out would make the second form a way to write what the first
 * refused.
 *
 * All three are required, so this is a replacement and not a patch of one box. That is what the
 * schema can express of `students_emergency_contact_coherent`, which accepts all three or none: a
 * body naming only a phone number is refused here rather than at the column, and there is no
 * request that clears the contact, because the student's own form asks them to correct it and never
 * to withdraw it. A legacy account with nothing recorded fills all three on its first save.
 *
 * They arrive flat because that is what an `<input>` reports, and the service assembles the object
 * the repository writes.
 */
export const updateEmergencyContactSchema = z.object({
  emergencyContactName: emergencyContactNameSchema,
  emergencyContactRelation: emergencyContactRelationSchema,
  emergencyContactNumber: emergencyContactNumberSchema,
});

export type UpdateEmergencyContactForm = z.infer<typeof updateEmergencyContactSchema>;

/**
 * The profile, restated.
 *
 * Every box arrives on one request rather than the few that changed, which is what lets an empty
 * address mean "there is no address" instead of "this client did not mention one". A body that
 * carried only the name would have to say, per field, whether a missing key was a clearance or an
 * omission - and the answer the API guesses becomes the student's street number.
 *
 * The student number is not in this object and no route accepts it. Neither is `grade_level` nor the
 * account's status.
 *
 * `email` is the login, and it is here because the address a student signed up with is the one that
 * stops being theirs when they leave school. It is the same `emailSchema` registration uses, which
 * lowercases before it compares: `users.email` is stored lowercased and unique, so a request that
 * arrived as `Rosa@RH.STI` would otherwise look like a second account rather than the same one.
 * Taking it means the uniqueness of another person's login can refuse this save - see
 * `ERROR_CODES.emailInUse` in the service.
 *
 * The contact number, course, year level and address travel as `optionalTextField` /
 * `optionalContactNumberSchema` from `@rh-sti/shared`, which are the rules the application form
 * already obeys, so a value the desk accepted on an application is never refused on the profile that
 * shows it.
 *
 * `dateOfBirth` is optional here and required at sign-up, which is the same asymmetry the address
 * has: an account opened before the box existed, or one the office typed in first, is not a reason to
 * refuse every later save. It is still the same rule `POST /auth/register` enforces, imported rather
 * than restated, so the door that asks for the date and the door that corrects it cannot disagree
 * about which calendars have a 30th of February.
 */
export const updateProfileSchema = z.object({
  firstName: profileNameSchema('First name', PROFILE_NAME_LIMITS.firstName),
  middleName: optionalTextField('Middle name', PROFILE_NAME_LIMITS.middleName),
  lastName: profileNameSchema('Last name', PROFILE_NAME_LIMITS.lastName),
  email: emailSchema,
  course: optionalTextField('Course / programme', APPLICATION_TEXT_LIMITS.course),
  yearLevel: optionalTextField('Year level', APPLICATION_TEXT_LIMITS.yearLevel),
  dateOfBirth: optionalDateOfBirthSchema,
  address: optionalTextField('Address', APPLICATION_TEXT_LIMITS.address),
  contactNumber: optionalContactNumberSchema,
});

export type UpdateProfileForm = z.infer<typeof updateProfileSchema>;
