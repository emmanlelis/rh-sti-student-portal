import { describe, expect, it } from 'vitest';

import { DEFAULT_VISITOR_PASS_HOURS, visitorIdTypeLabel, VISITOR_ID_TYPES } from '@rh-sti/shared';

import {
  localInputValue,
  newVisitorForm,
  validateVisitorForm,
  visitorRequestBody,
  type VisitorForm,
} from './book-model';
import {
  heldIdLine,
  isVisitorKioskPath,
  KIOSK_HOLDING_NOTE,
  KIOSK_WINDOW_HOURS,
  kioskConfirmationRows,
  kioskStepErrors,
  stepForIssue,
  VISITOR_KIOSK_PATH,
} from './kiosk-model';
import type { WireVisitorPass } from './types';

/**
 * The visitor kiosk, tested as the data it decides: which screen owns which box, where a refusal from
 * the API lands, and what the confirmation is allowed to say about the document in the drawer.
 *
 * The eight mistakes the form refuses belong to the book's model and are tested there; what belongs to
 * this file is the *split* - that asking the steps one after the other is the same check as asking the
 * book once, with no box falling between the two screens and none asked twice. The other half is the
 * mask: every string this model returns about a document is the server's masked row, never the number,
 * because the confirmation faces a lobby.
 */

const HOUR = 3_600_000;

const NOW = Date.UTC(2026, 10, 27, 4, 30, 0, 0);

const ID_NUMBER = 'P1234567A';
const ID_MASK = '••••••••567A';

/** A form with the visitor's five boxes answered; the officer's three come from the window pair. */
function form(over: Partial<VisitorForm> = {}): VisitorForm {
  return {
    ...newVisitorForm(NOW),
    fullName: 'A. Dela Cruz',
    host: 'Registrar',
    purpose: 'Delivering a package',
    presentedIdType: 'passport',
    presentedIdNumber: ID_NUMBER,
    ...over,
  };
}

function pass(over: Partial<WireVisitorPass> = {}): WireVisitorPass {
  return {
    id: '3f2a1b6c-0000-4000-8000-000000000001',
    fullName: 'A. Dela Cruz',
    host: 'Registrar',
    purpose: 'Delivering a package',
    rfidCardId: '9c1b2a3f-0000-4000-8000-000000000002',
    uidDisplay: '04:1A:2B:3C',
    presentedIdType: 'passport',
    presentedIdNumberMasked: ID_MASK,
    validFrom: new Date(NOW).toISOString(),
    validUntil: new Date(NOW + DEFAULT_VISITOR_PASS_HOURS * HOUR).toISOString(),
    status: 'active',
    windowState: 'current',
    displayLabel: 'On site',
    closedAt: null,
    issuedByName: 'M. Reyes',
    closedByName: null,
    idReturnedAt: null,
    idReturnedByName: null,
    idHeld: true,
    readAt: new Date(NOW).toISOString(),
    canClose: true,
    canRecordIdReturn: false,
    ...over,
  };
}

describe('the kiosk address', () => {
  it('is one path under the wall-screen family, and tolerates the typed trailing slash', () => {
    expect(VISITOR_KIOSK_PATH).toBe('/gate-display/visitor');
    expect(isVisitorKioskPath(VISITOR_KIOSK_PATH)).toBe(true);
    expect(isVisitorKioskPath(`${VISITOR_KIOSK_PATH}/`)).toBe(true);
  });

  it('is not a door and is not the office', () => {
    // The two monitors and the book's own section all answer to different paths; claiming any of them
    // would put a check-in form where a feed was being watched, or the reverse.
    for (const other of [
      '/gate-display/entrance',
      '/gate-display/exit',
      '/gate-display',
      '/admin/visitors',
      '/gate-display/visitors',
      '/gate-display/visitor/next',
    ]) {
      expect(isVisitorKioskPath(other), `the kiosk claimed ${other}`).toBe(false);
    }
  });
});

describe('what each step refuses', () => {
  it('asks the visitor only about the visitor', () => {
    // A brand-new form has the officer's plastic box still blank; that is the *next* screen's refusal,
    // and parking it on this one would tell a visitor to scan a card they never touched.
    const fresh = newVisitorForm(NOW);
    const visitor = kioskStepErrors('visitor', fresh, NOW);

    expect(Object.keys(visitor).sort()).toEqual([
      'fullName',
      'host',
      'presentedIdNumber',
      'presentedIdType',
      'purpose',
    ]);
    expect(visitor.uid).toBeUndefined();
    expect(visitor.validFrom).toBeUndefined();
  });

  it('asks the officer only about the plastic and the hours', () => {
    const staff = kioskStepErrors('staff', form({ uid: '' }), NOW);

    expect(Object.keys(staff)).toEqual(['uid']);
  });

  it('advances from nothing once the pass is booked', () => {
    // The confirmation is the write's answer, not a step with boxes of its own; a form left broken
    // behind it cannot make it refuse again.
    expect(kioskStepErrors('confirmed', newVisitorForm(NOW), NOW)).toEqual({});
  });

  it('partitions the book one form: every box is on exactly one step', () => {
    const broken = form({
      fullName: '',
      host: '',
      purpose: '',
      presentedIdType: '',
      presentedIdNumber: '---',
      uid: '',
      validFrom: 'nonsense',
      validUntil: 'nonsense',
    });

    const visitor = Object.keys(kioskStepErrors('visitor', broken, NOW));
    const staff = Object.keys(kioskStepErrors('staff', broken, NOW));
    const whole = Object.keys(validateVisitorForm(broken, NOW));

    expect([...visitor, ...staff].sort()).toEqual(whole.sort());
    expect(visitor.filter((field) => staff.includes(field))).toEqual([]);
  });
});

describe('the window the officer is offered', () => {
  it('prefills the hours the school books, as the shared rule reads them', () => {
    // Reuse, not restatement: the hint under the box and the service's ceiling are the same number
    // only while this constant travels from `@rh-sti/shared` untouched.
    expect(KIOSK_WINDOW_HOURS).toBe(DEFAULT_VISITOR_PASS_HOURS);

    const fresh = newVisitorForm(NOW);
    const hours = (instantOf(fresh.validUntil) - instantOf(fresh.validFrom)) / HOUR;

    expect(hours).toBe(DEFAULT_VISITOR_PASS_HOURS);
  });
});

function instantOf(local: string): number {
  const ms = Date.parse(local);
  if (Number.isNaN(ms)) throw new Error('fixture window is not an instant');

  return ms;
}

describe('where a refusal from the book lands', () => {
  it('returns the visitor boxes to the visitor step', () => {
    for (const field of ['fullName', 'host', 'purpose', 'presentedIdType', 'presentedIdNumber']) {
      expect(stepForIssue(field)).toBe('visitor');
    }
  });

  it('leaves the plastic and the hours on the staff step', () => {
    // A card that is already lent is not the visitor's fault to fix; the officer is the one standing
    // at the shelf, and the screen must not send them hunting for a box on the other step.
    for (const field of ['uid', 'validFrom', 'validUntil']) {
      expect(stepForIssue(field)).toBe('staff');
    }
  });

  it('keeps a refusal about the visit on the screen that made the booking', () => {
    // 409s name no field - a card that is not pass stock, a card already booked - and there is no box
    // to blame. The panel shows the server's sentence where the officer already is.
    for (const path of ['', '(root)', 'body', 'status', 'uid.0', 'validUntilX']) {
      expect(stepForIssue(path)).toBeNull();
    }
  });
});

describe('the confirmation, and the mask it must keep', () => {
  it('shows the document in the words and the mask the row carries', () => {
    expect(heldIdLine(pass())).toBe(`${visitorIdTypeLabel('passport')} ${ID_MASK}`);
  });

  it('never shows the number itself', () => {
    const line = heldIdLine(pass());

    expect(line).not.toContain(ID_NUMBER);
    expect(line).toContain(ID_MASK);
  });

  it('says nothing about a visit that recorded no document', () => {
    // The legacy row is not a kiosk booking - the API refuses one now - but the confirmation is built
    // from whatever row came back, and an absent document must read as absent, not as a placeholder
    // that claims the desk is holding something.
    expect(heldIdLine(pass({ presentedIdType: null, presentedIdNumberMasked: null }))).toBeNull();
    expect(heldIdLine(pass({ presentedIdType: null, presentedIdNumberMasked: ID_MASK }))).toBe(
      ID_MASK,
    );
  });

  it('names only the visit stood in front of the person reading it', () => {
    const rows = kioskConfirmationRows(pass());
    const labels = rows.map((row) => row.label);

    expect(labels).toEqual(['Seeing', 'Purpose', 'Card', 'Valid until', 'Booked by']);
    expect(rows.map((row) => row.value)).toEqual([
      'Registrar',
      'Delivering a package',
      'UID 04:1A:2B:3C',
      expect.any(String),
      'M. Reyes',
    ]);
  });

  it('holds no document number in any line it prints', () => {
    const everything = [
      ...kioskConfirmationRows(pass()).map((row) => row.value),
      KIOSK_HOLDING_NOTE,
    ];

    expect(everything.join(' ')).not.toContain(ID_NUMBER);
    // The eight documents, and the only promise the screen makes about the one in the drawer.
    expect(KIOSK_HOLDING_NOTE).toContain('holding');
    expect(VISITOR_ID_TYPES.length).toBeGreaterThan(0);
  });
});

describe('the request the second step sends', () => {
  it('is the book one body, built from the same two steps', () => {
    const filled = form({ uid: '04:1A:2B:3C' });
    const body = visitorRequestBody(filled);

    expect(body.presentedIdNumber).toBe(ID_NUMBER);
    expect(body.uid).toBe('04:1A:2B:3C');
    expect(Date.parse(body.validFrom)).toBe(instantOf(filled.validFrom));
    expect(localInputValue(Date.parse(body.validUntil))).toBe(filled.validUntil);
  });
});
