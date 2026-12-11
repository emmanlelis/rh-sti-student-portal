import { useState } from 'react';
import type { ReactNode } from 'react';

import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import { StatusBadge } from '../../../components/ui/StatusBadge';
import { VerifiedMark } from '../../../components/ui/VerifiedMark';
import {
  RFID_ASSIGNMENT_FILTERS,
  assignmentActionsFor,
  assignmentNoteFor,
  uidError,
  type RfidAssignmentAction,
} from '../../../features/rfid/rfid-actions';
import type { WireRfidAssignmentListItem } from '../../../features/rfid/types';
import {
  useReplaceRfidAssignment,
  useReportRfidLost,
  useRetireRfidAssignment,
  useRfidAssignments,
} from '../../../features/rfid/use-rfid';
import {
  formatDateTime,
  isVerifiedAccount,
  rfidDisplayTone,
} from '../../../lib/status-presentation';
import { ConfirmPanel, Pager, actionButton } from './rfid-parts';

/**
 * The credential ledger: who wears a card, and how a row ends.
 *
 * The list is searched by the student wearing the credential, because this register names people where
 * the inventory names plastic - the counter has a student in front of it. The status filter stands
 * beside it, because the office wants the live row among the ones this student has already ended.
 *
 * A replacement is made here, not by handing a second card to a holder from the assign screen: the row
 * is named by its assignment id, the new UID is the only input, and the predecessor is closed as
 * replaced and kept rather than erased. Reporting a credential lost is the ledger's own move, and the
 * card row's Write-off is the register's; the two say the same sentence about the student.
 */

type AssignmentConfirmation = {
  readonly item: WireRfidAssignmentListItem;
  readonly action: RfidAssignmentAction;
};

export function AssignmentsPanel({
  setNotice,
}: {
  readonly setNotice: (notice: string | null) => void;
}): ReactNode {
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');

  const [replacing, setReplacing] = useState<WireRfidAssignmentListItem | null>(null);
  const [confirming, setConfirming] = useState<AssignmentConfirmation | null>(null);

  const assignments = useRfidAssignments({
    page,
    ...(statusFilter ? { status: statusFilter as WireRfidAssignmentListItem['status'] } : {}),
    ...(appliedSearch ? { search: appliedSearch } : {}),
  });

  const replace = useReplaceRfidAssignment();
  const retireAssignment = useRetireRfidAssignment();
  const reportLost = useReportRfidLost();

  function closePanels(): void {
    replace.reset();
    retireAssignment.reset();
    reportLost.reset();
    setReplacing(null);
    setConfirming(null);
  }

  function startAssignmentAction(
    item: WireRfidAssignmentListItem,
    action: RfidAssignmentAction,
  ): void {
    closePanels();
    setNotice(null);
    if (action.kind === 'replace') setReplacing(item);
    else setConfirming({ item, action });
  }

  function submitReplace(item: WireRfidAssignmentListItem, uid: string): void {
    replace.mutate(
      { assignmentId: item.id, studentId: item.studentId, uid },
      {
        onSuccess: (result) => {
          closePanels();
          setNotice(
            `Replaced the credential for ${item.studentName}: ${result.assignment.uidDisplay} is now live, and the predecessor is kept.`,
          );
        },
      },
    );
  }

  function confirmAction(confirmation: AssignmentConfirmation): void {
    const settled = {
      onSuccess: () => {
        setConfirming(null);
        setNotice(
          `${confirmation.action.completion}: ${confirmation.item.studentName} (${confirmation.item.uidDisplay}).`,
        );
      },
    };
    if (confirmation.action.kind === 'retire') {
      retireAssignment.mutate({ assignmentId: confirmation.item.id }, settled);
    } else {
      reportLost.mutate({ assignmentId: confirmation.item.id }, settled);
    }
  }

  const confirmMutation = confirming?.action.kind === 'retire' ? retireAssignment : reportLost;

  return (
    <section aria-labelledby="rfid-assignments-heading" className="flex flex-col gap-4">
      <h2 id="rfid-assignments-heading" className="text-lg font-semibold text-ink">
        Assignments
      </h2>

      <div className="flex flex-wrap items-end justify-between gap-3">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setAppliedSearch(searchInput.trim());
            setPage(1);
          }}
        >
          <label className="text-sm text-ink" htmlFor="rfid-search-assignments">
            Search by student
            <input
              id="rfid-search-assignments"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Student number or name, partly"
              maxLength={120}
              className="mt-1 block w-64 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
            />
          </label>
          <button
            type="submit"
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-brand-50"
          >
            Search
          </button>
          {appliedSearch ? (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setAppliedSearch('');
                setPage(1);
              }}
              className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
            >
              Clear
            </button>
          ) : null}
        </form>

        <label className="flex items-center gap-2 text-sm text-ink">
          Status
          <select
            value={statusFilter}
            onChange={(event) => {
              setStatusFilter(event.target.value);
              setPage(1);
            }}
            className="rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          >
            {RFID_ASSIGNMENT_FILTERS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {assignments.isPending ? (
        <LoadingPanel label="Loading the assignments." />
      ) : assignments.error ? (
        <ErrorPanel error={assignments.error} context="the RFID assignments" />
      ) : assignments.data && assignments.data.items.length === 0 ? (
        <EmptyPanel>No assignments in this view yet.</EmptyPanel>
      ) : (
        <ul className="flex flex-col gap-3">
          {assignments.data?.items.map((item) => {
            const replaceOpen = replacing?.id === item.id;
            const targeted = confirming?.item.id === item.id ? confirming.action : null;
            return (
              <AssignmentRow
                key={item.id}
                item={item}
                replaceOpen={replaceOpen}
                targeted={targeted}
                pending={replaceOpen ? replace.isPending : (confirmMutation?.isPending ?? false)}
                error={replaceOpen ? replace.error : targeted ? confirmMutation?.error : null}
                onAct={(action) => startAssignmentAction(item, action)}
                onReplaceSubmit={(uid) => submitReplace(item, uid)}
                onReplaceCancel={() => {
                  setReplacing(null);
                  replace.reset();
                }}
                onConfirm={() => {
                  if (confirming) confirmAction(confirming);
                }}
                onConfirmCancel={() => setConfirming(null)}
              />
            );
          })}
        </ul>
      )}

      {assignments.data ? (
        <Pager
          label="Assignment pages"
          page={assignments.data.page}
          totalPages={assignments.data.totalPages}
          total={assignments.data.total}
          noun="assignments"
          onPage={setPage}
        />
      ) : null}
    </section>
  );
}

function AssignmentRow({
  item,
  replaceOpen,
  targeted,
  pending,
  error,
  onAct,
  onReplaceSubmit,
  onReplaceCancel,
  onConfirm,
  onConfirmCancel,
}: {
  readonly item: WireRfidAssignmentListItem;
  readonly replaceOpen: boolean;
  readonly targeted: RfidAssignmentAction | null;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onAct: (action: RfidAssignmentAction) => void;
  readonly onReplaceSubmit: (uid: string) => void;
  readonly onReplaceCancel: () => void;
  readonly onConfirm: () => void;
  readonly onConfirmCancel: () => void;
}): ReactNode {
  const actions = assignmentActionsFor(item.status);
  const note = assignmentNoteFor(item.status);
  const open = replaceOpen || targeted !== null;
  const endedAt = item.lostAt ?? item.retiredAt;

  return (
    <li className="rounded-lg border border-hairline bg-surface p-4 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-base font-semibold text-ink">
            {item.studentName}
            {isVerifiedAccount(item.accountStatus) ? <VerifiedMark /> : null}
          </p>
          <p className="mt-0.5 text-sm text-ink-muted">
            {item.studentNumber} &middot; <span className="font-mono">{item.uidDisplay}</span>
          </p>
          <p className="mt-0.5 text-xs text-ink-muted">
            Assigned {formatDateTime(item.assignedAt)}
            {endedAt ? ` · ended ${formatDateTime(endedAt)}` : ''}
            {item.replacementOfAssignmentId ? ' · a replacement' : ''}
          </p>
        </div>

        <div className="flex flex-col items-end gap-2">
          <StatusBadge
            tone={rfidDisplayTone(item.displayState)}
            label={item.displayState}
            srPrefix="Assignment"
          />
          {!open ? (
            <div className="flex gap-2">
              {actions.map((action) => (
                <button
                  key={action.kind}
                  type="button"
                  aria-label={`${action.label} the credential of ${item.studentName}`}
                  onClick={() => onAct(action)}
                  className={actionButton(action.tone)}
                >
                  {action.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {note && !open ? <p className="mt-2 text-xs text-ink-muted">{note}</p> : null}

      {replaceOpen ? (
        <ReplacePanel
          item={item}
          pending={pending}
          error={error}
          onSubmit={onReplaceSubmit}
          onCancel={onReplaceCancel}
        />
      ) : null}

      {targeted ? (
        <ConfirmPanel
          title={`${targeted.label} the credential of ${item.studentName} (${item.uidDisplay})?`}
          action={targeted}
          pending={pending}
          error={error}
          onConfirm={onConfirm}
          onCancel={onConfirmCancel}
        />
      ) : null}
    </li>
  );
}

/** The new card's UID is the only input: the student is fixed by the assignment being replaced. */
function ReplacePanel({
  item,
  pending,
  error,
  onSubmit,
  onCancel,
}: {
  readonly item: WireRfidAssignmentListItem;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onSubmit: (uid: string) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const [uid, setUid] = useState('');
  const [attempted, setAttempted] = useState(false);

  function press(): void {
    if (uidError(uid)) {
      setAttempted(true);
      return;
    }
    onSubmit(uid);
  }

  return (
    <div className="mt-3 rounded-md border border-hairline bg-brand-50/40 p-3">
      <p className="text-sm text-ink">
        <span className="font-semibold">Replace the credential of {item.studentName}.</span>{' '}
        {item.uidDisplay} is closed as replaced and its card retired; the new card becomes the live
        one. The predecessor is kept, not erased.
      </p>

      <label className="mt-2 block text-sm text-ink" htmlFor={`rfid-replace-uid-${item.id}`}>
        UID of the new card
        <input
          id={`rfid-replace-uid-${item.id}`}
          value={uid}
          onChange={(event) => setUid(event.target.value)}
          placeholder="Must already be registered and in stock"
          maxLength={128}
          className="mt-1 block w-64 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
        />
      </label>
      {attempted && uidError(uid) ? (
        <p role="alert" className="mt-1 text-xs text-danger">
          {uidError(uid)}
        </p>
      ) : null}

      {error ? (
        <div className="mt-2">
          <ErrorPanel error={error} context="the replacement" />
        </div>
      ) : null}

      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={press}
          className={actionButton('success')}
        >
          {pending ? 'Working…' : 'Replace'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
