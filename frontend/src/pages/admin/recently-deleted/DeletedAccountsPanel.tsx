import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import { StatusBadge } from '../../../components/ui/StatusBadge';
import { TwoStepButton } from '../../../components/ui/TwoStepButton';
import { PURGE_CONSEQUENCE, purgeNotice } from '../../../features/accounts/account-list';
import type { WireDeletedAccountItem } from '../../../features/accounts/types';
import {
  useAccountPurge,
  useAccountRestore,
  useDeletedAccounts,
} from '../../../features/accounts/use-accounts';
import { accountTone, formatDateTime, formatStatusLabel } from '../../../lib/status-presentation';
import { OrderedBy, Pager } from './deleted-parts';

/**
 * What the tab says about its own two buttons, and about the rows that have neither.
 *
 * Module constants rather than JSX text: this folder's test pins these sentences, and prose written
 * inside an element gets re-wrapped by the formatter, which would silently break the pin the next time
 * anyone ran `npm run format`.
 */
const SHELF_NOTE =
  'A withdrawn account keeps everything the student filed. Restore puts the roster row back and leaves the verification status as it was; Delete forever destroys the account and every record it owns, and only the entry here survives.';

const ERASED_NOTE =
  'This entry has no account left to bring back. The rows behind it were erased for good, so what is listed here is the record of the withdrawal - the name, the number and who ordered it - and nothing more.';

/**
 * The accounts the office withdrew, newest deletion first, and the only place a withdrawal is undone.
 *
 * A row gets here from the Delete on Account Management, which since 2026-11-30 hides the student rather
 * than destroying them. Both moves this tab offers act on the student's own row, which is why each entry
 * carries `studentId`; the shelf reads the ledger because the roster hides the very row it lists.
 *
 * `restorable` is what separates a shelf from a graveyard. An account that is only withdrawn has a row to
 * uncover, so both buttons are offered. An entry whose student was erased - or one written before the soft
 * delete existed, when the route deleted outright - names a row that is not anywhere to restore, so it
 * shows the ledger and says so, rather than offering a button the API would answer with a 404.
 *
 * Neither button is decided here. Restore refuses a row nobody withdrew, the erase refuses plastic that
 * has to go first, and the server makes both calls under one lock; this screen states the consequence
 * beforehand and reports the answer afterwards.
 */
export function DeletedAccountsPanel({
  setNotice,
}: {
  readonly setNotice: (notice: string | null) => void;
}): ReactNode {
  const [page, setPage] = useState(1);

  const list = useDeletedAccounts(page);
  const restore = useAccountRestore();
  const purge = useAccountPurge();

  function confirmRestore(item: WireDeletedAccountItem): void {
    purge.reset();
    restore.mutate(
      { studentId: item.studentId },
      {
        onSuccess: () => {
          setNotice(
            `${item.fullName} (${item.studentNumber}) is back on the roster as ${formatStatusLabel(item.accountStatus)}. Their sign-ins stay closed, so the student has to log in again.`,
          );
        },
      },
    );
  }

  function confirmPurge(item: WireDeletedAccountItem): void {
    restore.reset();
    purge.mutate(
      { studentId: item.studentId },
      {
        onSuccess: (result) => {
          setNotice(purgeNotice(item.fullName, item.studentNumber, result));
        },
      },
    );
  }

  function goPage(next: number): void {
    setPage(next);
    setNotice(null);
  }

  return (
    <>
      {list.isLoading ? <LoadingPanel label="Loading the deletion ledger." /> : null}
      {list.isError ? <ErrorPanel error={list.error} context="Recently Deleted accounts" /> : null}

      <p className="rounded-md border border-hairline bg-surface-muted p-2.5 text-xs text-ink-muted">
        {SHELF_NOTE}
      </p>

      {list.data && list.data.items.length === 0 ? (
        <EmptyPanel>
          No account has been withdrawn. Deleting one from Account Management closes its sign-ins
          and hides the roster row, and the entry you would see here appears until it is restored or
          erased.
        </EmptyPanel>
      ) : null}

      {list.data && list.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {list.data.items.map((item) => (
            <li
              key={item.id}
              className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface p-4 shadow-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base font-semibold text-ink">{item.fullName}</p>
                  <p className="mt-0.5 text-sm text-ink-muted">
                    {item.studentNumber} &middot; {item.email}
                  </p>
                  <OrderedBy
                    verb="Deleted"
                    at={formatDateTime(item.deletedAt)}
                    by={item.deletedByFullName}
                  />
                </div>

                <StatusBadge
                  tone={accountTone(item.accountStatus)}
                  label={formatStatusLabel(item.accountStatus)}
                  srPrefix="Account status when deleted"
                />
              </div>

              {item.restorable ? (
                <>
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      disabled={restore.isPending || purge.isPending}
                      onClick={() => confirmRestore(item)}
                      className="rounded-md border border-brand-500 px-3 py-1.5 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50 disabled:opacity-50"
                    >
                      {restore.isPending && restore.variables?.studentId === item.studentId
                        ? 'Restoring…'
                        : 'Restore'}
                    </button>

                    <TwoStepButton
                      question={`Delete ${item.fullName}'s account for good? ${PURGE_CONSEQUENCE}`}
                      actionLabel="Delete forever"
                      confirmLabel="Yes, delete for good"
                      pendingLabel="Deleting…"
                      danger
                      isPending={purge.isPending && purge.variables?.studentId === item.studentId}
                      error={
                        purge.isError && purge.variables?.studentId === item.studentId
                          ? purge.error
                          : null
                      }
                      onConfirm={() => confirmPurge(item)}
                      onCancel={() => purge.reset()}
                    />
                  </div>

                  {restore.isError && restore.variables?.studentId === item.studentId ? (
                    <ErrorPanel error={restore.error} context="the restore" />
                  ) : null}
                </>
              ) : (
                <p className="rounded-md border border-hairline bg-surface-muted p-2.5 text-xs text-ink-muted">
                  {ERASED_NOTE}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {list.data && list.data.totalPages > 1 ? (
        <Pager
          label="Recently deleted account pages"
          page={list.data.page}
          totalPages={list.data.totalPages}
          total={list.data.total}
          noun="withdrawn"
          onPage={goPage}
        />
      ) : null}
    </>
  );
}
