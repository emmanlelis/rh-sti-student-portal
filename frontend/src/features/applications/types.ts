import type {
  ApplicationReadiness,
  ApplicationStatus,
  ApplicationType,
  DocumentType,
  ReviewStatus,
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
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly address: string | null;
  readonly contactNumber: string | null;
  readonly schoolEmail: string | null;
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
  readonly submittedAt: string | null;
  readonly createdAt: string;
  readonly isEditable: boolean;
  readonly information: WireApplicationInformation;
  readonly documents: {
    readonly photo: WireDocumentMetadata | null;
    readonly signature: WireDocumentMetadata | null;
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
};

export type WireApplicationList = {
  readonly items: readonly WireApplication[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};
