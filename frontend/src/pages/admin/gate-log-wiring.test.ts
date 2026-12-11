import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  GATE_LOG_CONTEXT_CLASS,
  GATE_LOG_PAGE_BREAK_CLASS,
  GATE_LOG_PAGE_CLASS,
  GATE_LOG_SHEET_CLASS,
  GATE_LOG_TABLE_CLASS,
} from '../../features/campus/gate-log';

/**
 * The Gate log tab's contract with the screen and the printer, read off the source it is written in.
 *
 * Three properties here have no other way to be checked, because none of them survive as a visible
 * difference in the tab that owns them:
 *
 * - **the wall stops when the log is open.** The four-second poll is the only cost the monitor carries, and
 *   a second tab that leaves it running turns every gate-log read into a poll of the whole ledger beside a
 *   search nobody is refreshing. That is a property of which component is *mounted*, so it is pinned here.
 * - **the print rules are armed only while a log is on the screen.** The class on `<body>` hides the
 *   application; armed on mount it would make Ctrl+P on any section of the admin print a gate log.
 * - **nothing the door was given reaches the browser.** The same rule the wall has, over a screen that
 *   reads more of the ledger than the wall does.
 *
 * The model itself - grouping, ordering, the summary - is data and lives in `features/campus/gate-log.test.ts`.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const PAGE = sourceOf('./CampusMonitorPage.tsx').replace(/\s+/g, ' ');
const PANEL = sourceOf('./campus/GateLogPanel.tsx').replace(/\s+/g, ' ');
const SHEET = sourceOf('../../components/campus/GateLogSheet.tsx').replace(/\s+/g, ' ');
const HOOK = sourceOf('../../features/campus/use-campus.ts');
const MODEL = sourceOf('../../features/campus/gate-log.ts');

/** The body of `useCampusTimeline`, so the wall's polling options cannot answer for the log's. */
const TIMELINE_HOOK = HOOK.slice(HOOK.indexOf('export function useCampusTimeline'));

const LOG_SOURCES = [PAGE, PANEL, SHEET, HOOK, MODEL].join('\n');

describe('the section is two tabs, not one screen with a box on it', () => {
  it('offers the wall and the log, and carries the open one in the URL', () => {
    expect(PAGE).toContain("CAMPUS_TABS = [ { value: 'live', label: 'Live' },");
    expect(PAGE).toContain("{ value: 'logs', label: 'Gate log' }, ] as const;");
    expect(PAGE).toContain("const TAB_PARAM = 'tab';");
    expect(PAGE).toContain('useSearchParams()');
    expect(PAGE).toContain('aria-current={candidate.value === tab ?');
  });

  it('comes back to the wall when the URL names nothing it knows', () => {
    // A bookmark or a typed section must not open a blank panel, and the wall is what this section has
    // always been, so an unknown value answers with the thing that needs no question asked.
    expect(PAGE).toContain("TAB_VALUES.includes(raw ?? '') ? (raw as CampusTab) : 'live'");
  });

  it('mounts one panel at a time, which is what stops the four-second poll', () => {
    expect(PAGE).toContain('{tab ===');
    expect(PAGE).toContain('<LiveWall /> : <GateLogPanel />');
    // The feed read lives inside the wall component, so unmounting the wall unsubscribes it. Called at the
    // page level it would keep polling the ledger while somebody counted rows on a sheet.
    expect(PAGE).toContain('function LiveWall(): ReactNode { const feed = useCampusFeed();');
    expect(PAGE).not.toContain(
      'function CampusMonitorPage(): ReactNode { const [searchParams, setSearchParams] = useSearchParams(); const tab = tabFromSearch(searchParams.get(TAB_PARAM)); const feed = useCampusFeed();',
    );
  });
});

describe('the log asks its question once per search', () => {
  it('reads the timeline endpoint, bounded by the log’s own ceiling', () => {
    expect(HOOK).toContain('export const CAMPUS_LOG_LIMIT = 500;');
    expect(TIMELINE_HOOK).toContain(
      'apiGet<WireCampusTimeline>(`/api/v1/campus/timeline?${params.toString()}`)',
    );
    expect(TIMELINE_HOOK).toContain('limit: String(CAMPUS_LOG_LIMIT)');
  });

  it('waits for a term before it reads, and never on a timer', () => {
    expect(TIMELINE_HOOK).toContain('enabled: term.length > 0');
    expect(TIMELINE_HOOK).not.toContain('refetchInterval');
    // A sheet that refreshed while somebody was reading it is a document whose rows moved under them.
    expect(TIMELINE_HOOK).toContain('queryKey: [...campusKeys.timeline, term, from, to]');
  });

  it('sends the two dates only when the office filled a box', () => {
    expect(TIMELINE_HOOK).toContain("if (from) params.set('from', from);");
    expect(TIMELINE_HOOK).toContain("if (to) params.set('to', to);");
  });

  it('holds the query until Search is pressed', () => {
    expect(PANEL).toContain('useState<CampusLogQuery | null>(null)');
    expect(PANEL).toContain('const log = useCampusTimeline(applied);');
    expect(PANEL).toContain('setApplied(term.length === 0 ? null : { ...draft, term });');
    // The box and the search can disagree, and the copy has to say so rather than let an edit read as run.
    expect(PANEL).toContain('The box holds a different search from the one below.');
  });

  it('answers an empty result and a ceiling it hit', () => {
    expect(PANEL).toContain('No gate has read anything for');
    expect(PANEL).toContain('This search hit the ceiling - narrow the dates.');
    expect(PANEL).toContain('A log holds at most ${CAMPUS_LOG_LIMIT} passages per search');
  });
});

describe('the sheet is what the button prints', () => {
  it('puts the pages outside the application, on the body', () => {
    expect(SHEET).toContain('createPortal(');
    expect(SHEET).toContain('document.body,');
    expect(SHEET).toContain(
      `className={${GATE_LOG_SHEET_CLASS}}`.replace(GATE_LOG_SHEET_CLASS, 'GATE_LOG_SHEET_CLASS'),
    );
  });

  it('is hidden from the screen reader, because the office already has the list', () => {
    // The rows exist twice on this screen - the list to read and the pages to print - and a reader would
    // otherwise hear every passage once per copy.
    expect(SHEET).toContain('aria-hidden>');
  });

  it('wears the print classes the stylesheet is written against', () => {
    expect(SHEET).toContain('${GATE_LOG_PAGE_CLASS}');
    expect(SHEET).toContain('${GATE_LOG_PAGE_BREAK_CLASS}');
    expect(SHEET).toContain('${GATE_LOG_TABLE_CLASS}');

    expect(MODEL).toContain(`export const GATE_LOG_SHEET_CLASS = '${GATE_LOG_SHEET_CLASS}';`);
    expect(MODEL).toContain(`export const GATE_LOG_PAGE_CLASS = '${GATE_LOG_PAGE_CLASS}';`);
    expect(MODEL).toContain(
      `export const GATE_LOG_PAGE_BREAK_CLASS = '${GATE_LOG_PAGE_BREAK_CLASS}';`,
    );
    expect(MODEL).toContain(`export const GATE_LOG_TABLE_CLASS = '${GATE_LOG_TABLE_CLASS}';`);
  });

  it('writes the outcome as a word, because a photocopy has no colours left', () => {
    expect(SHEET).toContain("{row.refusal ?? 'Accepted'}");
    expect(SHEET).toContain('No record behind this card');
  });

  it('says who printed it, and stamps the moment rather than the render', () => {
    expect(PANEL).toContain("window.addEventListener('beforeprint', stamp)");
    expect(PANEL).toContain('stampPrintLine(stampRef.current, printedBy)');
    expect(SHEET).toContain('<span ref={stampRef}>');
  });
});

describe('the print rules are armed only while there is something to print', () => {
  it('puts the body class on for a printable log and takes it off again', () => {
    expect(PANEL).toContain(
      `document.body.classList.add(${GATE_LOG_CONTEXT_CLASS})`.replace(
        GATE_LOG_CONTEXT_CLASS,
        'GATE_LOG_CONTEXT_CLASS',
      ),
    );
    expect(PANEL).toContain('document.body.classList.remove(GATE_LOG_CONTEXT_CLASS)');
    // Rows on the screen is the whole of the condition: armed on mount, Ctrl+P on the review queue would
    // print a gate log instead of the queue.
    expect(PANEL).toContain('const printable = applied !== null && pages.length > 0;');
    expect(PANEL).toContain('if (!printable) return;');
  });

  it('offers a print button and says so when the browser has none', () => {
    expect(PANEL).toContain('Print log </button>');
    expect(PANEL).toContain('const canPrint = browserCanPrint(window.print);');
    expect(PANEL).toContain('This browser has no print dialogue');
  });

  it('builds the pages from the rows the search answered', () => {
    expect(PANEL).toContain('useMemo(() => buildLogPages(items), [items])');
    expect(PANEL).toContain('<GateLogSheet');
  });
});

describe('the log never speaks as a door', () => {
  it('carries no device credential and posts no tap', () => {
    for (const forbidden of [
      'X-Device-Key',
      'X-Device-Id',
      'secretDigest',
      'campus/scans',
      'apiPost',
    ]) {
      expect(LOG_SOURCES, `the gate log reached for ${forbidden}`).not.toContain(forbidden);
    }
  });
});
