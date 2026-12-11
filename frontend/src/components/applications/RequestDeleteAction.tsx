import type { ReactNode } from 'react';

import { useDeleteRequest } from '../../features/applications/use-request-deletion';
import { TwoStepButton } from '../ui/TwoStepButton';

/**
 * Put one request in Recently Deleted.
 *
 * The button is offered wherever a request is listed for the office to work on, and it commits
 * nothing on its own: the server decides, and its answer is either the row disappearing from this
 * list when the queue is re-read or the sentence inside the panel.
 *
 * Nothing here predicts whether the request may be deleted, because at this stage there is nothing to
 * predict - a soft delete is refused only for a request that is already away, and the restore that
 * undoes it lives one screen over. What is *not* offered is the second half of the job: purging the
 * request for good is only ever asked for from Recently Deleted, where it has already been put away.
 */
export function RequestDeleteAction({
  applicationId,
  fullName,
  applicationNumber,
}: {
  readonly applicationId: string;
  readonly fullName: string;
  readonly applicationNumber: string;
}): ReactNode {
  const deletion = useDeleteRequest();

  return (
    <TwoStepButton
      question={`Put ${fullName}'s request ${applicationNumber} in Recently Deleted? It leaves the queue, and ${fullName} can file a new one.`}
      actionLabel="Delete"
      confirmLabel="Move to Recently Deleted"
      pendingLabel="Deleting…"
      isPending={deletion.isPending}
      error={deletion.isError ? deletion.error : null}
      onConfirm={() => deletion.mutate(applicationId)}
      onCancel={() => deletion.reset()}
    />
  );
}
