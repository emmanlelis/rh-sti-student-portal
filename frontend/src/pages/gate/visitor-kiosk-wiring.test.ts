import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * What the visitor kiosk is made of, read off the source it is written in.
 *
 * The screen stands at a counter with a queue in front of it, and the properties worth pinning are the
 * ones nobody at a keyboard would notice breaking: that it is the third chromeless address and nothing
 * else, that it *writes* the book through the same single route the office's desk uses while reading
 * nothing, that it never ends a visit, and - the one that would be a finding rather than a bug - that
 * the confirmation speaks about the document only in the mask the row carries. The full number exists
 * in exactly one response on this side of the wire, and this screen never asks for it.
 *
 * The behaviour behind the booking belongs to the backend suites: the visitors unit tests for what the
 * service refuses, and the VP-6 project for what two desks booking the same card do under a lock.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const APP = sourceOf('../../App.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');
const PAGE = sourceOf('./VisitorKioskPage.tsx').replace(/\s+/g, ' ');
const MODEL = sourceOf('../../features/visitors/kiosk-model.ts');
const BOOK_HOOK = sourceOf('../../features/visitors/use-visitors.ts');
const BOOK_PAGE = sourceOf('../admin/VisitorBookPage.tsx').replace(/\s+/g, ' ');
const BOOK_MODEL = sourceOf('../../features/visitors/book-model.ts');

const KIOSK_SOURCE = [PAGE, MODEL].join('\n');

describe('the kiosk is routed, guarded, and alone on the screen', () => {
  it('names exactly one address, beside the two doors', () => {
    expect(MODEL).toContain("export const VISITOR_KIOSK_PATH = '/gate-display/visitor';");
  });

  it('is answered before the office shell, behind the admin guard', () => {
    // The booking takes a card out of the register and a document into the school's custody; a visitor
    // has no account, and the officer standing at the screen does. The same recovery the doors use
    // sends a lapsed session to sign in with this address in `next`.
    expect(APP).toMatch(
      new RegExp(
        `path=\\{VISITOR_KIOSK_PATH\\}[\\s\\S]{0,140}<ProtectedRoute role="admin">\\s*<VisitorKioskPage`,
        'u',
      ),
    );
    expect(APP).toContain('if (isVisitorKioskPath(pathname)) return <VisitorKioskScreen />;');
    // The kiosk tree is returned from the branch, so the shell - and everything it renders - is never
    // mounted at the counter.
    expect(APP.indexOf('if (isVisitorKioskPath(pathname))')).toBeLessThan(
      APP.indexOf('<AppShell>'),
    );
  });

  it('is not offered by the rail, and knows nothing about it', () => {
    // A wall display is typed into, not navigated to; the rail that does not know it cannot be asked
    // to link a session the office never signed out of.
    expect(SHELL).not.toContain('gate-display');
    expect(KIOSK_SOURCE).not.toContain('NAV_BY_ROLE');
    for (const forbidden of [
      'AppShell',
      'NavLink',
      'Sign out',
      'signOut',
      'useBadgeCounts',
      'Dashboard',
    ]) {
      expect(KIOSK_SOURCE, `the kiosk reached for ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('fills the counter instead of a page column', () => {
    expect(PAGE).toContain('min-h-dvh');
    expect(PAGE).toContain('text-lg');
  });
});

describe('one write and no reads', () => {
  it('books through the route the desk already uses', () => {
    // There is no kiosk-only write, no kiosk-only rule: the visit written here is a row in the same
    // book the office works from, through the same hook and the same body builder.
    expect(PAGE).toContain('const issue = useIssueVisitorPass();');
    expect(PAGE).toContain('issue.mutate(visitorRequestBody(form)');
    expect(BOOK_HOOK).toContain("apiPost<WireVisitorPassResult>('/api/v1/visitors', body)");
    expect(PAGE).not.toContain('apiPost');
  });

  it('reads nothing - no book, no detail, no count', () => {
    // The screen's whole circle is the one visit being booked; a kiosk that lists the building's other
    // visitors would leak them by being looked at, and the detail read is the only surface the whole
    // document number reaches.
    for (const forbidden of [
      'useVisitorBook',
      'useVisitorDetail',
      'apiGet',
      'WireVisitorPassDetail',
      'visitorRecordKey',
      'visitorDetailRows',
    ]) {
      expect(KIOSK_SOURCE, `the kiosk reached for ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('never ends a visit', () => {
    // Return, revoke and the document hand-back belong to the book, where an officer sees the row.
    // A departure pressed here would be a stranger signing away somebody else's pass.
    for (const forbidden of [
      'useReturnVisitorPass',
      'useRevokeVisitorPass',
      'useRecordIdReturn',
      '/return',
      '/revoke',
      '/id-returned',
    ]) {
      expect(KIOSK_SOURCE, `the kiosk reached for ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('carries no device credential, and touches no other module', () => {
    for (const forbidden of [
      'X-Device-Key',
      'X-Device-Id',
      'secretDigest',
      'campus',
      '/api/v1/students',
      '/api/v1/rfid',
    ]) {
      expect(KIOSK_SOURCE, `the kiosk reached for ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe('the two steps, and what travels between them', () => {
  it('checks only the step being left, through the model', () => {
    // The panel never branches on which boxes exist; `kioskStepErrors` owns the split, and it is the
    // book's own two halves asked one at a time.
    expect(PAGE).toContain('const problems = kioskStepErrors(step, form, Date.now());');
    expect(PAGE).not.toContain('validateVisitorForm');
    expect(MODEL).toContain('return visitorStepErrors(form);');
    expect(MODEL).toContain('return staffStepErrors(form, nowMs);');
    expect(BOOK_MODEL).toContain('export function validateVisitorForm');
  });

  it('returns an API refusal about a box to the screen that drew that box', () => {
    expect(PAGE).toContain('stepForIssue(first.path)');
    expect(MODEL).toContain("field === 'uid' || field === 'validFrom' || field === 'validUntil'");
  });

  it('carries every answer forward, and nothing back', () => {
    // The officer sees the visitor's five boxes already filled because the same `form` state travels
    // between steps; going back keeps them, and only the Next visitor button clears them.
    expect(PAGE).toContain("setStep('staff');");
    expect(PAGE.split('newVisitorForm(Date.now())').length - 1).toBe(2);
    expect(PAGE).toContain("setStep('visitor');");
    expect(PAGE).toContain('setIssued(null);');
  });

  it('says which step the counter is on, and what it is for', () => {
    expect(PAGE).toContain('Step 1 of 2');
    expect(PAGE).toContain('Step 2 of 2');
    expect(PAGE).toContain("'Visitor check-in \\u00b7 RH-STI'");
  });

  it('asks the document as a choice and the number as a copy, never defaulted', () => {
    expect(PAGE).toContain('options={VISITOR_ID_TYPE_OPTIONS}');
    expect(PAGE).toContain('placeholder="Choose the document"');
    expect(PAGE).toContain('placeholder="Copy it as printed"');
    // The mask is promised to the visitor before they type the number, because the hint is where the
    // screen says what will be visible later - and the whole number never is.
    expect(PAGE).toContain('Only the last characters ever appear back on a screen');
  });
});

describe('the confirmation keeps the number masked', () => {
  it('shows the held document through the row mask, and nothing else', () => {
    expect(PAGE).toContain('const held = heldIdLine(pass);');
    expect(PAGE).toContain('Holding: {held}');
    // The masked line is the book's own row helper applied to the returned pass: one mask, one rule,
    // both screens.
    expect(MODEL).toContain('return visitorRowId(pass);');
  });

  it('has no way to reach the whole number at all', () => {
    // Not even as a leftover import: the field lives on the detail response this screen never asks
    // for, so rendering it would first require changing the read - the contract the book's own
    // wiring test pins from the other side.
    expect(PAGE).not.toContain('presentedIdNumber,');
    expect(PAGE.split('form.presentedIdNumber').length - 1).toBe(1);
    // The number on the confirmation is the card's UID, which the visitor carries out - never the
    // document's, which stays in the drawer and in the mask.
    expect(MODEL).toContain("infoRow('Card', `UID ${pass.uidDisplay}`)");
  });

  it('leaves the whole number to the one panel the office fetches it for', () => {
    // The book side of the same ruling: the details panel asks `GET /visitors/:id` and renders the
    // answer through `visitorDetailRows`; the kiosk cannot, because it fetches nothing.
    expect(BOOK_PAGE).toContain('const detail = useVisitorDetail(openId);');
    expect(BOOK_PAGE).toContain('visitorDetailRows(pass, detail?.fullNumber)');
    expect(PAGE).not.toContain('useVisitorDetail');
  });

  it('starts the next visitor from an empty form', () => {
    // The last visitor's passport must not sit in a box for the next one to read off the screen.
    expect(PAGE).toContain('setErrors({});');
    expect(PAGE).toContain('issue.reset();');
    expect(PAGE).toContain('Next visitor');
  });
});
