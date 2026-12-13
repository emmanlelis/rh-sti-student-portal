import { z } from 'zod';
import { ADMINISTRATOR_STATUSES, emailSchema, passwordSchema } from '@rh-sti/shared';

import { administratorFullNameSchema } from '../users/initial-admin.js';

/**
 * What the office may ask for on the administrator accounts surface.
 *
 * Three shapes, and one thing none of them carries: a role. Every account this surface touches is an
 * administrator because of what the mechanism writes, not because a body said so - a request that could
 * name a role would be a request that turns a student into the office, which is the door the whole
 * feature is built to keep shut. There is no `isActive` field either; `status` below is the only way to
 * say it, so the two can never disagree.
 */

/** The address and the password arrive under the same rules sign-up and provisioning use. */
export const administratorCreateSchema = z.object({
  email: emailSchema,
  fullName: administratorFullNameSchema,
  password: passwordSchema,
});

export type AdministratorCreateForm = z.infer<typeof administratorCreateSchema>;

/**
 * Which way the account moves.
 *
 * The two words are the shared vocabulary in `@rh-sti/shared`, imported rather than restated so the
 * screen's button and this field cannot drift apart - a `deactivated` sent to an endpoint expecting
 * `disabled` would be a 422 on the one request the office makes when it is trying to fix access.
 *
 * `active` is accepted for an account that is already active and `disabled` for one that is already
 * shut off, and both answer as a restatement rather than a failure. The screen refetches the list after
 * either, so a request whose answer is "that is already the case" has to be a success the client can
 * read the current row out of.
 */
export const administratorStatusSchema = z.enum(ADMINISTRATOR_STATUSES);

/**
 * The body of the status call.
 *
 * One field, and no `isActive` beside it: a request that could state the status and the lock separately
 * is how the two start disagreeing - the same reason the student account surface sends one word.
 */
export const administratorStatusUpdateSchema = z.object({ status: administratorStatusSchema });

export type AdministratorStatusUpdate = z.infer<typeof administratorStatusUpdateSchema>;

/** The target is named in the path, so it is parsed where the path is parsed. */
export const administratorIdParamSchema = z.object({
  adminId: z.string().uuid('Administrator id is not valid.'),
});
