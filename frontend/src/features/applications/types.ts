import type {
  ApplicationReadiness,
  ApplicationSource,
  ApplicationStatus,
  ApplicationType,
  DocumentType,
  EmergencyContact,
  ReviewStatus,
  StudentAccountStatus,
  UserRole,
} from '@rh-sti/shared';

/**
 * The application as it arrives over HTTP.
 *
 * These mirror the backend's response types, with one deliberate difference: a timestamp
 * crosses the wire as an ISO string, never as a `Date`. Re-declaring them here is the price
 * of a browser bundle that imports no server code - so the field names must be changed in
 * both places when the API changes, and the review screens fail loudly rather than quietly
 * reading `undefined`.
 */

export type WireDocumentMetadata = {
  readonly id: string;
  readonly applicationId: string;
  readonly documentType: DocumentType;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly sha256: string;
  readonly version: number;
  readonly isCurrent: boolean;
  readonly reviewStatus: ReviewStatus;
  readonly createdAt: string;
  /** An authenticated API path, not a URL a browser may put in `src`. */
  readonly contentPath: string;
};

export type WireApplicationInformation = {
  readonly fullName: string;
  readonly studentNumber: string;
  readonly grade: string | null;
  readonly section: string | null;
  readonly track: string | null;
  readonly cluster: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
};

/** What an administrator has said about the application, and the latest remark. */
export type WireReviewSummary = {
  readonly photo: ReviewStatus;
  readonly signature: ReviewStatus;
  readonly info: ReviewStatus;
  readonly reason: string | null;
};

export type WireApplication = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly status: ApplicationStatus;
  readonly type: ApplicationType;
  /**
   * The roster row this request was written about, on every read of the row.
   *
   * A screen that acts for the student rather than as them needs it: the counter's manual form
   * attaches the two pictures with `POST /students/:studentId/documents` and writes the emergency
   * contact to the same address, and both name the student rather than the draft.
   */
  readonly studentId: string;
  /**
   * Which door the request came through, and the only thing that excuses a student with no login.
   *
   * `office` is the counter's own filing: an administrator typed the form with the student standing
   * in front of them, so the verified-account rule - which asks for a verdict on an account this
   * student may never have - has nothing to read. The print desk's eligibility preview branches on
   * it for exactly that reason, and the server's `POST /id-records` is what actually decides.
   */
  readonly source: ApplicationSource;
  readonly submittedAt: string | null;
  readonly createdAt: string;
  readonly isEditable: boolean;
  readonly information: WireApplicationInformation;
  /**
   * Whom the school should ring if the student cannot be reached.
   *
   * Deliberately outside `information`, which is the snapshot the application wrote down at the time
   * it was filed. This is the account's live value, read afresh on every request for the row, and
   * `null` for an account that has never named anybody - the same three boxes registration asked
   * for, arriving here so the student's page can prefill them and a reviewer can see them without a
   * second request.
   */
  readonly emergencyContact: EmergencyContact;
  readonly documents: {
    readonly photo: WireDocumentMetadata | null;
    readonly signature: WireDocumentMetadata | null;
    /** Only ever on a replacement: the signed statement that the card is lost. */
    readonly affidavit: WireDocumentMetadata | null;
  };
  readonly readiness: ApplicationReadiness;
  readonly review: WireReviewSummary;
};

/**
 * One recorded transition.
 *
 * There is no administrator id here, and never will be: a student is entitled to know that
 * an administrator decided and what they said, and a second identifier adds nothing to that.
 */
export type WireHistoryEntry = {
  readonly id: string;
  readonly fromStatus: ApplicationStatus;
  readonly toStatus: ApplicationStatus;
  readonly changedByRole: UserRole;
  readonly reason: string | null;
  readonly occurredAt: string;
};

export type WireApplicationDetail = WireApplication & {
  readonly history: readonly WireHistoryEntry[];
  /**
   * The applicant's account as it reads today, not as it read when they pressed Submit.
   *
   * Detail-only and outside `information`, which is the snapshot the card is cut from - the same
   * live/not-copied rule `emergencyContact` follows. `null` is an answer, not a gap: the roster row
   * behind this application has never registered an account.
   */
  readonly accountStatus: StudentAccountStatus | null;
};

export type WireApplicationList = {
  readonly items: readonly WireApplication[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/**
 * One request in Recently Deleted.
 *
 * A row of its own rather than a `WireApplication` with a flag, because the folder is not a view of
 * the application: the office needs to know who put it there and when, and does not need the
 * readiness checklist or the three verdicts of a request nobody is going to review again.
 *
 * `hasCard`, `hasSuccessor` and `hasOpenReplacement` come from the same read as the row itself so the
 * folder can say how far the erasure reaches before the button is pressed. They are a courtesy, not a
 * gate - a card cut between this read and that click is answered 409, and the refusal's own words are
 * shown.
 */
export type WireDeletedRequest = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly studentId: string;
  readonly studentNumber: string;
  readonly fullName: string;
  readonly status: ApplicationStatus;
  readonly submittedAt: string | null;
  readonly deletedAt: string;
  /** Null once the administrator who deleted it has themselves been deleted. */
  readonly deletedByFullName: string | null;
  /** Whether a card was cut from this request, which Delete forever erases along with it. */
  readonly hasCard: boolean;
  /** Whether that card was itself superseded - one of the two cases Delete forever refuses. */
  readonly hasSuccessor: boolean;
  /** Whether a replacement is still open on this request - the other case it refuses. */
  readonly hasOpenReplacement: boolean;
};

export type WireDeletedList = {
  readonly items: readonly WireDeletedRequest[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/** Where the request stands after a delete or a restore - the same two words the server answers with. */
export type WireDeletionResult = {
  readonly applicationId: string;
  readonly state: 'deleted' | 'restored';
};

export type WirePurgeResult = {
  readonly purged: true;
  readonly applicationNumber: string;
  /** Whether the erase also removed a card issued from this request, which the notice says. */
  readonly cardErased: boolean;
};
