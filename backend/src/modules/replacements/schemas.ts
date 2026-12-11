import { MAX_DECISION_REASON_CHARACTERS, REPLACEMENT_REASONS } from '@rh-sti/shared';
import { z } from 'zod';

/**
 * Request shape for opening a replacement request (Stage A).
 *
 * The student names the card and says why. Everything else the ledger needs - which
 * application the card came from, what status that application was standing at, whose student
 * row owns it - is read from the database, never accepted from the body. A request that
 * claimed its own `previous_application_status` would be a student writing the restoration
 * rule, and the whole point of the ledger column is that only the system can fill it.
 */

/**
 * The ceiling on the free-text explanation. The database puts none on it (`reason_detail` is a
 * plain `text`, and the only rule there is the non-blank one for `other`), so this is a
 * request-shape limit rather than a schema rule: it exists so one field cannot carry an
 * arbitrarily large body into a table that reviewers read on a small screen.
 */
const REASON_DETAIL_LIMIT_CHARACTERS = 500;

export const openReplacementRequestSchema = z
  .object({
    idRecordId: z.string().uuid(),
    reasonType: z.enum(REPLACEMENT_REASONS),
    reasonDetail: z
      .string()
      .trim()
      .min(1, 'Say what is wrong with the card.')
      .max(REASON_DETAIL_LIMIT_CHARACTERS)
      .optional(),
  })
  .superRefine((body, ctx) => {
    // The same rule `replacement_requests_reason_detail_when_other` enforces, applied before
    // the insert so the student gets a field path instead of a database error. `other` is not
    // an answer on its own, and the ledger says so twice.
    if (body.reasonType === 'other' && body.reasonDetail === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reasonDetail'],
        message: 'Describe the reason so the office can act on it.',
      });
    }
  });
export type OpenReplacementRequestBody = z.infer<typeof openReplacementRequestSchema>;

/**
 * Request shape for refusing a replacement request.
 *
 * The reason is not optional and not decoration: the same decision appends an
 * `application_status_history` row for the replacement application, and
 * `application_status_history_reason_when_negative` refuses a `rejected` step with no explanation
 * in it. Asking here rather than letting the insert fail is what turns a database error into a
 * field path the form can show, which is the same reason the review screen's schema does it.
 *
 * Withdrawal has no body at all. A student ending their own request owes nobody an explanation, and
 * a form that demanded one would be asking for the administrator's half of the record.
 */
export const rejectReplacementRequestSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, 'Say why the replacement is being refused.')
    .max(MAX_DECISION_REASON_CHARACTERS),
});
export type RejectReplacementRequestBody = z.infer<typeof rejectReplacementRequestSchema>;

/**
 * The path parameter every resolution route reads.
 *
 * Validated as a uuid rather than looked up, because a non-uuid in the URL is a malformed request,
 * not a missing record: the answer is 422 with the path, not a 404 that implies something was
 * searched for.
 */
export const replacementRequestIdParamSchema = z.object({ requestId: z.string().uuid() });
export type ReplacementRequestIdParams = z.infer<typeof replacementRequestIdParamSchema>;
