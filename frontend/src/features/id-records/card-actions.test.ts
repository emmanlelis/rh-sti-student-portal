import { describe, expect, it } from 'vitest';

import { ID_RECORD_STATUSES } from '@rh-sti/shared';

import {
  EMPTY_PRINT_FORM,
  canSubmitPrint,
  cardActionsFor,
  cardNoteFor,
  printRequestBody,
  validatePrint,
} from './card-actions';

/**
 * The card queue's policy, tested as the data it is: which buttons each status offers, and the
 * print form's one rule. The list mirrors the backend's preconditions, so a status that grew a
 * new exit without growing a button here would be a screen that hides a legal move.
 */

describe('cardActionsFor', () => {
  it('offers the lifecycle in the order the desk works it', () => {
    expect(cardActionsFor('pending_print').map((action) => action.kind)).toEqual(['print']);
    expect(cardActionsFor('printed').map((action) => action.kind)).toEqual(['print', 'ready']);
    expect(cardActionsFor('ready_for_release').map((action) => action.kind)).toEqual([
      'print',
      'release',
    ]);
    expect(cardActionsFor('released').map((action) => action.kind)).toEqual(['deactivate']);
  });

  it('offers nothing for the two closed statuses, and says why', () => {
    for (const status of ['replaced', 'deactivated'] as const) {
      expect(cardActionsFor(status)).toEqual([]);
      expect(cardNoteFor(status)).not.toBeNull();
    }
  });

  it('handles every status the vocabulary names', () => {
    for (const status of ID_RECORD_STATUSES) {
      expect(Array.isArray(cardActionsFor(status))).toBe(true);
    }
  });

  it('names the closed row’s last move as a loss, ruled on 2026-11-24', () => {
    // The office does not "deactivate" a card it handed over; a card that stops working in the
    // student's pocket was lost, and the register is where that is reported. The owner ruled the name
    // and the pair of writes, not a new state, so the kind still names the route the click commits.
    const [lost] = cardActionsFor('released');
    expect(lost?.label).toBe('Mark as lost');
    expect(lost?.kind).toBe('deactivate');
    expect(lost?.completion).toBe('Reported lost');
    // The consequence is read before the click, so it has to mention the second write the button makes.
    expect(lost?.consequence).toContain('RFID credential');
  });

  it('labels a second print as a reprint, and warns before the irreversible writes', () => {
    expect(cardActionsFor('pending_print')[0]?.label).toBe('Record print');
    expect(cardActionsFor('printed')[0]?.label).toBe('Record reprint');

    for (const status of ['printed', 'ready_for_release', 'released'] as const) {
      for (const action of cardActionsFor(status)) {
        if (action.kind === 'print') continue;
        expect(action.consequence.length).toBeGreaterThan(0);
      }
    }
    // A print reports a fact rather than making a decision, so it asks for no warning.
    expect(cardActionsFor('pending_print')[0]?.consequence).toBe('');
  });

  it('has no note to explain for a card that is still moving', () => {
    for (const status of ['pending_print', 'printed', 'ready_for_release', 'released'] as const) {
      expect(cardNoteFor(status)).toBeNull();
    }
  });
});

describe('the print form', () => {
  it('accepts a successful attempt with nothing written', () => {
    expect(validatePrint(EMPTY_PRINT_FORM)).toEqual({});
    expect(canSubmitPrint(EMPTY_PRINT_FORM)).toBe(true);
  });

  it('refuses a failed attempt that does not say what went wrong', () => {
    const silent = { result: 'printed_failed', note: '' } as const;
    expect(validatePrint(silent).note).toBeDefined();
    expect(canSubmitPrint(silent)).toBe(false);

    const whitespace = { result: 'printed_failed', note: '   ' } as const;
    expect(validatePrint(whitespace).note).toBeDefined();
    expect(canSubmitPrint(whitespace)).toBe(false);
  });

  it('accepts a failed attempt once the note says something', () => {
    const explained = { result: 'printed_failed', note: 'Paper jam in the feeder.' } as const;
    expect(validatePrint(explained)).toEqual({});
    expect(canSubmitPrint(explained)).toBe(true);
  });

  it('sends a trimmed note, or no note at all', () => {
    expect(printRequestBody(EMPTY_PRINT_FORM)).toEqual({ result: 'printed_ok' });
    expect(printRequestBody({ result: 'printed_ok', note: '  ' })).toEqual({
      result: 'printed_ok',
    });
    expect(
      printRequestBody({ result: 'printed_failed', note: '  Paper jam in the feeder.  ' }),
    ).toEqual({ result: 'printed_failed', note: 'Paper jam in the feeder.' });
  });
});
