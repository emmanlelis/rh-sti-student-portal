import type {
  CampusDirection,
  CampusHolderKind,
  CampusOutcome,
  CampusRefusal,
} from '@rh-sti/shared';

/**
 * The gate's feed as the API returns it.
 *
 * The shape is `CampusFeedItem` from `backend/src/modules/campus/service.ts` with the dates turned
 * back into the ISO strings the wire carries, and the `@rh-sti/shared` enums kept as enums rather than
 * restated as strings: a refusal the backend can write and this file cannot name is a compile error
 * here, which is the cheaper place to find it than on a monitor nobody looked at.
 *
 * Three pairs are deliberate, and each is the screen's copy rather than the database's:
 *
 * - `direction` and `directionLabel` - the colour comes from the first, the two capital letters read
 *   from across a corridor come from the second, and both come from one device row;
 * - `refusal` and `refusalMessage` - the same sentence the reader at the door was given, so a person
 *   standing in the queue and the office watching the screen read one wording and not two;
 * - `holderKind: null` beside a row that still carries a UID - the plastic was answered at the gate
 *   but nobody behind it can be named, either because the card was never the school's or because the
 *   record it pointed at is gone. The row is still news; only the name is missing.
 */
export type WireCampusEventItem = {
  readonly id: string;
  readonly occurredAt: string;
  readonly direction: CampusDirection;
  readonly directionLabel: string;
  readonly outcome: CampusOutcome;
  readonly refusal: CampusRefusal | null;
  readonly refusalMessage: string | null;
  readonly uidDisplay: string;
  readonly deviceName: string;
  readonly deviceLocation: string | null;
  readonly holderKind: CampusHolderKind | null;
  readonly holderLabel: string | null;
  readonly holderName: string | null;
  readonly studentNumber: string | null;
  readonly host: string | null;
  readonly purpose: string | null;
  readonly hasPhotograph: boolean;
  /** The id the avatar's bytes are fetched with, and only ever a student's own row. */
  readonly photoStudentId: string | null;
};

export type WireCampusFeed = {
  readonly items: readonly WireCampusEventItem[];
  /** The newest tap's time, so a quiet screen can be told apart from a dead refresh. */
  readonly latestAt: string | null;
};

/**
 * One row of the gate log: the wall's row, plus the three facts a printed sheet needs and a poll does
 * not.
 *
 * `holderId` is what the pages are grouped by on paper - a surname search can answer for two learners,
 * and a sheet that printed them as one person's timeline would be a fabrication. `course` and
 * `yearLevel` are the roster's own class line, filled only for a student: a visitor has none, and a
 * card the gate refused has nobody at all.
 */
export type WireCampusLogItem = WireCampusEventItem & {
  readonly holderId: string | null;
  readonly course: string | null;
  readonly yearLevel: string | null;
};

export type WireCampusTimeline = {
  readonly items: readonly WireCampusLogItem[];
  /** True when the ceiling cut the log short, so the screen says so instead of implying it is all. */
  readonly truncated: boolean;
};
