import {
  ID_RECORD_STATUSES,
  MAX_DECISION_REASON_CHARACTERS,
  MAX_FRAMING_PAN,
  MAX_FRAMING_ZOOM,
  MAX_OIC_CELLS,
  MAX_OIC_CELL_ROW,
  MAX_PRINCIPAL_NAME_CHARACTERS,
  MAX_SIGNATURE_POINTS_PER_STROKE,
  MAX_SIGNATURE_POINTS_TOTAL,
  MAX_SIGNATURE_STROKES,
  MAX_STAMP_INITIALS_CHARACTERS,
  MAX_STAMP_ROWS,
  MAX_STAMP_YEAR_CHARACTERS,
  MIN_FRAMING_ZOOM,
  OIC_SIGNABLE_COLUMNS,
  PRINT_EVENT_RESULTS,
  lrnSchema,
} from '@rh-sti/shared';
import { z } from 'zod';

/**
 * Request shapes for the card surface.
 *
 * Creating a card takes one input: which application it is cut from. Everything else the row needs
 * is re-read from that application - the owner, the number, the eligibility - so a request cannot
 * describe a card that the application it names does not support, and there is nothing for two
 * callers to disagree about. `valid_from` and `valid_until` are absent by the same reasoning as the
 * printing columns: nothing in the approved rules says when a card expires, so nothing here asks.
 *
 * A print attempt is the same discipline on the other side of the card: it says what came out of
 * the machine, and nothing about where the card is or which attempt this is. The status and the
 * attempt number are read from the locked row, because a request that could name either would let
 * two callers claim the same sheet of paper.
 */

export const createIdRecordSchema = z.object({
  /** Not a path parameter: the card is a new resource, and `/applications/:id/…` is somebody else's surface. */
  applicationId: z.string().uuid(),
});
export type CreateIdRecordBody = z.infer<typeof createIdRecordSchema>;

export const idRecordQueueQuerySchema = z.object({
  /**
   * Any card status, including `replaced` and `deactivated`. This is the office's inventory rather
   * than a work list, and a filter that refused the closed statuses would make the history unread
   * from the same surface that shows the live cards.
   *
   * `handed_over` is the one value that is not a status. The Released IDs register is a question about
   * an event - has this card left the counter - and the event has three words for the row afterwards,
   * so no single status answers it. `ID_RECORD_LIVE_STATUSES` is not consulted here: the register's
   * set is its own, and `shared/statuses.ts` states it.
   */
  status: z.enum([...ID_RECORD_STATUSES, 'handed_over']).optional(),
  studentId: z.string().uuid().optional(),
  /**
   * Only cards whose holder wears a live RFID credential (`tagged`), or only those whose holder wears
   * none (`untagged`) - the register's tagging list asks the second question so that a card stops
   * appearing there the moment its UID is written into the ledger, whatever the card's own status is
   * still say. Absent asks neither, which is what the print desk and the release shelf do.
   */
  rfid: z.enum(['tagged', 'untagged']).optional(),
  /**
   * Part of a student number, a name, a card number or a request number - the four things an office
   * has in front of them when they look a hand-over up. Server-side like `rfid`, because a register
   * that filtered after fetching would page through twenty rows to find the one named.
   */
  search: z.string().trim().min(1).max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type IdRecordQueueQuery = z.infer<typeof idRecordQueueQuerySchema>;

/**
 * The Waiting to Print list's query: the card queue's paging and text search, with all three of its
 * filters removed.
 *
 * `status` is absent because it would ask a different question - it filters `id_records.status`, and
 * the rows on this list have no card row at all, which is exactly what makes them waiting.
 * `studentId` is absent because a work list narrowed to an id nobody can read is a way to miss the
 * request you came to print. `rfid` is absent for the same reason as `status`: the read answers it
 * from a card's joined row, and this list is a read of applications. `search` is inherited rather than
 * restated, and the desk has to have one: the list is the only way onto the print desk, and a school's
 * approved requests do not fit on a page.
 */
export const waitingToPrintQuerySchema = idRecordQueueQuerySchema.omit({
  status: true,
  studentId: true,
  rfid: true,
});
export type WaitingToPrintQuery = z.infer<typeof waitingToPrintQuerySchema>;

/**
 * The path parameter the print route reads.
 *
 * A uuid, validated rather than looked up: a malformed id is a malformed request, answered 422 with
 * the path, not a 404 that implies the office searched its shelf for something. Same rule as
 * `replacementRequestIdParamSchema`.
 */
export const idRecordIdParamSchema = z.object({ recordId: z.string().uuid() });
export type IdRecordIdParams = z.infer<typeof idRecordIdParamSchema>;

/**
 * What came out of the machine - the only thing a print attempt is allowed to report.
 *
 * `note` is optional on a success and mandatory on a failure, which is
 * `id_print_events_note_when_failed` asked before the insert so the office gets a field path rather
 * than a database error. The ceiling is the one every other free-text explanation on this API
 * carries; the column itself has no limit, so this is a request-shape rule, not a schema rule.
 *
 * There is no `attempt` and no `status` here. Both are read from the locked card, because an
 * attempt number a caller could choose is two print events claiming to be the same pass, and a
 * status a caller could state is the printer writing the card's own record.
 */
export const printIdRecordSchema = z
  .object({
    result: z.enum(PRINT_EVENT_RESULTS),
    note: z.string().trim().max(MAX_DECISION_REASON_CHARACTERS).optional(),
  })
  .superRefine((body, ctx) => {
    if (body.result === 'printed_failed' && !body.note) {
      ctx.addIssue({
        code: 'custom',
        path: ['note'],
        message: 'Say what went wrong, so the next attempt knows what to fix.',
      });
    }
  });
export type PrintIdRecordBody = z.infer<typeof printIdRecordSchema>;

/**
 * One picture's framing, as the desk sends it.
 *
 * The bounds are the shared model's, and only its outer ones: `zoom` and half-a-box-of-slack are
 * what the columns can hold and what a `cover` picture can be pushed to without baring a corner.
 * The per-zoom slack is not checked here because it belongs to the picture rather than to the
 * request, and because a drag that runs past it has one honest nearest answer - the clamp the desk
 * already applied while dragging - rather than a field error to argue with. `card-framing.ts`'s
 * `clampCardFraming` is what narrows these numbers before they are stored, and the two CHECKs on
 * `id_records` are what refuse anything that reaches them without the clamp.
 *
 * A number the model would round is accepted rather than refused: the slider moves in hundredths,
 * and a client that sends a third decimal is describing the same picture.
 */
const cardFramingSchema = z.object({
  zoom: z.number().min(MIN_FRAMING_ZOOM).max(MAX_FRAMING_ZOOM),
  offsetX: z.number().min(-MAX_FRAMING_PAN).max(MAX_FRAMING_PAN),
  offsetY: z.number().min(-MAX_FRAMING_PAN).max(MAX_FRAMING_PAN),
});

/**
 * Both framings, always both.
 *
 * `null` is a value here and not an omission: it says put that picture back the way the student left
 * it. A body that could name one picture and leave the other out would have to answer what "left
 * out" means, and the answer - unchanged - is one a double-clicked Save button or a stale preview
 * can easily give by accident when it meant neither.
 */
export const updateCardFramingSchema = z.object({
  photo: cardFramingSchema.nullable(),
  signature: cardFramingSchema.nullable(),
});
export type UpdateCardFramingBody = z.infer<typeof updateCardFramingSchema>;

/**
 * The back of the card: whose name, whose signature, and what the registrar stamped.
 *
 * Three columns of the same row the framing writes, so the same discipline applies: all three names
 * are in every body, `null` is an answer rather than an omission, and the desk that previews the
 * back sends the whole back. A card that could be sent half an edit is a card that loses a signature
 * because somebody retyped a school year.
 *
 * The limits are `card-back.ts`'s, restated here the way the framing bounds restate
 * `card-framing.ts`'s - and `card-back-schema-contract.test.ts` compares this file, that one and the
 * migration's CHECKs so the three cannot drift. What is *checked* and what is *clamped* differ again:
 * a name longer than the column is a mistake, so it is refused, and a stroke with a coordinate off
 * the pad is a broken document, so it is refused too. Nothing here repairs an input.
 *
 * The two `jsonb` columns bound their own size in SQL (60 strokes / 32 kB, 4 rows / 4 kB), and the
 * ceilings below are the same numbers, so the office that outruns them hears it as a field error on
 * the request rather than as a constraint violation on a card mid-release. The one bound SQL does not
 * share is the total point count, which is why `MAX_SIGNATURE_POINTS_TOTAL` is enforced here at all:
 * a body the JSON parser has to build first is a request, and the parser's own ceiling is 128 kB.
 */

/** One place the pen touched, as a fraction of the pad that drew it. */
const signaturePointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});

/** One pen-down-to-pen-up movement. One point drew nothing, and nothing is not ink on a card. */
const signatureStrokeSchema = z
  .array(signaturePointSchema)
  .min(2)
  .max(MAX_SIGNATURE_POINTS_PER_STROKE);

/**
 * A whole signature: the strokes in the order they were drawn, and no more ink than one card holds.
 *
 * The empty list is refused rather than read as a blank card, because the desk that sends `[]` is a
 * desk whose pad lost its strokes and whose Save should mean "unsigned" - which is `null`, which the
 * pad's Clear button sends.
 */
const principalSignatureSchema = z
  .array(signatureStrokeSchema)
  .min(1)
  .max(MAX_SIGNATURE_STROKES)
  .superRefine((strokes, ctx) => {
    const points = strokes.reduce((total, stroke) => total + stroke.length, 0);
    if (points > MAX_SIGNATURE_POINTS_TOTAL) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: 'That is more ink than one card can carry. Clear it and sign again.',
      });
    }
  });

/**
 * One row of the school-year grid.
 *
 * Every cell may be blank, and that is not sloppiness: the card the school prints today has its years
 * on it and nobody's initials, because the second row is stamped in the term it is paid for. A cell
 * that has to hold something would make the registrar invent one.
 */
const cardStampRowSchema = z.object({
  schoolYear: z.string().trim().max(MAX_STAMP_YEAR_CHARACTERS),
  firstInitials: z.string().trim().max(MAX_STAMP_INITIALS_CHARACTERS),
  secondInitials: z.string().trim().max(MAX_STAMP_INITIALS_CHARACTERS),
});

/**
 * Which box of the grid the Officer in Charge's ink prints inside.
 *
 * An index into the standing grid and one of its two Initials columns - and nothing else. The School
 * Year column is refused by the enum rather than by a sentence after the fact, because a signature
 * laid across a printed year is a card that cannot be read at a gate, and the office should be told
 * that in the request, not shown it on the plastic.
 */
const oicSignatureCellSchema = z.object({
  row: z.number().int().min(0).max(MAX_OIC_CELL_ROW),
  column: z.enum(OIC_SIGNABLE_COLUMNS),
});

/**
 * The boxes the Officer in Charge's ink prints inside, as the office checks them.
 *
 * A list of the box above, and the panel can send it empty: unchecking every box is the office saying
 * the mark prints nowhere, which is a different sentence from `null` (nobody chose) and has to survive
 * the trip. The ceiling is the grid's own count of boxes, and a list that repeats one is refused rather
 * than printed twice in the same place - the desk cannot produce one, so the only source is a hand
 * built request.
 */
const oicSignatureCellsSchema = z
  .array(oicSignatureCellSchema)
  .max(MAX_OIC_CELLS, 'The grid has eight boxes. A longer list checks one of them twice.')
  .refine(
    (cells) => new Set(cells.map((cell) => `${cell.row}:${cell.column}`)).size === cells.length,
    'One box checked twice prints the same mark in the same place.',
  );

export const updateCardBackSchema = z.object({
  /** Trimmed here, and `''` is refused rather than stored: blank is what `null` means. */
  principalName: z
    .string()
    .trim()
    .min(1, 'Print a name, or clear the field to go back to the school’s standing one.')
    .max(MAX_PRINCIPAL_NAME_CHARACTERS)
    .nullable(),
  principalSignature: principalSignatureSchema.nullable(),
  stampRows: z.array(cardStampRowSchema).min(1).max(MAX_STAMP_ROWS).nullable(),
});
export type UpdateCardBackBody = z.infer<typeof updateCardBackSchema>;

/**
 * The school's own back, which every card inherits unless it says otherwise.
 *
 * Two signatures, a grid and the boxes the mark prints in, and no name - the signatory's name is a word printed on the card rather
 * than a mark the office makes at the desk, and it already has a home. `principalSignatureSchema` is
 * reused for the Officer in Charge's ink rather than copied, because the shape is the shape of ink:
 * the only thing the two disagree about is which boxes they print into, and those boxes are
 * {@link oicSignatureCellsSchema} - the fourth field, and the only one of them that is a *where*
 * rather than a *what*.
 *
 * `null` here does not mean what `null` means on a card. On `id_records` it says *ask the school*;
 * here it says *the school has never answered*, which is where the chain stops and a rule prints
 * unsigned. All four fields are still required, for the framing's reason: the panel shows the whole
 * standing back and saves it whole, so a key left out must not mean "leave that one alone".
 */
export const updateCardBackDefaultsSchema = z.object({
  principalSignature: principalSignatureSchema.nullable(),
  oicSignature: principalSignatureSchema.nullable(),
  stampRows: z.array(cardStampRowSchema).min(1).max(MAX_STAMP_ROWS).nullable(),
  oicCells: oicSignatureCellsSchema.nullable(),
});
export type UpdateCardBackDefaultsBody = z.infer<typeof updateCardBackDefaultsSchema>;

/**
 * The Learner Reference Number the card was printed with.
 *
 * One field, and the framing's discipline with it: `null` is an answer rather than an omission, so
 * the desk that clears its box says "this card has no recorded number" instead of leaving the last
 * one there. The shape is the shared `LRN_PATTERN` the desk validates while typing, so the request a
 * form accepts is the request this route accepts, and the number that survives is the one the
 * migration's `id_records_lrn_shape` holds - twelve digits, no separators.
 *
 * Spaces are trimmed and then refused: `107949150106 ` is the same number, but a value with a
 * separator inside it prints a box with a gap and searches as a different string.
 */
export const updateCardLrnSchema = z.object({ lrn: lrnSchema.nullable() });
export type UpdateCardLrnBody = z.infer<typeof updateCardLrnSchema>;
