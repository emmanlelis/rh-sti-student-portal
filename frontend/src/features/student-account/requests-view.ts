import type { ApplicationType } from '@rh-sti/shared';

import type { WireApplication } from '../applications/types';
import { formatDateTime } from '../../lib/status-presentation';
import { infoRow } from './profile-view';
import type { InfoRow } from './profile-view';

/**
 * The student's own requests, sorted into what has been sent and what has not.
 *
 * The list arrives newest first from the API, which is the order the student wants: the request they
 * are waiting on is at the top. What is not kept here is any guess about how far a request has got -
 * the status badge is the backend's word, and this file only decides which box it belongs in.
 *
 * A draft is shown apart rather than hidden. It is a row the student may believe they sent, and a
 * page that quietly leaves it out would tell them they have nothing when the truth is that the
 * application is still sitting unsent on the form.
 */

export type RequestGroups = {
  readonly submitted: readonly WireApplication[];
  readonly drafts: readonly WireApplication[];
};

export function partitionRequests(items: readonly WireApplication[]): RequestGroups {
  const submitted: WireApplication[] = [];
  const drafts: WireApplication[] = [];

  for (const application of items) {
    (application.status === 'draft' ? drafts : submitted).push(application);
  }

  return { submitted, drafts };
}

/** The two words the student uses for a request, rather than the column's vocabulary. */
export function requestTypeLabel(type: ApplicationType): string {
  return type === 'replacement' ? 'Replacement card' : 'First ID';
}

/** The snapshot this request wrote down, which is what the card was printed from. */
export function requestOverviewRows(application: WireApplication): readonly InfoRow[] {
  const { information } = application;

  return [
    infoRow('Grade', information.grade),
    infoRow('Section', information.section),
    infoRow('Tracks', information.track),
    infoRow('Cluster', information.cluster),
    infoRow('Address', information.address),
    infoRow('Contact number', information.contactNumber),
  ];
}

/** When the office got the request - or when it was started, while it is still nobody's to judge. */
export function requestDateLabel(application: WireApplication): string {
  return application.submittedAt
    ? `Submitted ${formatDateTime(application.submittedAt)}`
    : `Started ${formatDateTime(application.createdAt)}`;
}
