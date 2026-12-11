import type { WireApplicationDetail } from '../applications/types';
import type { WireCardBackDefaults, WireIdRecord } from '../id-records/types';

/**
 * The student's own cards and the replacement request they can file, as the API describes them.
 *
 * `GET /me` is the read a student may make about themselves with nothing in the path to guess, so
 * the card a replacement is filed against comes from here rather than from the office's queue - and
 * it describes a card with `WireIdRecord`, the same shape the queue uses, because it is the same row.
 * Timestamps cross the wire as ISO strings, never as `Date` objects, as everywhere else here.
 */

export type WireStudentMe = {
  readonly student: {
    readonly id: string;
    readonly studentNumber: string;
    readonly fullName: string;
    readonly course: string | null;
    readonly yearLevel: string | null;
  };
  readonly idRecords: readonly WireIdRecord[];
  readonly liveIdRecord: WireIdRecord | null;
  /**
   * What the school prints where a card's own back is blank.
   *
   * A card's three back parts are nullable precisely so they can mean "the school's answer", and the
   * school's answer lives on one row nobody owns. It comes with this read because the student who
   * draws their released card needs the same ink the plastic carries.
   */
  readonly cardBackDefaults: WireCardBackDefaults;
};

/** What `POST /replacement-requests` accepts: the card, the reason, and nothing else. */
export type WireOpenReplacementRequest = {
  readonly idRecordId: string;
  readonly reasonType: string;
  readonly reasonDetail?: string;
};

/** The ledger row the request creates. `open` until the office or the student closes it. */
export type WireReplacementRequest = {
  readonly id: string;
  readonly studentId: string;
  readonly idRecordId: string;
  readonly resultingApplicationId: string;
  readonly reasonType: string;
  readonly reasonDetail: string | null;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type WireOpenReplacementResult = {
  readonly request: WireReplacementRequest;
  readonly application: WireApplicationDetail;
};
