import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { GATE_LOG_CONTEXT_CLASS } from '../features/campus/gate-log';

/**
 * The learner's gate log screen, read off the source it is written in.
 *
 * The rows themselves are proved in `backend/test/campus-gate.test.ts` and, against PostgreSQL, in
 * `backend/test-integration-rfid/campus-my-log-integration.test.ts`. What neither can see is this file's
 * three properties, because each is a fact about which component stands where:
 *
 * - **there is no box to name a person in.** The read's subject is the session, so the privacy rule on the
 *   browser side is that the screen offers no way to ask about somebody else. A test that only proves the
 *   API is unparameterised would still pass if this page grew a search field pointing at the office's URL.
 * - **the paper is shared, not copied.** The same `buildLogPages` and the same `GateLogSheet` the desk
 *   uses, so a student's sheet and the registrar's cannot drift into two documents about one set of taps.
 * - **the print rules are armed for this screen alone.** The body class hides the application; left on by
 *   any other page, Ctrl+P there would print a log the reader never asked for.
 *
 * Like the office's tab, none of this needs a DOM: the assertions are about which hook runs, which URL it
 * names, and which markup sits behind which condition.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const PAGE = sourceOf('./StudentCampusLogPage.tsx').replace(/\s+/g, ' ');
const SHEET = sourceOf('../components/campus/GateLogSheet.tsx');
const HOOK = sourceOf('../features/campus/use-campus.ts');
const MODEL = sourceOf('../features/campus/gate-log.ts');

/** The body of `useCampusOwnLog`, so the office's polling options cannot answer for the student's. */
const OWN_HOOK_BODY = HOOK.slice(
  HOOK.indexOf('export function useCampusOwnLog'),
  HOOK.indexOf('export function useCampusTimeline'),
);

/** ... and none of the doc comment that hangs off the next hook, which argues about its own timer. */
const OWN_HOOK = OWN_HOOK_BODY.slice(0, OWN_HOOK_BODY.indexOf('/**'));

const STUDENT_SOURCES = [PAGE, SHEET, HOOK, MODEL].join('\n');

describe('the read has no subject to type', () => {
  it('asks the learner endpoint, bounded by the log’s own ceiling', () => {
    expect(OWN_HOOK).toContain('/api/v1/campus/my-log?');
    expect(OWN_HOOK).toContain('limit: String(CAMPUS_LOG_LIMIT)');
    // The office's search is a different question, and this hook cannot reach it.
    expect(OWN_HOOK).not.toContain('/campus/timeline');
  });

  it('has two date boxes and nothing else to fill in', () => {
    const inputs = PAGE.match(/<input[\s\S]*?\/>/gu) ?? [];

    expect(inputs).toHaveLength(2);
    for (const input of inputs) expect(input).toContain('type="date"');

    expect(PAGE).not.toContain('CampusLogQuery');
    expect(PAGE).not.toContain('useCampusTimeline');
    expect(PAGE).not.toContain('holderName');
  });

  it('sends a day only when the learner set one, and keys the cache by the pair', () => {
    expect(OWN_HOOK).toContain("if (days.from) params.set('from', days.from);");
    expect(OWN_HOOK).toContain("if (days.to) params.set('to', days.to);");
    expect(OWN_HOOK).toContain('queryKey: [...campusKeys.ownLog, days.from, days.to]');
  });

  it('reads when the page opens, and never on a timer', () => {
    // Unlike the office's log this read has no `enabled`: the question is already asked the moment the
    // screen opens, and waiting on a box is how a search screen defers a query nobody typed yet.
    expect(OWN_HOOK).not.toContain('enabled:');
    expect(OWN_HOOK).not.toContain('refetchInterval');
  });
});

describe('a refusal is listed with the reason', () => {
  it('shows the server’s sentence, and says Accepted when there was none', () => {
    expect(PAGE).toContain(
      '<span className="text-sm font-semibold text-danger">{item.refusalMessage}</span>',
    );
    expect(PAGE).toContain('<span className="text-sm text-ink">Accepted</span>');
  });

  it('answers an empty log and a ceiling it hit', () => {
    expect(PAGE).toContain('No gate has read your card');
    expect(PAGE).toContain(
      'A log holds at most ${CAMPUS_LOG_LIMIT} passages, oldest ones dropped.',
    );
    expect(PAGE).toContain("log.data.truncated ? ' Narrow the dates to see further back.' : ''");
  });

  it('applies the days as they are set, and offers the way back', () => {
    expect(PAGE).toContain('useState<CampusWindow>(NO_DAYS)');
    expect(PAGE).toContain('const log = useCampusOwnLog(days);');
    expect(PAGE).toContain('onChange={(event) => setDays({ ...days, from: event.target.value })');
    expect(PAGE).toContain('{days.from || days.to ? (');
    expect(PAGE).toContain('onClick={() => setDays(NO_DAYS)}');
  });
});

describe('the sheet is the office’s sheet', () => {
  it('pages the rows through the desk’s own model and component', () => {
    expect(PAGE).toContain('useMemo(() => buildLogPages(items), [items])');
    expect(PAGE).toContain('<GateLogSheet');
    expect(PAGE).toContain('foot={logWindowLine(days)}');
    expect(PAGE).toContain('truncated={log.data.truncated}');
    expect(PAGE).toContain('printedBy={printedBy}');
    expect(PAGE).toContain('stampRef={stampRef}');
  });

  it('says who printed it, and stamps the moment rather than the render', () => {
    expect(PAGE).toContain("window.addEventListener('beforeprint', stamp)");
    expect(PAGE).toContain('stampPrintLine(stampRef.current, printedBy)');
    expect(PAGE).toContain('const { user } = useSession();');
    expect(PAGE).toContain("const printedBy = user?.fullName ?? 'a student account';");
  });

  it('arms the print rules only while there is a log on the screen', () => {
    // Written against the token and not its value, exactly as the desk panel's pin is: a page that
    // hardcoded `printing-gate-log` would keep working until the class was renamed, and then hide the
    // application on a screen that has no sheet to print.
    expect(PAGE).toContain(
      `document.body.classList.add(${GATE_LOG_CONTEXT_CLASS})`.replace(
        GATE_LOG_CONTEXT_CLASS,
        'GATE_LOG_CONTEXT_CLASS',
      ),
    );
    expect(PAGE).toContain('document.body.classList.remove(GATE_LOG_CONTEXT_CLASS)');
    expect(PAGE).toContain('const printable = log.data !== undefined && pages.length > 0;');
    expect(PAGE.match(/if \(!printable\) return;/gu)).toHaveLength(2);
  });

  it('offers a print button and says so when the browser has none', () => {
    expect(PAGE).toContain('Print log </button>');
    expect(PAGE).toContain('const canPrint = browserCanPrint(window.print);');
    expect(PAGE).toContain('This browser has no print dialogue');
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
      expect(STUDENT_SOURCES, `the student log reached for ${forbidden}`).not.toContain(forbidden);
    }
  });
});
