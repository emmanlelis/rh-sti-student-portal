import { logHolderLines, tapHeadline } from './feed-display';
import type { WireCampusLogItem } from './types';

/**
 * The gate log as a document rather than as a list.
 *
 * The office asked for the passages a gate recorded about one person, "and lets make it able to be
 * printed" - and a printout is a different object from a screen for three reasons this file exists to
 * handle. On a screen the newest passage is the one that matters, so the search answers newest first;
 * on paper a life is read from the top down, so each page runs oldest first. On a screen two learners
 * who share a surname are two blocks of rows the eye separates by name; on paper one sheet that mixes
 * them would be a statement about a person that is not true, so the rows are grouped by holder before
 * anything is drawn. And on a screen the colour of a badge carries "refused", which a black-and-white
 * photocopy loses, so the outcome is a word in the row.
 *
 * Nothing here touches the DOM: {@link buildLogPages} turns the rows the panel already has into pages,
 * and `GateLogSheet` draws whatever it is given. That split is what lets the grouping, the ordering and
 * the summary be tested without a browser, which is the only way to know that a page about a student
 * holds that student's passages and nobody else's.
 *
 * The class names below are not styling choices. They are the contract between the sheet and the print
 * rules in `src/index.css`, in the same way `features/print-id/print-layout.ts` is the contract for the
 * card: rename one side and the office prints the whole dashboard, so the contract test asserts every
 * token appears in the stylesheet.
 */

/** The portalled sheet, hidden on screen and the only thing visible in print. */
export const GATE_LOG_SHEET_CLASS = 'print-gate-log-sheet';
/** One A4 sheet per holder, printed on the named page declared in `index.css`. */
export const GATE_LOG_PAGE_CLASS = 'print-gate-log-page';
/** The rule that ends a sheet: everything after this class starts on fresh paper. */
export const GATE_LOG_PAGE_BREAK_CLASS = 'print-gate-log-page-break';
/** The passages themselves, as a table whose heading repeats when a person's day runs past one sheet. */
export const GATE_LOG_TABLE_CLASS = 'print-gate-log-rows';
/**
 * Put on `<body>` only while a printable log is on the screen.
 *
 * The print rules hide the application to leave the log alone on the page. Armed everywhere, Ctrl+P on
 * the review queue would print a gate log; armed only while rows exist, it prints what is on the screen
 * as it always did.
 */
export const GATE_LOG_CONTEXT_CLASS = 'printing-gate-log';
/** The named page the sheets ride on, so A4 geometry does not leak to the card print. */
export const GATE_LOG_PAGE_NAME = 'rh-sti-gate-log';

/** One passage, at the width of the column it prints in. */
export type GateLogRow = {
  readonly id: string;
  readonly date: string;
  readonly time: string;
  readonly directionLabel: string;
  /** Which reader, and where the school says it stands. */
  readonly door: string;
  /** The server's own refusal sentence, or `null` when the gate opened. */
  readonly refusal: string | null;
};

/** What a page says under its own heading, in the order the office reads it. */
export type GateLogFact = {
  readonly label: string;
  readonly value: string;
};

/**
 * One sheet: everyone the log could name, or one piece of plastic it could not.
 *
 * `unnamed` is the second case, and it is the reason the sheet's heading is a separate field from the
 * identity lines. A refusal the gate could not attach to anybody still belongs on the paper - that is
 * the row the office asked for - but a page that led with a name it did not have would be inventing one.
 */
export type GateLogPage = {
  readonly key: string;
  readonly name: string;
  /** Student number and class, or the visitor's pass details; empty when nobody was named. */
  readonly holderLines: readonly string[];
  /** Every distinct card the gate read for this subject, oldest passage first. */
  readonly cards: readonly string[];
  readonly unnamed: boolean;
  readonly rows: readonly GateLogRow[];
  readonly facts: readonly GateLogFact[];
};

/**
 * Group the log into one page per subject and turn each into a document.
 *
 * Three rules, each covering a way a naive grouping prints a false statement:
 *
 * - **Rows group by the holder the gate resolved, not by the name it printed.** Two accounts can carry
 *   one spelling of a name; one account can be re-cut onto a second card. `holderId` is the only column
 *   on the row that cannot be shared by mistake, so it is the only key.
 * - **A refusal nobody was named for keeps its own page**, headed by the number on the plastic. Gluing
 *   an unattributable tap onto the timeline of the person whose card looks similar would say that
 *   somebody stood at a door when the log only says that a piece of plastic did.
 * - **Pages run by their most recent passage while the rows inside a page run oldest first.** The office
 *   wants to see who was last at the gate; the sheet has to be readable as a day.
 */
export function buildLogPages(items: readonly WireCampusLogItem[]): readonly GateLogPage[] {
  const groups: Group[] = [];
  const byKey = new Map<string, Group>();

  for (const item of items) {
    const key = pageKeyFor(item);
    const existing = byKey.get(key);

    if (existing) {
      existing.items.push(item);
      existing.newestMs = Math.max(existing.newestMs, momentOf(item));
    } else {
      const fresh: Group = { key, items: [item], newestMs: momentOf(item) };
      byKey.set(key, fresh);
      groups.push(fresh);
    }
  }

  // Ordered here rather than taken from the response, so a sheet's sequence is a fact about the log and
  // not about the order the server happened to answer in.
  return groups
    .sort((a, b) => b.newestMs - a.newestMs)
    .map((group) => toPage(group.key, group.items));
}

/** Rows the search answered for one subject, and when that subject was last at a gate. */
type Group = {
  readonly key: string;
  readonly items: WireCampusLogItem[];
  newestMs: number;
};

/**
 * The identity a page is built around: a named holder, or the card.
 *
 * The fallback to the UID is not a formatting preference. A row can arrive with `holderKind: null`
 * because the plastic was never the school's, and its only honest heading is the number the reader saw.
 */
function pageKeyFor(item: WireCampusLogItem): string {
  return item.holderId === null ? `card:${item.uidDisplay}` : `holder:${item.holderId}`;
}

function momentOf(item: WireCampusLogItem): number {
  const ms = Date.parse(item.occurredAt);
  return Number.isNaN(ms) ? 0 : ms;
}

function toPage(key: string, unordered: readonly WireCampusLogItem[]): GateLogPage {
  // Paper is read from the top, so a person's day runs oldest first whatever order it arrived in.
  const items = [...unordered].sort((a, b) => momentOf(a) - momentOf(b));
  const lead = items[items.length - 1];

  return {
    key,
    name: lead ? tapHeadline(lead) : 'Gate log',
    holderLines: lead ? logHolderLines(lead) : [],
    cards: distinctCards(items),
    unnamed: items.every((item) => item.holderKind === null),
    rows: items.map(toRow),
    facts: summaryFacts(items),
  };
}

function distinctCards(items: readonly WireCampusLogItem[]): readonly string[] {
  const seen = new Set<string>();

  return items
    .filter((item) => {
      if (seen.has(item.uidDisplay)) return false;
      seen.add(item.uidDisplay);
      return true;
    })
    .map((item) => item.uidDisplay);
}

/**
 * One passage as a printed row.
 *
 * The date and the time are separate columns because the office reads a log down a column for "the
 * morning" or "the 7 o'clock tap", and a single `toLocaleString` field cannot be scanned that way.
 */
function toRow(item: WireCampusLogItem): GateLogRow {
  return {
    id: item.id,
    date: formatDate(item.occurredAt),
    time: formatTime(item.occurredAt),
    directionLabel: item.directionLabel,
    door: item.deviceLocation ? `${item.deviceName} · ${item.deviceLocation}` : item.deviceName,
    refusal: item.refusalMessage,
  };
}

/**
 * The four numbers a sheet is asked for, in the sentence's own order.
 *
 * `First in` and `Last out` count accepted passages only. A tap the gate refused did not put anybody in
 * the building, and printing it as the entry time would be the sheet's most consequential possible
 * error - it is the difference between "she was here from 07:41" and "we cannot say she arrived".
 * Either can be absent: a student who tapped in and whose exit was never recorded has no last out, and
 * the sheet says so rather than leaving the line blank.
 */
export function summaryFacts(items: readonly WireCampusLogItem[]): readonly GateLogFact[] {
  const entered = items.filter((item) => item.outcome === 'accepted' && item.direction === 'in');
  const exited = items.filter((item) => item.outcome === 'accepted' && item.direction === 'out');
  const refused = items.filter((item) => item.outcome === 'rejected');

  return [
    { label: 'First in', value: timeOr(entered[0]) },
    { label: 'Last out', value: timeOr(exited[exited.length - 1]) },
    {
      label: 'Passages',
      value: `${items.length} ${items.length === 1 ? 'tap' : 'taps'}`,
    },
    {
      label: 'Refused',
      value:
        refused.length === 0
          ? 'none'
          : `${refused.length} ${refused.length === 1 ? 'tap' : 'taps'}`,
    },
  ];
}

function timeOr(item: WireCampusLogItem | undefined): string {
  if (!item) return 'no record';

  return `${formatDate(item.occurredAt)} ${formatTime(item.occurredAt)}`;
}

/**
 * The timestamps as the sheet prints them.
 *
 * The browser's locale, like every other screen in the system: this document is read in the office, by
 * the office, and a UTC column an hour ahead of the gate clock would be read as a late arrival. An
 * unparseable value prints `-`, which is what {@link formatDateTime} does on screen - the alternative is
 * "Invalid Date" on a document that leaves the building.
 */
function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleDateString();
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? '-'
    : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * The search this sheet came from, said back on the paper.
 *
 * A printout that does not say what was asked becomes an anonymous document the moment it leaves the
 * desk; the term and the days are the two things that make a stack of sheets traceable to one question.
 */
export function searchLine(query: {
  readonly term: string;
  readonly from: string;
  readonly to: string;
}): string {
  const term = query.term.trim();
  const window =
    query.from && query.to
      ? ` ${query.from} to ${query.to}`
      : query.from
        ? ` from ${query.from}`
        : query.to
          ? ` up to ${query.to}`
          : '';

  return `Search "${term}"${window || ' - all recorded days'}`;
}

/**
 * The window a learner bounded their own log by, said back on the paper.
 *
 * A student's sheet has no search line because there was no search: nobody typed a name into a box, and
 * the person the log is about is the person holding it. `searchLine` would print `Search ""` on that
 * document, which reads as a mistake rather than as an absence. What the sheet does have to say is the
 * two days that were asked for - and when both boxes were left alone, that the whole ledger was taken.
 */
export function logWindowLine(window: { readonly from: string; readonly to: string }): string {
  if (window.from && window.to) return `Days ${window.from} to ${window.to}`;
  if (window.from) return `From ${window.from} - all later days`;
  if (window.to) return `Up to ${window.to} - all earlier days`;
  return 'All recorded days';
}
