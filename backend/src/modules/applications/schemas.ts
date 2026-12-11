import {
  ALL_CLUSTERS,
  APPLICATION_TEXT_LIMITS,
  CLUSTER_MESSAGE,
  GRADES,
  GRADE_MESSAGE,
  PROFILE_NAME_LIMITS,
  TRACKS,
  TRACK_MESSAGE,
  isClusterForTrack,
  optionalTextField,
  phoneSchema,
  profileNameSchema,
  studentNumberSchema,
} from '@rh-sti/shared';
import { z } from 'zod';

/**
 * Request shapes for the application surface.
 *
 * The fields a student may type are the ones the roster does not already hold. Name and
 * student number are never accepted from a form: they are copied from the verified student
 * row, so an application cannot claim to be somebody else (requirement 17).
 *
 * The lengths come from `APPLICATION_TEXT_LIMITS` rather than being typed out here, because
 * the form that warns a student before they submit reads the same constants.
 *
 * Grade, track and cluster are not typed: they are chosen off the school's lists, which live in
 * `programmes.ts` and are the same arrays the dropdown renders. So the schema does not cap them, it
 * names them - a value off the list is refused before it can reach a card. An empty box is accepted
 * and means NULL, because the form sends the change that clears a choice it once held.
 *
 * The section is the fourth programme answer and the only one typed: the school names its sections
 * class by class, so it carries a ceiling rather than a list.
 */

const optionalText = (max: number) => z.string().trim().min(1).max(max).optional();

/** A box that offers fixed answers, or says with an empty string that it no longer holds one. */
const optionalChoice = (values: readonly string[], message: string) =>
  z
    .string()
    .trim()
    .transform((value) => (value.length === 0 ? null : value))
    .refine((value) => value === null || values.includes(value), { message })
    .optional();

export const createApplicationSchema = z
  .object({
    grade: optionalChoice(GRADES, GRADE_MESSAGE),
    section: optionalText(APPLICATION_TEXT_LIMITS.section),
    track: optionalChoice(TRACKS, TRACK_MESSAGE),
    // Any of the school's clusters is well-formed here; whether it belongs to *this* student's track
    // is the object-level question below.
    cluster: optionalChoice(ALL_CLUSTERS, CLUSTER_MESSAGE),
    address: optionalText(APPLICATION_TEXT_LIMITS.address),
    contactNumber: phoneSchema.optional(),
  })
  .refine(
    (body) =>
      body.cluster === undefined ||
      body.cluster === null ||
      // A patch that carries a cluster but no track is answering for the track already on the row,
      // which this request cannot see. Only a pair it holds can be judged.
      body.track === undefined ||
      isClusterForTrack(body.track, body.cluster),
    { path: ['cluster'], message: CLUSTER_MESSAGE },
  );
export type CreateApplicationBody = z.infer<typeof createApplicationSchema>;

/**
 * PATCH body. At least one key must be present: an empty patch is a request that did
 * nothing, and a form that sends one is hiding a bug on the client.
 */
export const updateApplicationSchema = createApplicationSchema.refine(
  (body) => Object.values(body).some((value) => value !== undefined),
  { message: 'Submit at least one value to change.' },
);
export type UpdateApplicationBody = z.infer<typeof updateApplicationSchema>;

/**
 * The identity half of a walk-in: who the person at the counter is, as the office types it.
 *
 * Four boxes and no programme, because the request is made in two moves. This one answers "which
 * student?", and it can only be answered by the number - `id_applications.student_id` is a
 * `NOT NULL` foreign key, so a request needs a roster row before it can exist, and the row is found
 * or written by its unique key rather than by a name that two students can share. Everything the
 * card prints - grade, section, track, cluster, address, contact, photograph, signature - arrives
 * afterwards through the same `PATCH /applications/:applicationId` and document routes the student's
 * own form uses, so the desk is filling the school's form rather than a second one built for it.
 *
 * The name rules are the sign-up form's, taken from `@rh-sti/shared` rather than restated: a walk-in
 * whose roster row reads `Juan Dela Cruz` and who later registers as themselves sends those boxes
 * through `POST /auth/register`, and a ceiling that differed between the two doors would either
 * refuse the office what the API accepts or print a name the printer has to cut short.
 */
export const officeApplicationSchema = z.object({
  studentNumber: studentNumberSchema,
  firstName: profileNameSchema('First name', PROFILE_NAME_LIMITS.firstName),
  middleName: optionalTextField('Middle name', PROFILE_NAME_LIMITS.middleName),
  lastName: profileNameSchema('Last name', PROFILE_NAME_LIMITS.lastName),
});
export type OfficeApplicationBody = z.infer<typeof officeApplicationSchema>;

export const applicationIdParamSchema = z.object({ applicationId: z.string().uuid() });
export type ApplicationIdParams = z.infer<typeof applicationIdParamSchema>;

export const applicationListQuerySchema = z.object({
  /** Administrators only: narrow the review queue to one student. */
  studentId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type ApplicationListQuery = z.infer<typeof applicationListQuerySchema>;

/**
 * Recently Deleted's paging.
 *
 * Its own schema rather than a `deleted=true` flag on the list above, because the two answer
 * different questions and share nothing else: one is "what is this student's request doing", which a
 * student may ask, and the other is "what has the office put away", which only the office may open. A
 * flag on the shared query is a parameter a student can type, and the whole point is that they cannot.
 */
export const deletedListQuerySchema = applicationListQuerySchema.pick({
  page: true,
  perPage: true,
});
export type DeletedListQueryBody = z.infer<typeof deletedListQuerySchema>;
