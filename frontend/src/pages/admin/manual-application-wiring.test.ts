import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That the counter's filing goes through the door the office's flow already uses.
 *
 * Nothing here is a rule about who may file for whom - `POST /applications/office` and the locked gate
 * behind `POST /id-records` decide that, and the backend suite proves it. What this suite can only prove
 * by reading the source is the wiring the browser has to get right: that the manual screen asks the
 * counter's endpoint rather than the student's, that its two pictures travel by the desk's route
 * because there is no student session to carry them, that it never asks the account question, and that
 * the finished request is sent to the print desk rather than described as waiting for a reviewer.
 */

const APP = sourceOf('../../App.tsx');
const PAGE = sourceOf('./ManualApplicationPage.tsx');
const QUEUE = sourceOf('./ReviewQueuePage.tsx');
const DETAIL = sourceOf('./ReviewDetailPage.tsx');
const HOOK = sourceOf('../../features/applications/use-office-application.ts');
const QUEUE_HOOK = sourceOf('../../features/review/use-review.ts');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('the route', () => {
  it('belongs to the administrator role, and only that role gets in', () => {
    expect(APP).toMatch(
      /path="\/admin\/manual-application"[\s\S]{0,120}<ProtectedRoute role="admin">\s*<ManualApplicationPage \/>/u,
    );
  });

  it('is reached from ID applications, not from a tenth section of the rail', () => {
    expect(QUEUE).toContain('to="/admin/manual-application"');
    expect(QUEUE).toContain('Manual ID application');
    // The rail is the office's own nine sections; a way of filing is not a place.
    expect(SHELL).not.toContain('/admin/manual-application');
  });
});

describe('the way in', () => {
  it('asks the counter with the four boxes', () => {
    expect(HOOK).toContain("apiPost<ApplicationResponse>('/api/v1/applications/office', body)");
    expect(PAGE).toContain('useFileAtCounter()');
    expect(PAGE).toContain('officeIdentityRequest(identity)');
  });

  it('reads the draft back through the same key the review screens use', () => {
    expect(HOOK).toContain('applicationKeys.detail(application.id)');
    expect(PAGE).toContain('useApplicationDetail(applicationId ?? undefined)');
  });

  it('keys the form to the application it belongs to', () => {
    // Filing for the next student must not inherit the boxes the last one was typed into.
    expect(PAGE).toContain('<OfficeApplicationForm key={application.id}');
  });
});

describe('the pictures', () => {
  it('go up through the desk, because there is no student session behind them', () => {
    expect(PAGE).toContain('officeStudentId={studentId}');
    expect(PAGE.match(/officeStudentId=\{studentId\}/gu)).toHaveLength(2);
  });

  it('draws the signature on the pad, and sends it through the desk', () => {
    // Ruled 2026-11-24, and it overturned the reason this screen was built with a file picker: the
    // walk-in is a person signing on a screen, just at a counter instead of at home. The route is
    // still the office's, because no student session is behind the bytes - which is what the
    // `officeStudentId` the pad receives is for.
    expect(PAGE).toMatch(/<SignaturePad\b/u);
    expect(PAGE).not.toContain('<DocumentUpload');
    expect(PAGE).not.toContain('kind="signature"');
    const starts = PAGE.indexOf('<SignaturePad');
    const slot = PAGE.slice(starts, PAGE.indexOf('/>', starts));
    expect(slot).toContain('officeStudentId={studentId}');
    expect(slot).toContain('document={application.documents.signature}');
  });
});

describe('the account question', () => {
  it('is never asked on this screen', () => {
    // The school's ruling: a manual application excuses the verified-account requirement because there
    // is no account to verify. `submitGate` asks that question; this page uses the counter's gate, and
    // the vocabulary of the student's banner must not appear here at all.
    expect(PAGE).toContain('officeSubmitGate({');
    expect(PAGE).not.toMatch(/\bsubmitGate\(\{/u);
    expect(PAGE).not.toContain('accountSubmitNotice');
    expect(PAGE).not.toContain('accountStartNotice');
    expect(PAGE).not.toContain('accountStatus');
  });
});

describe('where the request goes once it is sent', () => {
  it("says the desk's own submission is the verdict, and points at Print ID", () => {
    // Ruled 2026-11-26, and it replaced the copy this screen shipped with: a request the office typed
    // and sent carries its own approval, so the next screen is the print desk and not the queue.
    expect(PAGE).toContain('Submit it for printing');
    expect(PAGE).toContain('it is also the verdict');
    expect(PAGE).toContain('to="/admin/print-id"');
    // Read across the line breaks prettier gives JSX prose, so the pin is the sentence, not its wrap.
    expect(PAGE.replace(/\s+/g, ' ')).toContain('goes straight to Print ID. No student account');
  });

  it('no longer tells the desk to expect a reviewer', () => {
    expect(PAGE).not.toContain('Send it for review');
    expect(PAGE).not.toContain('joins the queue');
    expect(PAGE).not.toContain('the same queue, the same reviewer');
    expect(PAGE).not.toContain('what the reviewer reads');
  });
});

describe('what the reviewer sees', () => {
  it('tags the row and the detail with the door it came through', () => {
    expect(QUEUE).toContain("item.source === 'office'");
    expect(DETAIL).toContain("application.source === 'office'");
    expect(QUEUE).toContain('label="Filed by office"');
    expect(DETAIL).toContain('label="Filed by office"');
  });

  it('does not tag the ones that came through the portal', () => {
    // A tag on every row says nothing; the office is looking for the rows nobody signed in to file.
    expect(QUEUE.match(/label="Filed by office"/gu)).toHaveLength(1);
    expect(DETAIL.match(/label="Filed by office"/gu)).toHaveLength(1);
  });

  it('filters the list by the door, and asks the API rather than the page', () => {
    expect(QUEUE).toContain('...(sourceFilter ? { source: sourceFilter } : {})');
    expect(QUEUE_HOOK).toContain("params.set('source', filter.source)");
    // Two readings of the same queue need two cache keys, or page 1 of the counter's rows answers a
    // request for all the rows.
    expect(QUEUE_HOOK).toContain("['review-queue', filter.page, filter.source ?? 'any']");
  });

  it('offers the door as the only filter, and no status with it', () => {
    // The owner's ruling, 2026-11-23: every row here is waiting for the same thing, so a status the
    // reviewer could choose was a control over a list that cannot hold more than two states - and an
    // approved request has already left for Print ID.
    expect(QUEUE).not.toContain('statusFilter');
    expect(QUEUE).not.toContain('REVIEW_QUEUE_STATUSES');
    expect(QUEUE).not.toContain('Any status');
    expect(QUEUE).toContain('Filed by');
    expect(QUEUE.match(/<select/gu)).toHaveLength(1);
  });

  it('starts the filtered list at its first page', () => {
    expect(QUEUE.replace(/\s+/g, ' ')).toContain(
      'setSourceFilter(event.target.value); setPage(1);',
    );
  });
});
