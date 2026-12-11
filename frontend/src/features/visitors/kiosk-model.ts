import { DEFAULT_VISITOR_PASS_HOURS } from '@rh-sti/shared';

import { infoRow, type InfoRow } from '../student-account/profile-view';
import { formatDateTime } from '../../lib/status-presentation';
import {
  staffStepErrors,
  visitorRowId,
  visitorStepErrors,
  type VisitorForm,
  type VisitorFormField,
  type VisitorFormErrors,
} from './book-model';
import type { WireVisitorPass } from './types';

/**
 * The visitor kiosk, as data rather than as markup.
 *
 * The desk and the kiosk fill the same eight boxes and send the same request, so this file owns no
 * vocabulary of its own: the refusals come from the two halves of `validateVisitorForm`, the document
 * word and the mask come from the row the server sent, and the hours are the shared default. What a
 * kiosk needs that a book does not is a *step*, which is what the rest of this file decides.
 *
 * The split is not cosmetic. Everything on the first screen is answered by the person standing at the
 * counter; everything on the second is answered by the officer holding the plastic. Putting the card UID
 * on the first screen would hand a visitor a box they cannot fill, and putting a visitor's answers on the
 * second would mean the officer re-keys what was just typed.
 */

/** The kiosk's address, spelled once so the router and a test cannot disagree about it. */
export const VISITOR_KIOSK_PATH = '/gate-display/visitor';

/**
 * Whether a pathname is the kiosk's.
 *
 * The trailing slash is tolerated for the same reason the two gate addresses tolerate it: a wall
 * display is driven by a typed-in URL somebody ends with a slash, and an address that almost matches
 * lands on the not-found page in front of a queue.
 */
export function isVisitorKioskPath(pathname: string): boolean {
  const trimmed = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;

  return trimmed === VISITOR_KIOSK_PATH;
}

/** The three screens, and the one the desk never returns to once the pass is booked. */
export type KioskStep = 'visitor' | 'staff' | 'confirmed';

/** The two boxes the officer still has to touch, as the shared default reads them. */
export const KIOSK_WINDOW_HOURS = DEFAULT_VISITOR_PASS_HOURS;

/**
 * What the step being left refuses to hand over.
 *
 * The confirmation is not a step anything advances from - the write already happened - so it answers
 * with nothing. A panel of its own for that state would be a second way to be ready and one way to
 * disagree about it.
 */
export function kioskStepErrors(
  step: KioskStep,
  form: VisitorForm,
  nowMs: number,
): VisitorFormErrors {
  if (step === 'visitor') return visitorStepErrors(form);
  if (step === 'staff') return staffStepErrors(form, nowMs);

  return {};
}

/** The boxes the kiosk itself drew, in the order it draws them. */
const KIOSK_FIELDS: readonly VisitorFormField[] = [
  'fullName',
  'host',
  'purpose',
  'presentedIdType',
  'presentedIdNumber',
  'uid',
  'validFrom',
  'validUntil',
];

function stepForField(field: VisitorFormField): Exclude<KioskStep, 'confirmed'> {
  return field === 'uid' || field === 'validFrom' || field === 'validUntil' ? 'staff' : 'visitor';
}

/**
 * Which screen carries the box a refusal is about.
 *
 * The API answers a bad booking with the path of the field at fault, and on a kiosk that box is not
 * necessarily on the screen the desk is looking at: a visitor who left the passport number blank is
 * sent back to the visitor step to type it, and a card already on another visit stays on the staff
 * step, where the officer can put it back on the shelf. Sent to the wrong one, the desk is handed a
 * sentence it cannot act on.
 *
 * `null` is the answer for a refusal about the visit rather than a box - a card that is not pass stock,
 * a card the register has marked lost - because there is no box to blame and the officer is already
 * standing where the next card can be scanned.
 */
export function stepForIssue(path: string): Exclude<KioskStep, 'confirmed'> | null {
  const known = KIOSK_FIELDS.find((field) => field === path);

  return known === undefined ? null : stepForField(known);
}

/**
 * The whole point of the confirmation: what the school is holding, in the words and the mask the row
 * carries.
 *
 * A visitor is being asked to hand over a live credential, so the screen repeats the desk's own record
 * back to them - and repeats it masked, because the kiosk faces the person in front of the counter and
 * the number on the other side of the glass is not theirs to read off a wall. `null` is a visit with no
 * document at all, which is the legacy row and never a kiosk booking.
 */
export function heldIdLine(pass: WireVisitorPass): string | null {
  return visitorRowId(pass);
}

/** The sentence under it, which the kiosk owns because it is the kiosk's promise. */
export const KIOSK_HOLDING_NOTE = 'The desk is holding your ID until you leave the building.';

/**
 * What the visitor is shown once the pass is booked.
 *
 * Four lines, every one of them about the visit being stood in: who they are seeing, the plastic in
 * their hand, the instant it stops opening the gate, and who booked it. Nothing about anybody else -
 * the kiosk never reads the book, so it has no other visitor's name to put on a screen even if it
 * wanted to.
 */
export function kioskConfirmationRows(pass: WireVisitorPass): readonly InfoRow[] {
  return [
    infoRow('Seeing', pass.host),
    infoRow('Purpose', pass.purpose),
    infoRow('Card', `UID ${pass.uidDisplay}`),
    infoRow('Valid until', formatDateTime(pass.validUntil)),
    infoRow('Booked by', pass.issuedByName),
  ];
}
