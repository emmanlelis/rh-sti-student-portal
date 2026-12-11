import {
  VISITOR_ID_TYPES,
  VISITOR_PASS_STATUSES,
  VISITOR_TEXT_LIMITS,
  VISITOR_WINDOW_STATES,
  type VisitorTextField,
  normalizeVisitorIdNumber,
  visitorLimitMessage,
} from '@rh-sti/shared';
import { z } from 'zod';

/**
 * Request shapes for the visitor book.
 *
 * The book records a visit, so every field here is something the desk types or scans: the three names,
 * the two ends of the window, the piece of plastic the visitor walks out with, and the document the
 * school holds while they do. There is no status in any body and no timestamp the caller supplies
 * either - `status` is what the *route* being called means (the `/return` route returns, the `/revoke`
 * route revokes), the moment a pass ends is written from `transaction_timestamp()` inside the statement
 * that closes it, and the same rule covers the hand-back of an ID. A caller that could state either
 * would be writing the audit rather than the visit.
 *
 * The window is a string rather than a coerced date because the desk fills it from a `datetime-local`
 * box whose value the browser and the server may read in different zones: the frontend converts to a
 * full ISO instant before sending, so what arrives here is unambiguous, and a value that is not one is
 * a 422 about the box rather than a pass booked for the wrong hour.
 *
 * The pass is named `uid` or `cardId`, exactly one of them - the same pair of paths the RFID assign
 * route offers, because the front desk is the same desk with the same scanner and the same shelf in
 * front of it.
 *
 * `presentedIdType` and `presentedIdNumber` are both required at issue, which is the office's ruling
 * about the counter rather than a database constraint: the columns are nullable, because the book is
 * older than the custody rule and keeps the visits it wrote before it. The pair is asked for at the
 * only moment it can be answered honestly - while the document is being taken across the counter - and
 * no later write may add it, which is what `visitors_presented_id_pairing` and the book's guard say.
 */

/** Raw UID text, bounded exactly as the register bounds it; the service runs the one normaliser. */
const rawUid = z.string().trim().min(1).max(128);

function visitorText(field: VisitorTextField) {
  return z.string().trim().min(1).max(VISITOR_TEXT_LIMITS[field], visitorLimitMessage(field));
}

/** An instant the desk can be held to: anything `Date.parse` reads, in ISO form. */
const instant = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: 'Give a date and time, such as 2026-11-27T01:00:00.000Z.',
  });

/**
 * A document number has to be a number.
 *
 * The length rule alone would book a visit with `----` as the document held against it, and the drawer
 * would then carry a row that finds nothing. One alphanumeric character is the whole test, folded the
 * same way the search box folds.
 */
function hasIdDigits(value: string): boolean {
  return normalizeVisitorIdNumber(value).length > 0;
}

export const issueVisitorPassSchema = z
  .object({
    fullName: visitorText('fullName'),
    host: visitorText('host'),
    purpose: visitorText('purpose'),
    presentedIdType: z.enum(VISITOR_ID_TYPES),
    presentedIdNumber: visitorText('presentedIdNumber').refine(hasIdDigits, {
      message: 'Copy the number printed on the document, not its punctuation.',
    }),
    validFrom: instant,
    validUntil: instant,
    uid: rawUid.optional(),
    cardId: z.string().uuid().optional(),
  })
  .refine((body) => (body.uid === undefined) !== (body.cardId === undefined), {
    message: 'Name the pass by its UID or by the shelf row, exactly one of them.',
    path: ['cardId'],
  });
export type IssueVisitorPassBody = z.infer<typeof issueVisitorPassSchema>;

/**
 * The book as the office reads it: one state of the desk's three, one window of the clock's three, or
 * all of either, and a page.
 *
 * `window` filters on the *window*, which is why it is a separate box from `status` and not a fourth
 * value of it: expiry is a fact about the clock, not a state the desk wrote, so the row still says
 * `active` while the screen says `Expired` from the same instant the gate would have refused the tap.
 * The three words are the shared vocabulary the rows are classified with, and the statement decides them
 * against `transaction_timestamp()` - the identical half-open rule the row's own `read_at` is judged by,
 * so a filtered list can never show a row wearing a different word from the one it was found with.
 * `search` covers the visitor, the person visited and the admin who booked them, which is the pair of
 * names a desk is asked about.
 *
 * `idNumber` is a box of its own, and it is an exact match rather than a fragment. The list shows a
 * custody number masked to four digits, so a partial number search would let a person at the counter
 * type eight bullets and a digit, walk the drawer, and read a name off each hit. Asking for the whole
 * number, folded through the same rule the desk typed it with, means the query has to come from
 * somebody holding the document - which is exactly who is standing there.
 */
export const visitorListQuerySchema = z.object({
  status: z.enum(VISITOR_PASS_STATUSES).optional(),
  window: z.enum(VISITOR_WINDOW_STATES).optional(),
  search: z.string().trim().min(1).max(120).optional(),
  idNumber: z.string().trim().min(1).max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type VisitorListQuery = z.infer<typeof visitorListQuerySchema>;

export const visitorIdParamSchema = z.object({ visitorId: z.string().uuid() });
export type VisitorIdParams = z.infer<typeof visitorIdParamSchema>;
