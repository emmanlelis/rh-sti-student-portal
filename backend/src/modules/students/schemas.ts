import { z } from 'zod';

/** Query string for the admin roster. The cap is a performance guard, not a policy. */
export const studentListQuerySchema = z.object({
  search: z.string().trim().min(1).max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});

export type StudentListQuery = z.infer<typeof studentListQuerySchema>;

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
 * `verified` is the only status that unlocks an application, and this schema cannot
 * express "verified requires who verified it" - the migration's
 * `student_accounts_verification_coherent` CHECK does, so the administrator id from the
 * token must reach the repository or the write fails.
 */
export const accountStatusUpdateSchema = z.object({
  status: z.enum(['verified', 'rejected', 'disabled']),
});

export type AccountStatusUpdate = z.infer<typeof accountStatusUpdateSchema>;
