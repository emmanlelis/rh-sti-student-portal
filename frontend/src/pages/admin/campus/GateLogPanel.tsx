import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { eventTone, logIdentityLines, tapHeadline } from '../../../features/campus/feed-display';
import {
  GATE_LOG_CONTEXT_CLASS,
  buildLogPages,
  searchLine,
} from '../../../features/campus/gate-log';
import {
  CAMPUS_LOG_LIMIT,
  useCampusTimeline,
  type CampusLogQuery,
} from '../../../features/campus/use-campus';
import type { WireCampusLogItem } from '../../../features/campus/types';
import { browserCanPrint } from '../../../features/print-id/print-layout';
import { useSession } from '../../../features/auth/session';
import { GateLogSheet } from '../../../components/campus/GateLogSheet';
import { formatDateTime } from '../../../lib/status-presentation';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../../components/ui/feedback';
import { StatusBadge } from '../../../components/ui/StatusBadge';

/**
 * The gate log: everyone the gates read, for one person the office names.
 *
 * The wall on the other tab answers "who is in the building"; this answers the question a wall was
 * deliberately built not to ask - *when did this student come in, and did they ever leave*. Three
 * boxes, because that is the whole of the question: a name, a student number or the number on the
 * plastic, and the two days the office wants bounded. Anything narrower (a door, an outcome) is a
 * filter on a list the office already reads on the wall, and a printed sheet has to be readable
 * without one.
 *
 * Three rules the panel keeps for itself:
 *
 * - **Nothing is read until a search is pressed.** The query is a question, not a page of work, and a
 *   tab that fetched five hundred rows the moment it mounted is the most expensive screen in the
 *   system for a fact nobody asked for.
 * - **The list is what the sheet prints.** Same rows, same ceiling, so the office never reads forty
 *   passages and hands the registrar a document about twenty of them. Only the order differs, and it
 *   differs on purpose: the screen is newest first and the sheet runs each subject's day from the top.
 * - **The sheet exists before the button is pressed.** `window.print()` takes the page as it stands, so
 *   a log built at the moment of printing is a log that prints as whatever was on the screen before it.
 *
 * A search is answered newest first, which is the opposite of a timeline: the office asking about one
 * learner wants the latest thing they did, and the sheet re-orders into chronological order because
 * paper is read from the top.
 */

const EMPTY_QUERY: CampusLogQuery = { term: '', from: '', to: '' };

export function GateLogPanel(): ReactNode {
  const [draft, setDraft] = useState<CampusLogQuery>(EMPTY_QUERY);
  const [applied, setApplied] = useState<CampusLogQuery | null>(null);

  const log = useCampusTimeline(applied);
  const items = log.data?.items ?? [];
  const pages = useMemo(() => buildLogPages(items), [items]);

  /** Rows on the screen means a sheet to print; nothing searched means nothing for Ctrl+P to take. */
  const printable = applied !== null && pages.length > 0;

  const { user } = useSession();
  const printedBy = user?.fullName ?? 'the campus desk';
  const stampRef = useRef<HTMLSpanElement | null>(null);

  const canPrint = browserCanPrint(window.print);

  const searching = applied !== null && draft.term.trim() !== applied.term.trim();

  function submit(): void {
    const term = draft.term.trim();
    setApplied(term.length === 0 ? null : { ...draft, term });
  }

  function clear(): void {
    setDraft(EMPTY_QUERY);
    setApplied(null);
  }

  // The rules that hide the rest of the application are armed only while a log is on this screen, and
  // only for as long as it is. Ctrl+P on any other section prints that section, as it always did.
  useEffect(() => {
    if (!printable) return;

    document.body.classList.add(GATE_LOG_CONTEXT_CLASS);
    return () => {
      document.body.classList.remove(GATE_LOG_CONTEXT_CLASS);
    };
  }, [printable]);

  // Ctrl+P has to stamp the print line too, or the sheet a parent is handed says nothing about when it
  // came out of the machine. The event fires before the browser lays the pages out, so the write lands.
  useEffect(() => {
    if (!printable) return;

    function stamp(): void {
      stampPrintLine(stampRef.current, printedBy);
    }

    window.addEventListener('beforeprint', stamp);
    return () => {
      window.removeEventListener('beforeprint', stamp);
    };
  }, [printable, printedBy]);

  function pressPrint(): void {
    if (!browserCanPrint(window.print)) return;

    stampPrintLine(stampRef.current, printedBy);
    window.print();
  }

  return (
    <div className="flex flex-col gap-5">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label className="text-sm text-ink" htmlFor="gate-log-term">
          Student number, name or card number
          <input
            id="gate-log-term"
            value={draft.term}
            onChange={(event) => setDraft({ ...draft, term: event.target.value })}
            placeholder="Type part of a name, a number or a UID"
            maxLength={128}
            autoComplete="off"
            className="mt-1 block w-80 rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm"
          />
        </label>

        <label className="text-sm text-ink" htmlFor="gate-log-from">
          From
          <input
            id="gate-log-from"
            type="date"
            value={draft.from}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })}
            className="mt-1 block rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm tabular-nums"
          />
        </label>

        <label className="text-sm text-ink" htmlFor="gate-log-to">
          To
          <input
            id="gate-log-to"
            type="date"
            value={draft.to}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
            className="mt-1 block rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm tabular-nums"
          />
        </label>

        <button
          type="submit"
          disabled={draft.term.trim().length === 0}
          className="rounded-md border border-brand-700 bg-brand-700 px-3.5 py-1.5 text-sm font-medium text-white transition-colors hover:bg-brand-900 disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-muted disabled:text-ink-muted"
        >
          Search
        </button>

        {applied ? (
          <button
            type="button"
            onClick={clear}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-surface-muted"
          >
            Clear
          </button>
        ) : null}
      </form>

      <p className="text-sm text-ink-muted">
        Both days are optional. Left empty, the log runs from the first tap the gate ever recorded;
        given, a day counts whole from its own midnight. Refused taps are listed with the accepted
        ones - a stranger's card at the door is the news the office wants from a log.
      </p>

      {searching ? (
        <p className="text-xs text-ink-muted">
          The box holds a different search from the one below. Press Search to run it.
        </p>
      ) : null}

      {applied === null ? (
        <EmptyPanel>
          Nothing has been asked yet. Type a student number, a name, or the number on a card - part
          of any of them is enough - and every gate reading of that person appears here, newest
          first.
        </EmptyPanel>
      ) : null}

      {log.isFetching ? <LoadingPanel label="Loading the gate log." /> : null}
      {log.isError ? <ErrorPanel error={log.error} context="the gate log" /> : null}

      {applied && log.data && items.length === 0 ? (
        <EmptyPanel>
          {`No gate has read anything for “${applied.term}”${windowOf(applied)}. ` +
            'A name has to match the roster the account was made from, and a card number is matched ' +
            'however the office spells it - dashes, colons or plain digits.'}
        </EmptyPanel>
      ) : null}

      {log.data && items.length > 0 && applied ? (
        <>
          <section className="rounded-lg border border-hairline bg-surface shadow-xs">
            <h2 className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline px-4 py-2.5 text-sm font-semibold text-ink">
              <span>Gate log</span>

              <span className="flex flex-wrap items-center gap-3">
                <span className="text-xs font-normal tabular-nums text-ink-muted">
                  {`${pages.length} ${pages.length === 1 ? 'subject' : 'subjects'} · ${
                    items.length
                  } ${items.length === 1 ? 'passage' : 'passages'} · newest first`}
                </span>

                <button
                  type="button"
                  onClick={pressPrint}
                  className="rounded-md border border-brand-700 bg-brand-700 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-brand-900"
                >
                  Print log
                </button>
              </span>
            </h2>

            <ul className="max-h-[36rem] overflow-y-auto">
              {items.map((item) => (
                <LogRow key={item.id} item={item} />
              ))}
            </ul>

            <p className="border-t border-hairline px-4 py-2 text-xs text-ink-muted">
              {`A log holds at most ${CAMPUS_LOG_LIMIT} passages per search, oldest ones dropped.` +
                (log.data.truncated ? ' This search hit the ceiling - narrow the dates.' : '')}
            </p>
          </section>

          <p className="text-xs text-ink-muted">
            {canPrint
              ? `Printing gives one A4 sheet per subject - ${pages.length} ${pages.length === 1 ? 'sheet' : 'sheets'} from this search - each read oldest first, with the search and the time it ran printed at the foot.`
              : 'This browser has no print dialogue, so the button does nothing. The rows above are still the log.'}
          </p>

          <GateLogSheet
            pages={pages}
            foot={searchLine(applied)}
            truncated={log.data.truncated}
            ranAt={log.dataUpdatedAt}
            printedBy={printedBy}
            stampRef={stampRef}
          />
        </>
      ) : null}
    </div>
  );
}

/**
 * The foot line of the sheet, written into the page rather than rendered by React.
 *
 * The print must carry the moment it was made, and a timestamp that comes from a render is the moment
 * the search answered. Nothing in this panel re-renders between the click and the paper, so the node is
 * written directly - and the copy written when there is no stamp is a sentence that is still true,
 * because a sheet the office reached with Ctrl+P on a browser without the print event is a sheet with no
 * time on it rather than a wrong one.
 */
function stampPrintLine(node: HTMLSpanElement | null, printedBy: string): void {
  if (node)
    node.textContent = `Printed by ${printedBy} at ${formatDateTime(new Date().toISOString())}`;
}

/**
 * The days the office bounded the search by, said back to it.
 *
 * Empty when both boxes were left alone, because "up to today" would be a window the office never
 * asked for - the honest reading of no dates is the whole ledger the gate kept.
 */
function windowOf(query: CampusLogQuery): string {
  if (!query.from && !query.to) return '';
  if (query.from && query.to) return ` between ${query.from} and ${query.to}`;
  return query.from ? ` since ${query.from}` : ` up to ${query.to}`;
}

/**
 * One passage, at the width a printed line will have.
 *
 * The time leads rather than the name because this is a document read down a column, and the two facts
 * the office checks are when and which door. The name is bold so a page of a learner's passages can be
 * scanned for the one that is not theirs - which is what a surname shared between two students looks
 * like on a search that matched both.
 */
function LogRow({ item }: { item: WireCampusLogItem }): ReactNode {
  const identity = logIdentityLines(item);

  return (
    <li className="border-b border-hairline px-4 py-2 last:border-b-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="w-36 shrink-0 text-xs tabular-nums text-ink">
          {formatDateTime(item.occurredAt)}
        </span>

        <StatusBadge tone={eventTone(item)} label={item.directionLabel} srPrefix="Direction" />

        <span className="text-sm font-semibold text-ink">{tapHeadline(item)}</span>

        {identity.length > 0 ? (
          <span className="text-xs text-ink-muted">{identity.join(' · ')}</span>
        ) : null}

        {item.refusalMessage ? (
          <span className="text-xs font-semibold text-danger">{item.refusalMessage}</span>
        ) : null}

        <span className="ml-auto text-xs text-ink-muted">
          {item.deviceName}
          {item.deviceLocation ? ` · ${item.deviceLocation}` : ''}
        </span>
      </div>
    </li>
  );
}
