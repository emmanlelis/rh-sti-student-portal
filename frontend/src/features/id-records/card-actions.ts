import type { IdRecordStatus, PrintEventResult } from '@rh-sti/shared';

/**
 * The card queue, described as data rather than as markup.
 *
 * Which actions a card offers is a policy statement, and it mirrors the backend's preconditions
 * exactly: a print is offered only while the card is still the office's, readiness only once a
 * print has succeeded, release only once the office has said ready, and deactivation only for a
 * card the student is holding. A button appears only where the click behind it changes something
 * the backend will honour - the server still re-reads the locked rows and refuses a stale copy,
 * so this list is a courtesy, not a gate.
 */

export type CardActionKind = 'print' | 'ready' | 'release' | 'deactivate';

export type CardAction = {
  readonly kind: CardActionKind;
  readonly label: string;
  readonly tone: 'success' | 'warning' | 'danger' | 'neutral';
  /** Read before the click that commits. Empty for a print, which reports a fact rather than making a decision. */
  readonly consequence: string;
  /** The word the screen reports with once the write is recorded. */
  readonly completion: string;
};

const PRINT: CardAction = {
  kind: 'print',
  label: 'Record print',
  tone: 'neutral',
  consequence: '',
  completion: 'Print recorded',
};

const REPRINT: CardAction = {
  ...PRINT,
  label: 'Record reprint',
};

const READY: CardAction = {
  kind: 'ready',
  label: 'Mark ready',
  tone: 'success',
  consequence:
    'The card and its application move to ready for release together. The print log must already show a successful attempt.',
  completion: 'Marked ready for release',
};

const RELEASE: CardAction = {
  kind: 'release',
  label: 'Release card',
  tone: 'success',
  consequence:
    'The card is handed to the student, and both halves record who handed it over and when. This cannot be undone from here.',
  completion: 'Released',
};

/**
 * What the register calls the withdrawal, ruled on 2026-11-24: the office reports a card lost rather
 * than deactivating it, and the screen pairs the card's own write with the credential's lost write.
 * `kind` stays `deactivate` because that is the route the click commits - there is no `lost` card
 * status, and the owner ruled against adding one for this.
 */
const MARK_LOST: CardAction = {
  kind: 'deactivate',
  label: 'Mark as lost',
  tone: 'danger',
  consequence:
    'The card stops working while the student holds it, and the hand-over record stays as it is. A live RFID credential on the same row is reported lost with it. An open replacement request refuses this, and it cannot be taken back from here.',
  completion: 'Reported lost',
};

/**
 * The lifecycle as the desk works it. `replaced` and `deactivated` are closed: one was superseded
 * by issuance and the other was stopped on purpose, and neither is reopened from this screen.
 */
export function cardActionsFor(status: IdRecordStatus): readonly CardAction[] {
  switch (status) {
    case 'pending_print':
      return [PRINT];
    case 'printed':
      return [REPRINT, READY];
    case 'ready_for_release':
      return [REPRINT, RELEASE];
    case 'released':
      return [MARK_LOST];
    case 'replaced':
    case 'deactivated':
      return [];
  }
}

/** Why a closed row has no buttons. */
export function cardNoteFor(status: IdRecordStatus): string | null {
  switch (status) {
    case 'replaced':
      return 'A replacement superseded this card. Its history stays on the queue; nothing further is done to it here.';
    case 'deactivated':
      return 'This card was withdrawn from circulation. The hand-over it records is kept.';
    default:
      return null;
  }
}

/**
 * The print panel's form, validated the way the route validates it: a failed attempt must say
 * what went wrong. The check lives here so the screen can flag the box before the request, and
 * the server remains the one that refuses - the two rules are the same sentence.
 */
export type PrintForm = {
  readonly result: PrintEventResult;
  readonly note: string;
};

export const EMPTY_PRINT_FORM: PrintForm = { result: 'printed_ok', note: '' };

export function validatePrint(form: PrintForm): { note?: string } {
  if (form.result === 'printed_failed' && form.note.trim().length === 0) {
    return { note: 'Say what went wrong, so the next attempt knows what to fix.' };
  }
  return {};
}

export function canSubmitPrint(form: PrintForm): boolean {
  return Object.keys(validatePrint(form)).length === 0;
}

/** A trimmed note, or no note at all - an empty string is not a description of a jam. */
export function printRequestBody(form: PrintForm): { result: PrintEventResult; note?: string } {
  const note = form.note.trim();
  return note.length > 0 ? { result: form.result, note } : { result: form.result };
}
