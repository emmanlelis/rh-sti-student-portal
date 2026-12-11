import { describe, expect, it } from 'vitest';

import {
  VISITOR_ID_TYPES,
  VISITOR_PASS_STATUSES,
  VISITOR_TEXT_LIMITS,
  VISITOR_WINDOW_MESSAGES,
  VISITOR_WINDOW_STATES,
  defaultVisitorPassWindow,
  visitorIdTypeLabel,
  visitorLimitMessage,
  visitorPassDisplayLabel,
  visitorPassStatusLabel,
  visitorWindowStateLabel,
  type VisitorPassStatus,
  type VisitorWindowState,
} from '@rh-sti/shared';

import { formatDateTime } from '../../lib/status-presentation';
import {
  buildVisitorQuery,
  hasErrors,
  idReturnNotice,
  instantFromLocalInput,
  localInputValue,
  newVisitorForm,
  passNotice,
  staffStepErrors,
  validateVisitorForm,
  visitorDetailRows,
  visitorIdTypeName,
  visitorRequestBody,
  visitorRowId,
  visitorStepErrors,
  visitorTone,
  VISITOR_ID_TYPE_OPTIONS,
  VISITOR_STATUS_FILTERS,
  VISITOR_WINDOW_FILTERS,
  type VisitorForm,
} from './book-model';
import type { WireVisitorPass } from './types';

/**
 * The visitor book's model, tested as the data it is: what the desk may send, which box carries which
 * refusal, what colour a row wears, and what the details panel says about one visit.
 *
 * The rules the browser shares with the API - the character ceilings, the window the school honours,
 * the words for a status - are imported from `@rh-sti/shared`, so this file checks the pinning rather
 * than the wording: that the model asks the shared rule and hands its answer through unchanged. A
 * sentence retyped on this side would be a second answer, and the one that goes stale when the
 * service's moves.
 *
 * The clock is the other half of the work. Each instant a form below carries is produced by
 * `localInputValue` rather than written out, because the box the desk types into is a *wall clock*
 * control and `Date.parse` reads it back in the browser's own zone; a test that hardcoded a UTC string
 * would pass or fail on the machine's offset instead of on the rule.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Any fixed instant: the window rule is arithmetic about offsets, so the zone it names is beside the point. */
const NOW = Date.UTC(2026, 10, 27, 4, 30, 0, 0);

/** A document the desk copied, and the mask the server would send back for it. */
const ID_NUMBER = 'P1234567A';
const ID_MASK = '••••••••567A';

const FILLED: Omit<VisitorForm, 'validFrom' | 'validUntil'> = {
  fullName: 'A. Dela Cruz',
  host: 'Registrar',
  purpose: 'Delivering a package',
  presentedIdType: 'passport',
  presentedIdNumber: ID_NUMBER,
  uid: '04:1A:2B:3C',
};

function formFrom(fromMs: number, untilMs: number, over: Partial<VisitorForm> = {}): VisitorForm {
  return {
    ...FILLED,
    validFrom: localInputValue(fromMs),
    validUntil: localInputValue(untilMs),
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
    validUntil: new Date(NOW + 8 * HOUR).toISOString(),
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

/** The details panel addressed by label, so a case says which fact it is about. */
function detail(passRow: WireVisitorPass, label: string, fullNumber?: string | null): string {
  const row = visitorDetailRows(passRow, fullNumber).find((entry) => entry.label === label);
  if (!row) throw new Error(`no ${label} row`);

  return row.value;
}

describe('the read the book makes', () => {
  it('always asks for a page, and for nothing else unless the desk chose it', () => {
    expect(buildVisitorQuery({ page: 1 })).toBe('page=1&perPage=20');
    expect(buildVisitorQuery({ page: 3, status: '', search: '   ' })).toBe('page=3&perPage=20');
  });

  it('sends a status and a search trimmed, and encodes the search it was given', () => {
    expect(buildVisitorQuery({ page: 2, status: 'active', search: '  A. Dela  ' })).toBe(
      'page=2&perPage=20&status=active&search=A.+Dela',
    );
  });

  it('sends a document number whole and as typed, because the read folds it', () => {
    expect(buildVisitorQuery({ page: 1, idNumber: ' 1234-567A ' })).toBe(
      'page=1&perPage=20&idNumber=1234-567A',
    );
    expect(buildVisitorQuery({ page: 1, idNumber: '   ' })).toBe('page=1&perPage=20');

    // Three boxes, one query: the drawer is asked by status, name and number together rather than by
    // whichever one the desk happened to type last.
    expect(buildVisitorQuery({ page: 1, status: 'revoked', search: 'A.', idNumber: 'P1' })).toBe(
      'page=1&perPage=20&status=revoked&search=A.&idNumber=P1',
    );
  });

  it('offers the book in three words it did not invent', () => {
    expect(VISITOR_STATUS_FILTERS[0]).toEqual({ value: '', label: 'Any visit' });
    expect(VISITOR_STATUS_FILTERS.slice(1)).toEqual(
      VISITOR_PASS_STATUSES.map((value) => ({ value, label: visitorPassStatusLabel(value) })),
    );
  });

  it('offers the window in four words a desk can read beside the rows', () => {
    // The order is the box's order, and the words are the ones the badges print, so the desk that picks
    // `Expired` knows what it is about to see. A fifth value would be a window the read cannot answer.
    expect(VISITOR_WINDOW_FILTERS).toEqual([
      { value: '', label: 'Any window' },
      { value: 'current', label: 'Current' },
      { value: 'future', label: 'Upcoming' },
      { value: 'lapsed', label: 'Expired' },
    ]);
    expect(VISITOR_WINDOW_FILTERS.map((option) => option.label)).toEqual([
      'Any window',
      'Current',
      'Upcoming',
      'Expired',
    ]);
    // Every word is the shared one for its window, so a second list of sentences cannot drift from the
    // badge it is meant to match.
    for (const option of VISITOR_WINDOW_FILTERS) {
      if (option.value === '') continue;
      expect(option.label).toBe(visitorWindowStateLabel(option.value));
    }
  });

  it('keeps the window box and the visit box asking different questions', () => {
    // Neither list borrows the other's words: `returned` is not a window and `lapsed` is not a state, and
    // a box that offered both would let the desk ask for something the book does not record.
    const statusValues = VISITOR_STATUS_FILTERS.map((option) => option.value);
    const windowValues = VISITOR_WINDOW_FILTERS.map((option) => option.value);

    expect([...windowValues.filter((value) => value !== '')].sort()).toEqual([
      ...[...VISITOR_WINDOW_STATES].sort(),
    ]);
    expect(statusValues).not.toContain('lapsed');
    expect(statusValues).not.toContain('expired');
    expect(windowValues).not.toContain('returned');
    expect(windowValues).not.toContain('active');
  });

  it('sends the window the desk chose and nothing for the box it left on any', () => {
    expect(buildVisitorQuery({ page: 1, window: 'lapsed' })).toBe(
      'page=1&perPage=20&window=lapsed',
    );
    expect(buildVisitorQuery({ page: 1, window: '' })).toBe('page=1&perPage=20');
    expect(buildVisitorQuery({ page: 1 })).toBe('page=1&perPage=20');
  });

  it('asks for a window and a state together, and keeps the other two boxes working', () => {
    expect(
      buildVisitorQuery({
        page: 2,
        status: 'returned',
        window: 'lapsed',
        search: '  A. Dela  ',
        idNumber: '1234-567A',
      }),
    ).toBe('page=2&perPage=20&status=returned&window=lapsed&search=A.+Dela&idNumber=1234-567A');
    // One box set and one left on any is still a window query, not a status query with a stray value.
    expect(buildVisitorQuery({ page: 1, status: 'active', window: 'current' })).toBe(
      'page=1&perPage=20&status=active&window=current',
    );
  });
});

describe('the window the form opens with', () => {
  it('prefills the shared default, so a booking is a name typed rather than four boxes filled', () => {
    const form = newVisitorForm(NOW);
    const window = defaultVisitorPassWindow(NOW);

    // The document is the one box deliberately left blank: eight pieces of plastic, and a default would
    // put a passport in the drawer's record for a visitor who showed a driver's licence.
    expect([form.fullName, form.host, form.purpose, form.presentedIdType, form.uid]).toEqual([
      '',
      '',
      '',
      '',
      '',
    ]);
    expect(instantFromLocalInput(form.validFrom)).toBe(window.fromMs);
    expect(instantFromLocalInput(form.validUntil)).toBe(window.untilMs);
  });

  it('writes an instant the way the control reads it back', () => {
    // The round trip is the whole claim. A prefill printed in UTC survives it only on a machine whose
    // offset is nil, and the desk in the building is not standing on such a machine.
    const at = new Date(2026, 10, 27, 9, 5, 0, 0).getTime();

    expect(localInputValue(at)).toBe('2026-11-27T09:05');
    expect(instantFromLocalInput(localInputValue(at))).toBe(at);
  });

  it('pads the hour and the minute the way the control wants them', () => {
    const at = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();

    expect(localInputValue(at)).toBe('2026-01-01T00:00');
    expect(instantFromLocalInput(localInputValue(at))).toBe(at);
  });

  it('refuses a box that is empty or half typed rather than guessing a moment', () => {
    for (const value of ['', '   ', '2026-11-27T9:']) {
      expect(Number.isNaN(instantFromLocalInput(value)), value).toBe(true);
    }
  });
});

describe('what the desk typed, checked before it travels', () => {
  it('accepts the window the form opens with, once the names are typed', () => {
    const prefilled = newVisitorForm(NOW);

    expect(validateVisitorForm({ ...prefilled, ...FILLED }, NOW)).toEqual({});
  });

  it('holds the prefilled window to no error of its own', () => {
    // The boxes the desk has not touched yet are reported as empty, which is a different question
    // from whether the hours it was given are ones the school will honour.
    const errors = validateVisitorForm(newVisitorForm(NOW), NOW);

    expect([errors.validFrom, errors.validUntil]).toEqual([undefined, undefined]);
    expect(Object.keys(errors).sort()).toEqual([
      'fullName',
      'host',
      'presentedIdNumber',
      'presentedIdType',
      'purpose',
      'uid',
    ]);
  });

  it('names every box that was left empty', () => {
    const errors = validateVisitorForm(
      formFrom(NOW, NOW + HOUR, { fullName: '  ', host: '', purpose: '', uid: ' ' }),
      NOW,
    );

    expect([errors.fullName, errors.host, errors.purpose]).toEqual([
      'This box is required.',
      'This box is required.',
      'This box is required.',
    ]);
    expect(errors.uid).toBe('Scan or type the UID of the card.');
    expect(hasErrors(errors)).toBe(true);
  });

  it('refuses an over-long box with the shared sentence, at the shared length', () => {
    const errors = validateVisitorForm(
      formFrom(NOW, NOW + HOUR, {
        fullName: 'x'.repeat(VISITOR_TEXT_LIMITS.fullName + 1),
        purpose: 'x'.repeat(VISITOR_TEXT_LIMITS.purpose + 1),
      }),
      NOW,
    );

    expect(errors.fullName).toBe(visitorLimitMessage('fullName'));
    expect(errors.purpose).toBe(visitorLimitMessage('purpose'));
    expect(errors.host).toBeUndefined();
  });

  it('lets a name that is exactly the ceiling through', () => {
    const form = formFrom(NOW, NOW + HOUR, { fullName: 'x'.repeat(VISITOR_TEXT_LIMITS.fullName) });

    expect(validateVisitorForm(form, NOW).fullName).toBeUndefined();
  });

  it('blames the end for a window that runs backwards', () => {
    const errors = validateVisitorForm(formFrom(NOW + HOUR, NOW), NOW);

    expect(errors.validUntil).toBe(VISITOR_WINDOW_MESSAGES.ordered);
    expect(errors.validFrom).toBeUndefined();
  });

  it('blames the start for a visit logged too long after it began', () => {
    // The split is the service's own: `tooOld` is a fact about when the visit started, so the box the
    // desk is told about is the one it typed wrongly.
    const errors = validateVisitorForm(formFrom(NOW - 30 * HOUR, NOW - 20 * HOUR), NOW);

    expect(errors.validFrom).toBe(VISITOR_WINDOW_MESSAGES.tooOld);
    expect(errors.validUntil).toBeUndefined();
  });

  it('blames the end for a pass booked further ahead than the book is kept', () => {
    const errors = validateVisitorForm(formFrom(NOW + 2 * HOUR, NOW + 31 * DAY), NOW);

    expect(errors.validUntil).toBe(VISITOR_WINDOW_MESSAGES.tooFarAhead);
    expect(errors.validFrom).toBeUndefined();
  });

  it('asks for a date and a time on a box it cannot read, and judges no window', () => {
    // Without two instants there is nothing to order: a blank start reported as beginning too far in
    // the past would send the desk to the wrong box.
    const errors = validateVisitorForm({ ...FILLED, validFrom: '', validUntil: 'not a date' }, NOW);

    expect(Object.keys(errors)).toEqual(['validFrom', 'validUntil']);
    expect(errors.validFrom).toBe('Give a date and a time.');
    expect(errors.validUntil).toBe('Give a date and a time.');
  });

  it('says nothing when the desk filled the boxes it was given', () => {
    expect(hasErrors(validateVisitorForm(formFrom(NOW - HOUR, NOW + HOUR), NOW))).toBe(false);
  });
});

describe('the request that goes out', () => {
  it('sends the names trimmed and the window as the instants the boxes meant', () => {
    const body = visitorRequestBody(
      formFrom(NOW - 90 * 60_000, NOW + 3 * HOUR, {
        fullName: '  A. Dela Cruz  ',
        uid: ' 04:1A ',
        presentedIdNumber: ' 1234-567A ',
      }),
    );

    expect(body.fullName).toBe('A. Dela Cruz');
    expect(body.uid).toBe('04:1A');
    expect(Date.parse(body.validFrom)).toBe(NOW - 90 * 60_000);
    expect(Date.parse(body.validUntil)).toBe(NOW + 3 * HOUR);
    expect(body.validFrom.endsWith('Z')).toBe(true);
  });

  it('sends the document whole, because the read is what masks it', () => {
    // This is the one place a number is written out in full, and it travels one way: the service
    // stores it, and every view back comes with the last four characters and eight bullets.
    const body = visitorRequestBody(formFrom(NOW, NOW + HOUR, { presentedIdType: 'sss_id' }));

    expect(body.presentedIdType).toBe('sss_id');
    expect(body.presentedIdNumber).toBe(ID_NUMBER);
    expect(Object.keys(body).sort()).toEqual(
      [
        'fullName',
        'host',
        'presentedIdNumber',
        'presentedIdType',
        'purpose',
        'uid',
        'validFrom',
        'validUntil',
      ].sort(),
    );
  });
});

describe('the colour a row wears', () => {
  it('colours an open pass by its window, because that is the question the desk acts on', () => {
    expect(visitorTone(pass({ windowState: 'current' }))).toBe('success');
    expect(visitorTone(pass({ windowState: 'future' }))).toBe('info');
    expect(visitorTone(pass({ windowState: 'lapsed' }))).toBe('warning');
  });

  it('colours a closed pass by how it closed, whatever its window says', () => {
    // A revoked pass whose window also ran out is still the row somebody has to follow up, and the
    // desk - not the clock - is what ended it.
    const closed = (status: VisitorPassStatus, windowState: VisitorWindowState) =>
      visitorTone(pass({ status, windowState, canClose: false }));

    expect(closed('returned', 'lapsed')).toBe('neutral');
    expect(closed('returned', 'current')).toBe('neutral');
    expect(closed('revoked', 'current')).toBe('danger');
    expect(closed('revoked', 'lapsed')).toBe('danger');
  });
});

describe('the facts behind one visit', () => {
  it('lists them in the order a desk reads them when it has to justify a pass', () => {
    expect(visitorDetailRows(pass()).map((row) => row.label)).toEqual([
      'Host',
      'Purpose',
      'Card',
      'Presented ID',
      'Valid from',
      'Valid until',
      'Booked by',
      'Ended',
      'ID returned',
      'Read at',
    ]);
  });

  it('opens the plastic with the number the scanner reads', () => {
    expect(detail(pass({ uidDisplay: '04:AA:BB:CC' }), 'Card')).toBe('UID 04:AA:BB:CC');
  });

  it('names the document and the mask the server sent, and nothing else', () => {
    expect(detail(pass(), 'Presented ID')).toBe(`Passport ${ID_MASK}`);
    expect(detail(pass({ presentedIdType: 'school_id' }), 'Presented ID')).toBe(
      `School ID ${ID_MASK}`,
    );
  });

  it('draws the row from the mask it was given rather than from the number', () => {
    // The list carries no whole number, so a model that computed a mask here would be inventing the
    // characters it hides - the row can only repeat what the read returned.
    expect(detail(pass({ presentedIdNumberMasked: '••••••••9ZZZ' }), 'Presented ID')).toBe(
      'Passport ••••••••9ZZZ',
    );
    expect(visitorRowId(pass())).toBe(`Passport ${ID_MASK}`);
  });

  it('says nothing about a document when the visit recorded none', () => {
    // A row from before the custody rule has an empty word and an empty mask, and a placeholder would
    // read as a passport sitting in the drawer for a visit that took nothing.
    const legacy = pass({ presentedIdType: null, presentedIdNumberMasked: null, idHeld: false });

    expect(detail(legacy, 'Presented ID')).toBe('Not on file');
    expect(visitorRowId(legacy)).toBeNull();
  });

  it('shows a whole number only on the read that was handed one', () => {
    const rows = (fullNumber?: string | null) =>
      visitorDetailRows(pass(), fullNumber).map((row) => row.label);

    expect(rows()).not.toContain('ID number');
    expect(rows(null)).toContain('ID number');
    expect(rows(ID_NUMBER)).toContain('ID number');
    expect(detail(pass(), 'ID number', ID_NUMBER)).toBe(ID_NUMBER);
  });

  it('says whose hand the document is in, from the server’s flags alone', () => {
    const givenBack = new Date(NOW + 2 * HOUR).toISOString();

    expect(
      detail(pass({ idReturnedAt: givenBack, idReturnedByName: 'J. Lim' }), 'ID returned'),
    ).toBe(`${formatDateTime(givenBack)} by J. Lim`);
    // An ending with no name on it still happened, and the row says when rather than inventing a someone.
    expect(detail(pass({ idReturnedAt: givenBack, idReturnedByName: null }), 'ID returned')).toBe(
      formatDateTime(givenBack),
    );

    expect(
      detail(pass({ status: 'revoked', canClose: false, canRecordIdReturn: true }), 'ID returned'),
    ).toBe('Still in the drawer - the visit was revoked and nobody has recorded the hand-back');

    // A Return settles both debts in one statement, so the document is held only until the card is.
    expect(
      detail(
        pass({ status: 'returned', canClose: false, idHeld: true, canRecordIdReturn: false }),
        'ID returned',
      ),
    ).toBe('In the drawer - given back with the card');

    expect(
      detail(
        pass({
          status: 'returned',
          canClose: false,
          idHeld: false,
          idReturnedAt: givenBack,
          idReturnedByName: null,
        }),
        'ID returned',
      ),
    ).toBe(formatDateTime(givenBack));

    expect(detail(pass({ idHeld: false, canRecordIdReturn: false }), 'ID returned')).toBe(
      'Not on file',
    );
  });

  it('explains a pass nobody closed by the window it is actually in', () => {
    // Three open answers, not one: the gate opens now, has not started, or has stopped, and a row that
    // called all three "still opens" told a desk to send security to a corridor the plastic left.
    expect(detail(pass({ windowState: 'current', displayLabel: 'On site' }), 'Ended')).toBe(
      'Not ended - On site, and the gate opens while the window runs',
    );
    expect(detail(pass({ windowState: 'future', displayLabel: 'Upcoming' }), 'Ended')).toBe(
      'Not ended - Upcoming, and the gate starts opening when the window does',
    );
    expect(detail(pass({ windowState: 'lapsed', displayLabel: 'Expired' }), 'Ended')).toBe(
      'Not ended - Expired, so the gate no longer opens for this card',
    );
  });

  it('says the desk closed it, even on a row with no stamp to show', () => {
    expect(
      detail(
        pass({ status: 'returned', windowState: 'current', displayLabel: 'Returned' }),
        'Ended',
      ),
    ).toBe('Returned - the gate no longer opens for this card');
    expect(
      detail(pass({ status: 'revoked', windowState: 'lapsed', displayLabel: 'Revoked' }), 'Ended'),
    ).toBe('Revoked - the gate no longer opens for this card');
  });

  it('cannot say one thing about the gate while the badge says another', () => {
    // The badge wears `displayLabel` and the explanation is built from the status and window the server
    // composed that label out of, so over all nine pairs one sentence carries the other’s word, and
    // only the pair the gate really opens for claims it opens.
    for (const status of VISITOR_PASS_STATUSES) {
      for (const windowState of VISITOR_WINDOW_STATES) {
        const displayLabel = visitorPassDisplayLabel(status, windowState);
        const explanation = detail(
          pass({ status, windowState, displayLabel, closedAt: null }),
          'Ended',
        );

        expect(explanation).toContain(displayLabel);
        expect(explanation.includes('the gate opens while the window runs')).toBe(
          displayLabel === 'On site',
        );
      }
    }
  });

  it('names who ended a visit, and whose booking it cannot attribute', () => {
    const closedAt = new Date(NOW + HOUR).toISOString();

    expect(detail(pass({ status: 'revoked', closedAt, closedByName: 'J. Lim' }), 'Ended')).toBe(
      `${formatDateTime(closedAt)} by J. Lim`,
    );

    // An administrator whose own record has no name on it still ended something, and the row says when
    // rather than inventing a someone.
    expect(detail(pass({ status: 'returned', closedAt, closedByName: null }), 'Ended')).toBe(
      formatDateTime(closedAt),
    );

    expect(detail(pass({ issuedByName: null }), 'Booked by')).toBe('Not on file');
  });
});

describe('the two steps the kiosk splits one form into', () => {
  it('asks the visitor step only what the person in front of the desk answers', () => {
    const form = formFrom(NOW, NOW + HOUR, { uid: '' });

    expect(visitorStepErrors(form)).toEqual({});
    expect(Object.keys(staffStepErrors(form, NOW))).toEqual(['uid']);
  });

  it('refuses the document as two boxes, and neither of them is the plastic', () => {
    expect(
      visitorStepErrors(formFrom(NOW, NOW + HOUR, { presentedIdType: '' })).presentedIdType,
    ).toBe('Choose the document they showed.');

    // A box of dashes holds no number and the drawer cannot be searched for it: the fold is the test.
    expect(
      visitorStepErrors(formFrom(NOW, NOW + HOUR, { presentedIdNumber: '  --  ' }))
        .presentedIdNumber,
    ).toBe('This box is required.');

    expect(
      visitorStepErrors(
        formFrom(NOW, NOW + HOUR, {
          presentedIdNumber: 'x'.repeat(VISITOR_TEXT_LIMITS.presentedIdNumber + 1),
        }),
      ).presentedIdNumber,
    ).toBe(visitorLimitMessage('presentedIdNumber'));
  });

  it('hands the book its whole form as the two steps added together', () => {
    const form = formFrom(NOW, NOW + HOUR, { host: '', uid: '' });

    expect(validateVisitorForm(form, NOW)).toEqual({
      ...visitorStepErrors(form),
      ...staffStepErrors(form, NOW),
    });
  });

  it('offers the documents the school has a word for, and no default among them', () => {
    expect(VISITOR_ID_TYPE_OPTIONS.map((option) => option.value)).toEqual([...VISITOR_ID_TYPES]);
    expect(VISITOR_ID_TYPE_OPTIONS.map((option) => option.label)).toEqual(
      VISITOR_ID_TYPES.map(visitorIdTypeLabel),
    );
  });
});

describe('what the office is told after a write', () => {
  it('repeats the row the server sent back, in the server’s word for it', () => {
    // `displayLabel` is the composed answer the read gives from status and window together, so a
    // notice cannot disagree with the badge on the row underneath it.
    expect(passNotice(pass({ displayLabel: 'Expired' }))).toBe(
      'A. Dela Cruz - expired, card 04:1A:2B:3C.',
    );
    expect(passNotice(pass({ status: 'returned', displayLabel: 'Returned' }))).toBe(
      'A. Dela Cruz - returned, card 04:1A:2B:3C.',
    );
  });
});

describe('what the office is told after the document comes back', () => {
  it('names the document and not the visit, because a hand-back changes no status', () => {
    // The row underneath the notice still reads `Revoked`; a notice built from `displayLabel` would say
    // the visit had just been reopened, which is the one thing the route refuses to write.
    const revoked = pass({
      status: 'revoked',
      displayLabel: 'Revoked',
      canClose: false,
      canRecordIdReturn: true,
    });

    expect(idReturnNotice(revoked)).toBe('A. Dela Cruz - passport given back, card 04:1A:2B:3C.');
    expect(idReturnNotice(revoked)).not.toContain('revoked');
  });

  it('still names a subject when the visit recorded no type', () => {
    expect(visitorIdTypeName(pass({ presentedIdType: null }))).toBe('Document');
    expect(idReturnNotice(pass({ presentedIdType: null }))).toBe(
      'A. Dela Cruz - document given back, card 04:1A:2B:3C.',
    );
  });

  it('carries no document number, whole or masked', () => {
    const notice = idReturnNotice(pass({ presentedIdNumberMasked: ID_MASK }));

    expect(notice).not.toContain(ID_NUMBER);
    expect(notice).not.toContain('•');
  });
});
