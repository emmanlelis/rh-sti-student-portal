import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The visitor book's contract with the API, read off the source it is written in.
 *
 * There is no browser runner in this project, so the properties worth pinning are the ones a reviewer
 * would otherwise re-read four files for: that the screen calls the five routes the service actually
 * offers and no others, that it takes the server's answer about a pass rather than keeping its own, that
 * the office's clock is not consulted for anything the record has already decided, and - the one that
 * would be a finding rather than a bug - that the gate's credential and the tap route are nowhere near a
 * page whose whole job is handing out plastic.
 *
 * The behaviour behind each route belongs to the backend suites: `visitors.unit.test.ts` for the service
 * and the VP-6 project for what two desks pressing the same button do under a lock.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const APP = sourceOf('../../App.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');
const PAGE = sourceOf('./VisitorBookPage.tsx').replace(/\s+/g, ' ');
const HOOK = sourceOf('../../features/visitors/use-visitors.ts');
const TYPES = sourceOf('../../features/visitors/types.ts');
const MODEL = sourceOf('../../features/visitors/book-model.ts');

const VISITOR_SOURCE = [PAGE, HOOK, TYPES, MODEL].join('\n');

describe('the book reaches the office the way a section should', () => {
  it('routes /admin/visitors to its page behind the admin guard', () => {
    expect(APP).toMatch(
      new RegExp(
        `path="/admin/visitors"[\\s\\S]{0,120}<ProtectedRoute role="admin">\\s*<VisitorBookPage`,
        'u',
      ),
    );
  });

  it('stands in the rail, below the monitor, as the ninth section', () => {
    const start = SHELL.indexOf('admin: [');
    const nav = SHELL.slice(start, SHELL.indexOf('],', start));

    expect(nav).toContain("{ to: '/admin/visitors', label: 'Visitor book'");
    expect(nav.split("to: '/admin").length - 1).toBe(11);
    expect(nav.slice(0, nav.indexOf("to: '/admin/visitors'")).split("to: '/admin").length - 1).toBe(
      8,
    );
    expect(nav.indexOf('/admin/visitors')).toBeGreaterThan(nav.indexOf('/admin/campus-monitor'));
  });

  it('wears no counter, because `/dashboard/badges` has no number for it', () => {
    // A badge is a promise about the list below it, and the read that would answer it does not exist.
    // An open visit is not work waiting for the office either: it is a person in the building.
    const start = SHELL.indexOf('admin: [');
    const line = SHELL.slice(start, SHELL.indexOf('],', start))
      .split('\n')
      .find((row) => row.includes("to: '/admin/visitors'"));

    expect(line ?? '', 'the visitor book was given a counter').not.toContain('badge:');
  });

  it('offers the book to no student', () => {
    const start = SHELL.indexOf('student: [');
    const studentNav = SHELL.slice(start, SHELL.indexOf('],', start));

    expect(studentNav).not.toContain('visitor');
  });
});

describe('the reads it makes', () => {
  it('asks the book one question, on the office’s beat', () => {
    expect(HOOK).toContain(
      'apiGet<WireVisitorList>(`/api/v1/visitors?${buildVisitorQuery(filter)}`)',
    );
    expect(HOOK).toContain('refetchInterval: VISITOR_POLL_INTERVAL_MS');
    expect(HOOK).toContain('export const VISITOR_POLL_INTERVAL_MS = 20_000;');
  });

  it('asks for a page under one key, so two screens of the same page share one fetch', () => {
    expect(HOOK).toContain("list: ['visitors'] as const");
    // The document number is part of the key because a query that found one visit by its passport must
    // not be painted over the page that was listing every visit.
    expect(HOOK).toContain(
      'queryKey: [...visitorKeys.list, filter.page, status, windowFilter, search, idNumber]',
    );
    // The window joins the key for the same reason, with one twist of its own: it changes which rows
    // answer without changing the page number, so a book switched to `lapsed` under a key that named only
    // the page would be shown the cached page it replaced until the next poll re-read it.
    expect(HOOK).toContain("const windowFilter = filter.window ?? '';");
  });

  it('stands as its own box beside the visit box, and asks the book about both', () => {
    // A window is not a status wearing another word, so the screen keeps the two questions apart in the
    // data it sends: the state the desk wrote travels as `status`, the clock's verdict as `window`.
    expect(PAGE).toContain("useState<VisitorWindowState | ''>('')");
    expect(PAGE).toContain(
      'useVisitorBook({ page, status, window: windowState, search, idNumber })',
    );
    expect(PAGE).toContain('id="visitor-status"');
    expect(PAGE).toContain('id="visitor-window"');
    expect(PAGE.indexOf('id="visitor-status"')).toBeLessThan(PAGE.indexOf('id="visitor-window"'));

    // The options are the shared box's words, never a list this page keeps - a fourth label here would
    // be a window the read cannot answer.
    expect(PAGE).toContain('VISITOR_WINDOW_FILTERS.map((option) => (');
    expect(PAGE).toContain('value={windowState}');
    for (const invented of ["'Current'", "'Upcoming'", "'Expired'", "'Lapsed'"]) {
      expect(PAGE, `the page authored the window word ${invented}`).not.toContain(invented);
    }

    // Choosing a window is a fresh question about the whole book, so it returns to the first page and
    // drops an ending the desk was part-way through confirming, exactly as a change of status does.
    expect(PAGE).toContain(
      "setWindowState(event.target.value as VisitorWindowState | ''); setPage(1); resetEndings();",
    );

    // A book narrowed by the window alone has to admit it when nothing answers.
    expect(PAGE).toContain("status !== '' || windowState !== ''");
  });

  /**
   * The details panel makes one more read than the screen used to, and it is the only place a whole
   * document number exists on this side of the wire: `GET /visitors/:id` answers with the number beside
   * the mask, and no list row carries it. The panel is built from the row it was given plus that one
   * answer - nothing else is fetched, and the number is rendered nowhere until the read lands.
   */
  it('fetches the whole number once, and renders it only where that read put it', () => {
    expect(HOOK.split('apiGet<').length - 1).toBe(2);
    expect(HOOK).toContain(
      'apiGet<WireVisitorList>(`/api/v1/visitors?${buildVisitorQuery(filter)}`)',
    );
    expect(HOOK).toContain('apiGet<WireVisitorDetailResult>(`/api/v1/visitors/${visitorId}`)');
    // The record sits under the list key, so the invalidation every write already fires drops it too:
    // a number read before a write cannot outlive the write in the cache.
    expect(HOOK).toContain("visitorKeys.list, 'record', visitorId ?? 'none'");
    expect(HOOK).toContain('enabled: visitorId !== null');
    expect(PAGE).not.toContain('apiGet');
    expect(PAGE).toContain('const detail = useVisitorDetail(openId);');
    // The whole field is read off the detail response in exactly one place, and travels to the panel
    // as `fullNumber`; the form's three mentions are the box the desk types into, not a render.
    expect(PAGE.split('pass.presentedIdNumber').length - 1).toBe(1);
    expect(PAGE).toContain('visitorDetailRows(pass, detail?.fullNumber)');
    expect(TYPES).toContain('readonly canClose: boolean;');
  });
});

describe('the writes it makes', () => {
  it('uses exactly the five routes the service publishes', () => {
    expect(HOOK).toContain("apiPost<WireVisitorPassResult>('/api/v1/visitors', body)");
    expect(HOOK).toContain('`/api/v1/visitors/${visitorId}/return`');
    expect(HOOK).toContain('`/api/v1/visitors/${visitorId}/revoke`');
    // The fifth is the one write allowed against a visit that has already closed: the document walked
    // back to the desk on its own, and only the drawer's record of the hand-back changes.
    expect(HOOK).toContain('`/api/v1/visitors/${visitorId}/id-returned`');
    expect(HOOK.split('apiPost').length - 1).toBe(5);
  });

  it('never rewrites a booked window, because there is no route that would take it', () => {
    // A visit that needs different hours is ended and booked again - which is what the table's own
    // guard enforces, and what a `PUT` on this side would only pretend to allow.
    for (const forbidden of ['apiPatch', 'apiDelete', 'PUT', 'PATCH', 'apiPostForm']) {
      expect(VISITOR_SOURCE, `the book reached for ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('knocks the book and nothing else, from one wrapper', () => {
    // Booking names a piece of plastic inside the book without moving it in the register, and the gate
    // reads the book on every tap rather than caching it. So the RFID screen needs no invalidation here.
    expect(HOOK.split('invalidateQueries').length - 1).toBe(1);
    expect(HOOK).toContain('invalidateQueries({ queryKey: visitorKeys.list })');
    for (const other of ['rfidKeys', 'applicationKeys', 'dashboardKeys', 'accountKeys']) {
      expect(HOOK).not.toContain(other);
    }
  });

  it('binds a pending state and a refusal to the row that earned them', () => {
    // Twenty rows, two endings each: without the id a second desk's refusal would light up the wrong
    // visitor's panel.
    expect(PAGE).toContain('const mine = write.variables?.visitorId === pass.id');
    expect(PAGE).toContain('isPending: write.isPending && mine');
    expect(PAGE).toContain('error: write.isError && mine ? write.error : null');
  });
});

describe('what the screen does with the answer', () => {
  it('wears the server’s word for the visit, not the column', () => {
    // `displayLabel` is composed from status and window on the server; `visitorPassStatusLabel` alone
    // would call a pass that overran its booking "On site".
    expect(PAGE).toContain('label={pass.displayLabel}');
    expect(PAGE).not.toContain('visitorPassStatusLabel');
    expect(PAGE).toContain('const tone = visitorTone(pass);');
  });

  it('offers the two endings only on a row the book says is still open', () => {
    expect(PAGE).toContain('{pass.canClose ? (');
    expect(PAGE).toContain("onEnd(pass, 'returned')");
    expect(PAGE).toContain('<TwoStepButton');
    expect(PAGE).toContain("onEnd(pass, 'revoked')");
  });

  it('makes the reversible ending one press and the one that loses the plastic two', () => {
    // Return is a single press: the card is back in the drawer and the visit is an ordinary finished
    // one. Revoke is two, because the plastic walked out in somebody's pocket and the register has a
    // card to account for afterwards.
    const start = PAGE.indexOf('<button type="button" disabled={isBusy}');
    const returnSlot = PAGE.slice(start, PAGE.indexOf('</button>', start));

    expect(returnSlot).toContain("onClick={() => onEnd(pass, 'returned')}");
    expect(returnSlot).toContain("returned.isPending ? 'Returning…' : 'Return'");
    expect(returnSlot).not.toContain('TwoStepButton');

    const revokeSlot = PAGE.slice(PAGE.indexOf('<TwoStepButton'));

    expect(revokeSlot).toContain('actionLabel="Revoke"');
    expect(revokeSlot).toContain('confirmLabel="Yes, revoke the pass"');
    expect(revokeSlot).toContain('danger');
    expect(revokeSlot).toContain("onConfirm={() => onEnd(pass, 'revoked')}");
    expect(revokeSlot).toContain('onCancel={revoked.discard}');
  });

  it('carries the server’s sentence to the desk, for the read and for each write', () => {
    expect(PAGE).toContain('<ErrorPanel error={book.error} context="the visitor book"');
    expect(PAGE).toContain('<ErrorPanel error={issue.error} context="the booking"');
    expect(PAGE).toContain('error={revoked.error}');
  });

  it('writes no refusal of its own about a card it has not read', () => {
    // Which plastic may carry a pass, and which is already lent out, is the book's decision under a
    // lock. A prediction here would be a second answer that goes stale the moment the register moves.
    for (const code of [
      'VISITOR_PASS_CARD_NOT_PASS',
      'VISITOR_PASS_CARD_IS_BOOKED',
      'VISITOR_PASS_NOT_OPEN',
    ]) {
      expect(VISITOR_SOURCE, `the book re-litigated ${code}`).not.toContain(code);
    }
  });

  it('keeps the moment the server chose for every time on the page', () => {
    // Three uses of the browser's clock, all of them for a booking the desk has not typed yet: the form
    // it opens with, the check before it travels, and the fresh window after a visit is written.
    expect(PAGE.split('Date.now()').length - 1).toBe(3);
    expect(PAGE).toContain('{formatDateTime(pass.validFrom)}');
    expect(MODEL).toContain('infoRow(');
    expect(TYPES).toContain('readonly readAt: string;');
  });
});

describe('the form', () => {
  it('takes the plastic by its UID, because that is what the desk holds', () => {
    expect(PAGE).toContain('id="visitor-uid"');
    expect(PAGE).toContain('value={form.uid}');
    expect(PAGE).toContain('error={errors.uid}');
    expect(MODEL).toContain("errors.uid = 'Scan or type the UID of the card.'");
  });

  it('asks for both ends of the window as wall-clock boxes', () => {
    // A plain `date` control would drop the hour, and a UTC-string prefill would book every visitor the
    // length of the zone offset out from the time the desk typed.
    expect(PAGE.split('type="datetime-local"').length - 1).toBe(2);
    expect(MODEL).toContain('export function localInputValue(ms: number): string');
  });

  it('labels every box, and puts a refusal where the box is announced', () => {
    expect(PAGE).toContain('aria-invalid={error ? true : undefined}');
    expect(PAGE).toContain('aria-describedby={`${id}-hint`}');
    expect(PAGE).toContain('<span role="alert" className="text-danger">');
    expect(PAGE).toContain('aria-expanded={open}');
  });

  it('refuses to send what it would not display', () => {
    // The shared window rule and the shared ceilings are the only reasons the button is declined; the
    // body the desk finally sends is built from the same form it was checked on.
    expect(PAGE).toContain('const problems = validateVisitorForm(form, Date.now());');
    expect(PAGE).toContain('if (hasErrors(problems)) return;');
    expect(PAGE).toContain('issue.mutate(visitorRequestBody(form)');
  });
});

describe('the whole document number, and the one surface allowed to show it', () => {
  /**
   * The requirement in its sharp form: an ID number is a live credential, and every surface the visit
   * touches - the book's rows, the notices, the gate feed, the kiosk's confirmation - must be able to
   * say which document is in the drawer without being able to read its number.
   *
   * What makes this a contract rather than a hope is that the *type* only carries the whole field on
   * the detail response. A screen built from a list row - which is every screen but one panel - has no
   * full number in its data to render, so a future edit cannot "just show the number there" without
   * changing which response the fetch asks for.
   */
  it('exists on the wire in exactly one response type', () => {
    expect(TYPES.split('presentedIdNumber:').length - 1).toBe(1);
    expect(TYPES).toContain('readonly presentedIdNumberMasked: string | null;');
    // The masked form travels on the shared row; the whole one appears only under the `&` of the
    // detail type, which nothing but `useVisitorDetail` fetches.
    expect(TYPES).toContain('WireVisitorPass & {\n  readonly presentedIdNumber: string | null;');
  });

  it('is not even masked in the gate\u2019s feed, which names the visit but not the document', () => {
    const CAMPUS_TYPES = sourceOf('../../features/campus/types.ts');

    expect(CAMPUS_TYPES).not.toContain('presentedId');
  });

  it('reaches the book page only through the detail read, never through a list row', () => {
    // The whole field is read off `detail.data`, not off a row: exactly one such site exists, and the
    // model only renders it into the panel when the detail read has actually answered.
    expect(PAGE.split('?.pass.presentedIdNumber').length - 1).toBe(1);
    expect(MODEL).toContain('if (fullNumber !== undefined) rows.push(infoRow(');
    // No whole number escapes through a notice either: both notices name the person and the plastic.
    expect(MODEL).toContain(
      '`${pass.fullName} - ${pass.displayLabel.toLowerCase()}, card ${pass.uidDisplay}.`',
    );
    expect(MODEL).toContain(
      '`${pass.fullName} - ${document} given back, card ${pass.uidDisplay}.`',
    );
  });
});

describe('what the book never touches', () => {
  /**
   * The gate speaks to the backend with a header pair the provisioning CLI prints once, and a tap is a
   * request only a reader makes. A screen that lent a card has no business carrying either.
   */
  it('carries no device credential, and never posts a tap', () => {
    for (const forbidden of [
      'X-Device-Key',
      'X-Device-Id',
      'secretDigest',
      'campus/scans',
      'apiGetBlob',
    ]) {
      expect(VISITOR_SOURCE, `the book reached for ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('touches no student, and no student’s credential', () => {
    // Ruled in the brief: the visitor book adds no second student or RFID management system. A visit is
    // a row in `visitors` and a line in the card's own register, which the RFID screen continues to own.
    for (const forbidden of ['/api/v1/students', '/api/v1/rfid', '/api/v1/applications']) {
      expect(VISITOR_SOURCE, `the book reached ${forbidden}`).not.toContain(forbidden);
    }
  });
});
