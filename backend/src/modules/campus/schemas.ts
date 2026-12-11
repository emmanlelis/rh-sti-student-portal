import { CAMPUS_DIRECTIONS, CAMPUS_HOLDER_KINDS, CAMPUS_OUTCOMES } from '@rh-sti/shared';
import { z } from 'zod';

/**
 * Request shapes for the campus gate.
 *
 * A tap carries a UID and nothing else. That is not the brief's requirement restated, it is the
 * brief's requirement made unbreakable: direction comes from the device row, so a body that cannot
 * name a direction cannot offer one, and a firmware that sends `direction` anyway gets its extra
 * field stripped rather than a refusal. The gate is a student with a bag on their shoulder - a
 * reader that stops answering because its config file has a stale key is a queue in the corridor,
 * and the stale key is a fact the office finds out about later from the log.
 *
 * A timestamp is absent for the same reason in the other direction: the event's time is the server's
 * `transaction_timestamp()`, so a reader with an unsynchronised clock cannot backdate a passage or
 * jump the queue in front of the taps that came before it.
 *
 * The UID arrives as free text exactly as it does at the office's register, and for the same reason -
 * `normalizeRfidUid` in @rh-sti/shared is the single place that decides what "the same UID" means, and
 * a schema that pre-canonicalised would be a second normaliser.
 */

const rawUid = z.string().trim().min(1).max(128);

export const campusScanSchema = z.object({ uid: rawUid });
export type CampusScanBody = z.infer<typeof campusScanSchema>;

/**
 * The monitoring feed's question: the most recent taps, optionally narrowed.
 *
 * There is no `studentId`, no search and no cursor. A screen bolted to a wall asks one question over and
 * over - "what just happened at the doors" - and every narrowing that would need naming a person is a
 * different screen: the office's is the timeline below, and a learner's own is `campusOwnLogQuerySchema`,
 * which names a person from the token rather than from a query the wall could be handed. `limit`
 * is a ceiling rather than a page: 200 rows is a wall clock's worth of a busy gate, and it is the poll
 * payload the monitor refreshes on.
 *
 * The screen that does name a person is the timeline below, and it is a second read rather than a
 * `studentId` bolted onto this one: the wall polls this query every four seconds, and a poll that can be
 * widened to a name is a poll that can be made expensive.
 */
export const campusEventListQuerySchema = z.object({
  direction: z.enum(CAMPUS_DIRECTIONS).optional(),
  outcome: z.enum(CAMPUS_OUTCOMES).optional(),
  holderKind: z.enum(CAMPUS_HOLDER_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type CampusEventListQuery = z.infer<typeof campusEventListQuerySchema>;

/**
 * The gate log's question: one person's passages, from the newest backwards.
 *
 * This schema is the reversal of the ruling above, and the reversal is the point of the tab it serves:
 * the office is asked "when did this student last come in", and that question names a person. So `q` is
 * required and is free text - a student number, a name, or a card UID typed in whatever spelling the
 * plastic carries, which is why it is not run through `normalizeRfidUid` here and cannot produce a 422
 * about a UID. The service canonicalises it only when it normalises, and searches the literal string as
 * a name otherwise.
 *
 * The window is two date-only strings rather than instants for the opposite reason to the visitor book:
 * a `<input type="date">` carries no time and no zone, and the office means "the 3rd of December" in the
 * clock the screen already prints its rows in. The service turns each into the local midnight it names,
 * and `to` into the midnight after it, so a day is included whole without either side guessing a zone.
 *
 * `limit` is the ceiling on a printed sheet, not a page: 500 taps is a term's worth of passages for one
 * student, and the read reports `truncated` rather than a cursor when it bites.
 */
const TIMELINE_MAX_ROWS = 500;
const dayString = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Give a date, such as 2026-12-01.')
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: 'Give a real date, such as 2026-12-01.',
  });

export const campusTimelineQuerySchema = z
  .object({
    q: z.string().trim().min(1, 'Type a student number, a name or a card UID.').max(128),
    from: dayString.optional(),
    to: dayString.optional(),
    limit: z.coerce.number().int().min(1).max(TIMELINE_MAX_ROWS).default(200),
  })
  // An inverted window has an honest answer - no taps - and the office deserves to be told it asked
  // the question backwards rather than shown an empty log it has to work out why.
  .refine((query) => !query.from || !query.to || query.from <= query.to, {
    message: 'The last day needs to be on or after the first day.',
    path: ['to'],
  });
export type CampusTimelineQuery = z.infer<typeof campusTimelineQuerySchema>;

/**
 * The student's own log: the same window and the same ceiling, and no way to ask about anybody else.
 *
 * There is no `q`, and that absence is the whole privacy model of this read. The office's log opens with a
 * search box because the office does not know which record a name belongs to; a learner asking about their
 * own passages already knows, and the system knows it from the signed-in token. A query field here would be
 * a parameter to tamper with, so all a student may say about their own log is which days to run between and
 * how many rows to bring back.
 *
 * `from`/`to` are the timeline's `dayString` for the timeline's reasons, unchanged: the same two boxes, read
 * as the school's own midnights, on a page whose rows print in the same local time. `limit` carries the same
 * ceiling because the sheet is the same sheet - a learner allowed fewer passages than the office gets over
 * the same dates would be handed a shorter version of their own story, and would have no way to notice.
 */
export const campusOwnLogQuerySchema = z
  .object({
    from: dayString.optional(),
    to: dayString.optional(),
    limit: z.coerce.number().int().min(1).max(TIMELINE_MAX_ROWS).default(200),
  })
  // The office's rule restated, with the office's sentence: an inverted window has an honest answer - no
  // taps - and a student who typed the days the wrong way round deserves to be told so.
  .refine((query) => !query.from || !query.to || query.from <= query.to, {
    message: 'The last day needs to be on or after the first day.',
    path: ['to'],
  });
export type CampusOwnLogQuery = z.infer<typeof campusOwnLogQuerySchema>;
