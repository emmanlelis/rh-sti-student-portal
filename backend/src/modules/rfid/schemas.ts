import {
  RFID_ASSIGNMENT_STATUSES,
  RFID_CARD_STOCK_STATUSES,
  studentNumberSchema,
} from '@rh-sti/shared';
import { z } from 'zod';

/**
 * Request shapes for the RFID surface.
 *
 * A UID arrives as free text on purpose: the office types it, pastes it from a supplier list, or a
 * scanner acting as a keyboard delivers it with separators and prefixes. `normalizeRfidUid` in
 * @rh-sti/shared is the single place that decides what "the same UID" means, so these schemas bound
 * the raw input and the service normalises it - a schema that pre-canonicalised would be a second
 * normaliser, and two normalisers is how duplicate detection breaks.
 *
 * Nothing here names an actor, a status to write, or a timestamp. Who acts comes from the token,
 * and every status is read from a locked row - a caller that could state either would be writing
 * the register's own record of itself.
 */

/** Raw UID text: long enough for separators and a prefix on a 20-byte UID, bounded against abuse. */
const rawUid = z.string().trim().min(1).max(128);

/**
 * A card is registered as one of two kinds of unissued plastic. Absent means the ordinary case, and the
 * service turns the flag into the row's `stock_status` rather than passing it on, because what the
 * register stores is the status and not the caller's opinion about it.
 */
export const registerRfidCardSchema = z.object({
  uid: rawUid,
  visitorPass: z.boolean().optional(),
});
export type RegisterRfidCardBody = z.infer<typeof registerRfidCardSchema>;

export const rfidCardListQuerySchema = z.object({
  /** Exact search after normalisation - never a LIKE, because rule 6 is about one canonical string. */
  uid: rawUid.optional(),
  /**
   * Which shelf of the office to look at. The assign drawer asks for `in_stock` and nothing else,
   * because that is the one status the office is allowed to hand to a student - `visitor_pass` is
   * unissued but belongs to the front desk, and `disabled` still names the student it was given to.
   */
  stockStatus: z.enum(RFID_CARD_STOCK_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type RfidCardListQuery = z.infer<typeof rfidCardListQuerySchema>;

/**
 * The retired list takes a page and nothing else.
 *
 * No `uid` and no `stockStatus`: the status is what defines the list, and a caller that could set it
 * would be able to ask the retired register for live plastic. The inventory route answers a search;
 * this one answers "what has left service", which is a list to scroll rather than a lookup.
 */
export const rfidRetiredListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type RfidRetiredListQuery = z.infer<typeof rfidRetiredListQuerySchema>;

export const rfidCardIdParamSchema = z.object({ cardId: z.string().uuid() });
export type RfidCardIdParams = z.infer<typeof rfidCardIdParamSchema>;

/**
 * The card is named one of two ways, never both. `uid` is the scanner path the desk has always used:
 * the office reads the plastic in hand and the server normalises it. `cardId` is the shelf path, which
 * exists because the office works from a list of rows - the id is already there, and no retyping of a
 * number is needed. Both land on the
 * same locked row, and the locked row is what decides whether it may go out.
 *
 * The student is named by their number, not by a row id (owner's ruling of 2026-11-23): at the counter
 * the office has the roster card in front of it and types what is printed on it, and no list of
 * students is put on the screen beside the shelf. The format is the shared rule, so a mistyped number
 * is a 422 with the same sentence the sign-up form gives rather than a 404 for a student who exists.
 */
export const assignRfidSchema = z
  .object({
    studentNumber: studentNumberSchema,
    uid: rawUid.optional(),
    cardId: z.string().uuid().optional(),
  })
  .refine((body) => (body.uid === undefined) !== (body.cardId === undefined), {
    message: 'Name the card by its UID or by the inventory row, exactly one of them.',
    path: ['cardId'],
  });
export type AssignRfidBody = z.infer<typeof assignRfidSchema>;

export const rfidAssignmentListQuerySchema = z.object({
  studentId: z.string().uuid().optional(),
  status: z.enum(RFID_ASSIGNMENT_STATUSES).optional(),
  /**
   * Student number or name, partly, as typed at the counter. The card inventory is looked up by UID
   * because a UID names plastic; this ledger names people, and the office finds a credential by the
   * student wearing it.
   */
  search: z.string().trim().min(1).max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
});
export type RfidAssignmentListQuery = z.infer<typeof rfidAssignmentListQuerySchema>;

export const rfidAssignmentIdParamSchema = z.object({ assignmentId: z.string().uuid() });
export type RfidAssignmentIdParams = z.infer<typeof rfidAssignmentIdParamSchema>;

/**
 * The replacement body (ruled): `studentId` is an expected-identity precondition, not authorization.
 * The caller states who they believe holds the predecessor; the locked row has the last word, and a
 * mismatch is a 409 rather than a silent reassignment to somebody else.
 */
export const replaceRfidAssignmentSchema = z.object({
  studentId: z.string().uuid(),
  uid: rawUid,
});
export type ReplaceRfidAssignmentBody = z.infer<typeof replaceRfidAssignmentSchema>;
