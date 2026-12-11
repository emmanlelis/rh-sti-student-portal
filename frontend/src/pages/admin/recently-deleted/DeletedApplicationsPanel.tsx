import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import { StatusBadge } from '../../../components/ui/StatusBadge';
import { TwoStepButton } from '../../../components/ui/TwoStepButton';
import type { WireDeletedRequest } from '../../../features/applications/types';
import {
  useDeletedRequests,
  usePurgeRequest,
  useRestoreRequest,
} from '../../../features/applications/use-request-deletion';
import {
  applicationTone,
  formatDateTime,
  formatStatusLabel,
} from '../../../lib/status-presentation';
import { Pager } from './deleted-parts';

/**
 * What the erase reaches, said before the button is pressed.
 *
 * Module constants rather than JSX text: the folder's own test pins these sentences, and prose
 * written inside an element gets re-wrapped by the formatter, which would silently break the pin
 * the next time anyone ran `npm run format`.
 */
const SUPERSEDED_NOTE =
  'The card from this request was itself replaced, so this one stays on file while the newer card is on the record. Delete the request that carries the newer card first.';

const OPEN_FILING_NOTE =
  'A replacement is still open on this request, so this one stays on file while that is being worked. Reject or withdraw the replacement, then delete for good.';

const CARD_NOTE =
  'A card was issued from this request. Deleting for good erases that card and every print attempt recorded against it, along with the paperwork.';

/**
 * The requests the office put away, and the only place either move can be undone.
 *
 * A request gets here from the Delete on Review Queue or on the print desk. Nothing is decided in
 * this folder and nothing leaves it quietly - the row keeps the status it had when it was set aside,
 * so restoring it puts the request back in the queue exactly where the reviewer left it.
 *
 * What changed on 2026-11-30 is the company this button keeps. The earlier version of this comment said
 * Delete forever was asked for here and nowhere else; the retired-Cards shelf and the student's own row
 * in Account Management offer it now too. What is still true is the distinction the tab exists for: on
 * this screen the two buttons sit side by side, one a shelf and the other a shredder, and the erase here
 * stops at the request. The card issued from it goes with it; the account it belongs to does not, and the
 * row on Account Management is where that wider erasure is asked for.
 *
 * The erase refuses when the request's card was itself replaced, since the successor belongs to another
 * request, and while a replacement on the request is still open, since resolving it is what frees the
 * other half. This screen says as much beforehand where it can see the link - it never claims a purge
 * will succeed.
 */
export function DeletedApplicationsPanel({
  setNotice,
}: {
  readonly setNotice: (notice: string | null) => void;
}): ReactNode {
  const [page, setPage] = useState(1);

  const list = useDeletedRequests(page);
  const restore = useRestoreRequest();
  const purge = usePurgeRequest();

  function confirmRestore(item: WireDeletedRequest): void {
    purge.reset();
    restore.mutate(item.applicationId, {
      onSuccess: () => {
        setNotice(
          `${item.fullName}'s request ${item.applicationNumber} is back where it was left, with the status ${formatStatusLabel(item.status)}.`,
        );
      },
    });
  }

  function confirmPurge(item: WireDeletedRequest): void {
    restore.reset();
    purge.mutate(item.applicationId, {
      onSuccess: (result) => {
        setNotice(
          `Deleted ${item.fullName}'s request ${item.applicationNumber} for good.${
            result.cardErased
              ? ' The card issued from it and its print attempts are out of the record too.'
              : ''
          } The student's account is untouched and they can file a new request.`,
        );
      },
    });
  }

  function goPage(next: number): void {
    setPage(next);
    setNotice(null);
  }

  return (
    <>
      {list.isLoading ? <LoadingPanel label="Loading the folder." /> : null}
      {list.isError ? (
        <ErrorPanel error={list.error} context="Recently Deleted applications" />
      ) : null}

      {list.data && list.data.items.length === 0 ? (
        <EmptyPanel>
          Nothing has been put away. Requests deleted from ID applications or the print desk appear
          here until they are restored or purged.
        </EmptyPanel>
      ) : null}

      {list.data && list.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {list.data.items.map((item) => (
            <li
              key={item.applicationId}
              className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface p-4 shadow-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base font-semibold text-ink">{item.fullName}</p>
                  <p className="mt-0.5 text-sm text-ink-muted">
                    {item.applicationNumber} &middot; {item.studentNumber}
                  </p>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    Deleted {formatDateTime(item.deletedAt)}
                    {item.deletedByFullName ? ` by ${item.deletedByFullName}` : ''}
                    {item.submittedAt ? ` · submitted ${formatDateTime(item.submittedAt)}` : ''}
                  </p>
                </div>

                <StatusBadge
                  tone={applicationTone(item.status)}
                  label={formatStatusLabel(item.status)}
                  srPrefix="Status when set aside"
                />
              </div>

              {item.hasSuccessor ? (
                <p className="rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-warning">
                  {SUPERSEDED_NOTE}
                </p>
              ) : item.hasOpenReplacement ? (
                <p className="rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-warning">
                  {OPEN_FILING_NOTE}
                </p>
              ) : item.hasCard ? (
                <p className="rounded-md border border-hairline bg-surface-muted p-2.5 text-xs text-ink-muted">
                  {CARD_NOTE}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={restore.isPending || purge.isPending}
                  onClick={() => confirmRestore(item)}
                  className="rounded-md border border-brand-500 px-3 py-1.5 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:opacity-50"
                >
                  {restore.isPending && restore.variables === item.applicationId
                    ? 'Restoring…'
                    : 'Restore'}
                </button>

                <TwoStepButton
                  question={`Delete ${item.fullName}'s request ${item.applicationNumber} for good? Its photograph, signature and decision history go with it${
                    item.hasCard
                      ? ', along with the card issued from it and every print attempt recorded against that card'
                      : ''
                  }, and nothing here brings them back.`}
                  actionLabel="Delete forever"
                  confirmLabel="Yes, delete for good"
                  pendingLabel="Deleting…"
                  danger
                  isPending={purge.isPending && purge.variables === item.applicationId}
                  error={
                    purge.isError && purge.variables === item.applicationId ? purge.error : null
                  }
                  onConfirm={() => confirmPurge(item)}
                  onCancel={() => purge.reset()}
                />
              </div>

              {restore.isError && restore.variables === item.applicationId ? (
                <ErrorPanel error={restore.error} context="the restore" />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {list.data && list.data.totalPages > 1 ? (
        <Pager
          label="Recently deleted pages"
          page={list.data.page}
          totalPages={list.data.totalPages}
          total={list.data.total}
          noun="stored"
          onPage={goPage}
        />
      ) : null}
    </>
  );
}
