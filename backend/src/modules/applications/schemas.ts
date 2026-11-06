import { APPLICATION_TEXT_LIMITS, emailSchema, phoneSchema } from '@rh-sti/shared';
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
 */

const optionalText = (max: number) => z.string().trim().min(1).max(max).optional();

export const createApplicationSchema = z.object({
  course: optionalText(APPLICATION_TEXT_LIMITS.course),
  yearLevel: optionalText(APPLICATION_TEXT_LIMITS.yearLevel),
  address: optionalText(APPLICATION_TEXT_LIMITS.address),
  contactNumber: phoneSchema.optional(),
  schoolEmail: emailSchema.optional(),
});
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

export const applicationIdParamSchema = z.object({ applicationId: z.string().uuid() });
export type ApplicationIdParams = z.infer<typeof applicationIdParamSchema>;

export const applicationListQuerySchema = z.object({
  /** Administrators only: narrow the review queue to one student. */
  studentId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type ApplicationListQuery = z.infer<typeof applicationListQuerySchema>;
