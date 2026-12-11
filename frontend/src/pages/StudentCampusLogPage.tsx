import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { eventTone } from '../features/campus/feed-display';
import { GATE_LOG_CONTEXT_CLASS, buildLogPages, logWindowLine } from '../features/campus/gate-log';
import {
  CAMPUS_LOG_LIMIT,
  useCampusOwnLog,
  type CampusWindow,
} from '../features/campus/use-campus';
import type { WireCampusLogItem } from '../features/campus/types';
import { browserCanPrint } from '../features/print-id/print-layout';
import { useSession } from '../features/auth/session';
import { GateLogSheet } from '../components/campus/GateLogSheet';
import { formatDateTime } from '../lib/status-presentation';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../components/ui/feedback';
import { StatusBadge } from '../components/ui/StatusBadge';

/**
 * The learner's own gate log, and the same sheet the office prints.
 *
 * The office's Gate log asks *when did this student come in*; this page asks the question a student
 * standing at home has, which is the same question about themselves. It is a section rather than a
 * profile field because the answer is a document - rows, a ceiling, and a print - and a profile is a
 * thing nobody asks for a sheet from.
 *
 * Three differences from the office's screen, and each is a consequence of who is asking:
 *
 * - **There is no search box.** The subject comes from the signed-in account, and the API takes it from
 *   the session rather than from a parameter, so there is nothing here to type wrong into somebody
 *   else's day. The office needs a box to say which person; a student is already standing there.
 * - **The days apply as they are set.** Two optional boxes on a question that is always asked is a
 *   button for nothing; the read runs when the page opens and again when a date changes, which is the
 *   same two facts in a shorter path.
 * - **The rows carry no name column.** Every line is the reader's own passage, so a name repeated down
 *   a page says nothing, while the time, the door and the refusal are the three facts being looked for.
 *
 * What is deliberately *not* different is the paper: the rows go through the same `buildLogPages` and
 * `GateLogSheet` the desk uses, so the sheet a student keeps and the sheet the office hands the
 * registrar are one document about the same taps.
 *
 * The print arm below is a copy of the desk panel's rather than a shared hook. That is not oversight -
 * the desk's contract with the printer is pinned in `pages/admin/gate-log-wiring.test.ts` as code that
 * stands in that panel, and pulling it out here would move a screen's promise into somebody else's file.
 */

const NO_DAYS: CampusWindow = { from: '', to: '' };

export function StudentCampusLogPage(): ReactNode {
  const [days, setDays] = useState<CampusWindow>(NO_DAYS);

  const log = useCampusOwnLog(days);
  const items = log.data?.items ?? [];
  const pages = useMemo(() => buildLogPages(items), [items]);

  /** A log on the screen means a sheet for Ctrl+P; an empty answer means nothing to print. */
  const printable = log.data !== undefined && pages.length > 0;

  const { user } = useSession();
  const printedBy = user?.fullName ?? 'a student account';
  const stampRef = useRef<HTMLSpanElement | null>(null);

  const canPrint = browserCanPrint(window.print);

  // The rules that hide the application are armed only while there is a log on this screen, and only
  // for as long as it is on it. Ctrl+P anywhere else prints what is on the screen, as it always did.
  useEffect(() => {
    if (!printable) return;

    document.body.classList.add(GATE_LOG_CONTEXT_CLASS);
    return () => {
      document.body.classList.remove(GATE_LOG_CONTEXT_CLASS);
    };
  }, [printable]);

  // Ctrl+P has to stamp the print line too, or a sheet handed to an adviser says nothing about when it
  // came out of the machine. The event fires before the browser lays out the pages, so the write lands.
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
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">Campus log</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Every time a gate read your card, newest first - the same passages the campus desk sees,
          and the same sheet it prints.
        </p>
      </header>

      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <label className="text-sm text-ink" htmlFor="my-log-from">
          From
          <input
            id="my-log-from"
            type="date"
            value={days.from}
            onChange={(event) => setDays({ ...days, from: event.target.value })}
            className="mt-1 block rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm tabular-nums"
          />
        </label>

        <label className="text-sm text-ink" htmlFor="my-log-to">
          To
          <input
            id="my-log-to"
            type="date"
            value={days.to}
            onChange={(event) => setDays({ ...days, to: event.target.value })}
            className="mt-1 block rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm tabular-nums"
          />
        </label>

        {days.from || days.to ? (
          <button
            type="button"
            onClick={() => setDays(NO_DAYS)}
            className="rounded-md border border-hairline bg-surface px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-surface-muted"
          >
            Show all days
          </button>
        ) : null}
      </form>

      <p className="text-sm text-ink-muted">
        Both days are optional. Left empty, the log runs from the first tap your card has ever made
        at a gate; given, a day counts whole from its own midnight. A tap the gate refused is listed
        with the accepted ones and says why.
      </p>

      {log.isLoading ? <LoadingPanel label="Loading your campus log." /> : null}
      {log.isError ? <ErrorPanel error={log.error} context="your campus log" /> : null}

      {log.data && items.length === 0 ? (
        <EmptyPanel>
          {`No gate has read your card${windowOf(days)}. ` +
            'The log is written by the readers at the doors, so a day you were on campus without ' +
            'tapping has no line here.'}
        </EmptyPanel>
      ) : null}

      {log.data && items.length > 0 ? (
        <>
          <section className="rounded-lg border border-hairline bg-surface shadow-xs">
            <h2 className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline px-4 py-2.5 text-sm font-semibold text-ink">
              <span>My passages</span>

              <span className="flex flex-wrap items-center gap-3">
                <span className="text-xs font-normal tabular-nums text-ink-muted">
                  {`${items.length} ${items.length === 1 ? 'passage' : 'passages'} · newest first`}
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
                <PassageRow key={item.id} item={item} />
              ))}
            </ul>

            <p className="border-t border-hairline px-4 py-2 text-xs text-ink-muted">
              {`A log holds at most ${CAMPUS_LOG_LIMIT} passages, oldest ones dropped.` +
                (log.data.truncated ? ' Narrow the dates to see further back.' : '')}
            </p>
          </section>

          <p className="text-xs text-ink-muted">
            {canPrint
              ? `Printing gives one A4 sheet per card the gate read you on - ${
                  pages.length
                } ${pages.length === 1 ? 'sheet' : 'sheets'} - each read oldest first, with the days you asked for and the time it printed at the foot. A tap the gate refused is logged against the plastic rather than the name, so those passages can land on their own sheet.`
              : 'This browser has no print dialogue, so the button does nothing. The rows above are still your log.'}
          </p>

          <GateLogSheet
            pages={pages}
            foot={logWindowLine(days)}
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
 * The paper has to carry the moment it came out of the machine, and a timestamp from a render is the
 * moment the read answered. Nothing between the click and the sheet re-renders, so the node is written
 * directly - and the unstamped copy is still a true sentence, because a sheet reached with Ctrl+P on a
 * browser without the print event has no time on it rather than a wrong one.
 */
function stampPrintLine(node: HTMLSpanElement | null, printedBy: string): void {
  if (node)
    node.textContent = `Printed by ${printedBy} at ${formatDateTime(new Date().toISOString())}`;
}

/**
 * The days the reader bounded the log by, said back to them.
 *
 * Empty when both boxes were left alone: "up to today" would be a window nobody asked for, and the
 * honest reading of no dates is the whole ledger the gates kept.
 */
function windowOf(days: CampusWindow): string {
  if (!days.from && !days.to) return '';
  if (days.from && days.to) return ` between ${days.from} and ${days.to}`;
  return days.from ? ` since ${days.from}` : ` up to ${days.to}`;
}

/**
 * One passage of the reader's own day.
 *
 * The time leads, then which door, then what the gate said - the three facts a student checks when
 * asked why they were not in class. The name is absent on purpose: this page is about one person, and a
 * column repeating it down a screen says nothing the header does not.
 */
function PassageRow({ item }: { item: WireCampusLogItem }): ReactNode {
  return (
    <li className="border-b border-hairline px-4 py-2 last:border-b-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="w-36 shrink-0 text-xs tabular-nums text-ink">
          {formatDateTime(item.occurredAt)}
        </span>

        <StatusBadge tone={eventTone(item)} label={item.directionLabel} srPrefix="Direction" />

        {item.refusalMessage ? (
          <span className="text-sm font-semibold text-danger">{item.refusalMessage}</span>
        ) : (
          <span className="text-sm text-ink">Accepted</span>
        )}

        <span className="ml-auto text-xs text-ink-muted">
          {item.deviceName}
          {item.deviceLocation ? ` · ${item.deviceLocation}` : ''}
        </span>
      </div>
    </li>
  );
}
