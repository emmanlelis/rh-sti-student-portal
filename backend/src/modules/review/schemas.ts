import {
  APPLICATION_SOURCES,
  APPLICATION_STATUSES,
  MAX_DECISION_REASON_CHARACTERS,
  REVIEW_DECISIONS,
  REVIEW_STATUSES,
  decisionRequiresReason,
  rejectedItems,
} from '@rh-sti/shared';
import { z } from 'zod';

/**
 * Request shapes for the review surface.
 *
 * The decision verb, not a target status, is what the client sends. An administrator who
 * posts `{ decision: 'reject' }` cannot express "move this to `rfid_assigned`", so the
 * state machine is not reachable from the wire - and the review screen and the API cannot
 * disagree about what a button does.
 */

/** An explanation a student can act on. The limit is shared, so the textarea agrees. */
const reasonSchema = z
  .string()
  .trim()
  .min(1, 'Say what needs to be corrected.')
  .max(MAX_DECISION_REASON_CHARACTERS);

export const reviewItemsSchema = z.object({
  photo: z.enum(REVIEW_STATUSES).optional(),
  signature: z.enum(REVIEW_STATUSES).optional(),
  info: z.enum(REVIEW_STATUSES).optional(),
});
export type ReviewItemsBody = z.infer<typeof reviewItemsSchema>;

export const reviewDecisionSchema = z
  .object({
    decision: z.enum(REVIEW_DECISIONS),
    reason: reasonSchema.optional(),
    items: reviewItemsSchema.optional(),
  })
  .superRefine((body, ctx) => {
    // Requirements section 6: a refusal or a send-back that does not say why is not a
    // decision a student can do anything with. Checked here so the client gets the field
    // path, and again by the database so a hand-built request cannot skip it.
    if (decisionRequiresReason(body.decision) && body.reason === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'A rejection or a request for corrections needs an explanation.',
      });
    }

    // A send-back also has to say *which part* to redo. `reason` alone sends the student away
    // with all three verdicts still pending, and a resubmission resets them again, so nothing
    // on the record would ever have named the fault. A rejection is different and deliberately
    // not held to this: an application can be refused for a reason that is not any of the
    // three parts - the student is not enrolled this term, the request is a duplicate - and
    // inventing a rejected part to satisfy a validator would put a verdict on the record that
    // the administrator never gave.
    if (body.decision === 'request_correction' && rejectedItems(body.items ?? {}).length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'Say which part needs correcting by marking it rejected.',
      });
    }
  });
export type ReviewDecisionBody = z.infer<typeof reviewDecisionSchema>;

export const reviewQueueQuerySchema = z.object({
  /** Only the two statuses the queue can hold; anything else is answered, not ignored. */
  status: z.enum(APPLICATION_STATUSES).optional(),
  /**
   * `office` is the counter's own half of the queue - the walk-ins an administrator filed. The filter
   * is here because that work is done in a different order than the portal's: an office request is
   * complete the moment it is submitted (the desk had the student in front of it), while a student's
   * may still be corrected, so the two are triaged as two lists.
   */
  source: z.enum(APPLICATION_SOURCES).optional(),
  studentId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type ReviewQueueQuery = z.infer<typeof reviewQueueQuerySchema>;
