import type { VisitorIdType, VisitorPassStatus, VisitorWindowState } from '@rh-sti/shared';

/**
 * The visitor book as the API returns it.
 *
 * The shape is `VisitorPassView` from `backend/src/modules/visitors/service.ts` with the dates turned
 * back into the ISO strings the wire carries. Three fields are worth reading before using them:
 *
 * - `status` and `displayLabel` are not the same claim. A pass whose window ran out at noon while the
 *   office was at lunch is still `active` in the table - nobody ended it - and reads `Expired` here.
 *   The screen shows the second and never the first, because the desk asked "is this person still in
 *   the building", not "did somebody press a button".
 * - `readAt` is the server's instant that `windowState` and `displayLabel` were judged against. The
 *   browser's clock is not consulted for either, so a desk machine running slow sees the same word the
 *   gate would have used.
 * - `presentedIdNumberMasked` is the only form of the number this row has, and the only form any list
 *   carries. The whole number exists on the wire in exactly one response - `WireVisitorPassDetail`
 *   below - because an ID number is a live credential and the book is a screen a queue stands in front
 *   of. Nothing here holds a full number to lose.
 *
 * `canClose` and `canRecordIdReturn` are the writes' own preconditions rather than hints: only an open
 * pass has an ending to record, and only a revoked visit whose document is still in the drawer has a
 * collection to stamp. The guards in the database say so even when this row is stale.
 */
export type WireVisitorPass = {
  readonly id: string;
  readonly fullName: string;
  readonly host: string;
  readonly purpose: string;
  readonly rfidCardId: string;
  readonly uidDisplay: string;
  readonly presentedIdType: VisitorIdType | null;
  readonly presentedIdNumberMasked: string | null;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly status: VisitorPassStatus;
  readonly windowState: VisitorWindowState;
  readonly displayLabel: string;
  readonly closedAt: string | null;
  readonly issuedByName: string | null;
  readonly closedByName: string | null;
  readonly idReturnedAt: string | null;
  readonly idReturnedByName: string | null;
  readonly idHeld: boolean;
  readonly readAt: string;
  readonly canClose: boolean;
  readonly canRecordIdReturn: boolean;
};

/**
 * `GET /visitors/:id` - the same row, with the number itself beside the mask.
 *
 * `presentedIdNumber` appears in no other response, so this type appears in no other read: a list can
 * not leak what its rows were never given. The mask travels along so a panel that shows the field
 * twice renders both without recomputing it.
 */
export type WireVisitorPassDetail = WireVisitorPass & {
  readonly presentedIdNumber: string | null;
};

export type WireVisitorList = {
  readonly items: readonly WireVisitorPass[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** The detail read, with the one field the list view does not carry. */
export type WireVisitorDetailResult = {
  readonly pass: WireVisitorPassDetail;
};

/** Issuing and the three writes that follow answer with the pass as the book now holds it. */
export type WireVisitorPassResult = {
  readonly pass: WireVisitorPass;
};
