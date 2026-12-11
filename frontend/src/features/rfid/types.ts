import type {
  RfidAssignmentStatus,
  RfidCardStockStatus,
  RfidDisplayState,
  StudentAccountStatus,
} from '@rh-sti/shared';

/**
 * The RFID surface as the API returns it.
 *
 * Every UID here is the whole number, byte-paired as the desk reads it - since 2026-11-24 the office
 * searches for a specific card, and a masked number cannot be found or copied back into the box.
 * Dates arrive as ISO strings.
 */

export type WireRfidCard = {
  readonly id: string;
  readonly uidDisplay: string;
  readonly stockStatus: RfidCardStockStatus;
  readonly displayState: RfidDisplayState;
  readonly registeredAt: string;
  readonly retiredAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type WireRfidAssignment = {
  readonly id: string;
  readonly cardId: string;
  readonly studentId: string;
  readonly uidDisplay: string;
  readonly status: RfidAssignmentStatus;
  readonly displayState: RfidDisplayState;
  readonly assignedAt: string;
  readonly retiredAt: string | null;
  readonly lostAt: string | null;
  readonly replacementOfAssignmentId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type WireRfidAssignmentListItem = WireRfidAssignment & {
  readonly studentNumber: string;
  readonly studentName: string;
  /** The holder's account as it reads now; `null` once their account is gone. */
  readonly accountStatus: StudentAccountStatus | null;
};

export type WireRfidCardList = {
  readonly items: readonly WireRfidCard[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/**
 * A retired card, as `GET /rfid-cards/retired` returns it.
 *
 * The inventory row plus the name of the office act that ended it, which the shelf list never carries.
 * `retiredByFullName` is null when the administrator who retired the card has since left the school -
 * the retirement stands and their name does not.
 */
export type WireRetiredRfidCard = WireRfidCard & {
  readonly retiredByFullName: string | null;
};

export type WireRetiredRfidCardList = {
  readonly items: readonly WireRetiredRfidCard[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type WireRfidAssignmentList = {
  readonly items: readonly WireRfidAssignmentListItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** Registration and the two card endings answer with the card as the server now holds it. */
export type WireRfidCardResult = {
  readonly card: WireRfidCard;
};

/**
 * An erasure cannot answer with the card: there is no row left to read. So the receipt is the count of
 * what went with it - the ledger lines, the guest book entries, the gate taps - which is also the only
 * way the office learns that the plastic it retired had a history at all.
 */
export type WireRfidCardPurgeResult = {
  readonly purged: true;
  readonly uidDisplay: string;
  readonly assignmentsErased: number;
  readonly visitsErased: number;
  readonly eventsErased: number;
};

/** An assignment or a retirement/loss answers with the pair the write moved. */
export type WireRfidAssignmentResult = {
  readonly assignment: WireRfidAssignment;
  readonly card: WireRfidCard;
};

/** A replacement reports all three rows it touched, including the closed predecessor. */
export type WireRfidReplaceResult = WireRfidAssignmentResult & {
  readonly predecessor: WireRfidAssignment;
  readonly predecessorCard: WireRfidCard;
};
