import {
  defaultVisitorPassWindow,
  normalizeVisitorIdNumber,
  VISITOR_ID_TYPES,
  visitorIdTypeLabel,
  visitorLimitMessage,
  visitorPassStatusLabel,
  visitorPassWindowProblem,
  visitorWindowStateLabel,
  VISITOR_PASS_STATUSES,
  VISITOR_TEXT_LIMITS,
  VISITOR_WINDOW_MESSAGES,
  type VisitorIdType,
  type VisitorPassStatus,
  type VisitorTextField,
  type VisitorWindowState,
} from '@rh-sti/shared';

import type { StatusTone } from '../../components/ui/StatusBadge';
import { formatDateTime } from '../../lib/status-presentation';
import { infoRow, type InfoRow } from '../student-account/profile-view';
import type { WireVisitorPass } from './types';

/**
 * The visitor book, as data rather than as markup.
 *
 * Three rules live in `@rh-sti/shared` and are imported here rather than restated: the three character
 * ceilings, the window the school will honour, and the words a status reads as. The form and the API are
 * two different clocks asking the same question - one while the desk types, one inside the transaction
 * that writes - so a fourth sentence on this side would be a second answer nobody asked for.
 *
 * What this file decides on its own is only what the browser has to decide: that a box was filled, that
 * a date typed into a `datetime-local` control is one instant rather than two readings of it, and that
 * the number the desk sends is the UTC instant the desk meant.
 */

export type VisitorFilter = {
  readonly page: number;
  readonly status?: VisitorPassStatus | '';
  /** Which side of the booked window the server's moment falls on; `''` and absent both ask for any. */
  readonly window?: VisitorWindowState | '';
  readonly search?: string;
  /**
   * A document number, asked for whole.
   *
   * The row shows `••••••••567A`, so the box cannot be filled off the screen: it is for the person
   * standing at the drawer with the document in hand. A fragment is refused by the same rule that
   * masks the row - a search that matched the first four characters of a live credential would let
   * somebody walk the custody drawer a character at a time.
   */
  readonly idNumber?: string;
};

/** The book's three states, in the shared words, plus the read that asks for all of them. */
export const VISITOR_STATUS_FILTERS: readonly {
  readonly value: VisitorPassStatus | '';
  readonly label: string;
}[] = [
  { value: '', label: 'Any visit' },
  ...VISITOR_PASS_STATUSES.map((value) => ({ value, label: visitorPassStatusLabel(value) })),
];

/**
 * The three windows, in the shared words, plus the read that asks for all of them.
 *
 * A second box beside the first, never a fourth option inside it: `On site` and `Current` are answers to
 * different questions - what the desk did to the visit and what the clock did to it - and a visit can be
 * `Returned` and `Current` at once. "Any window" is the empty value rather than a word the API is told,
 * so a book that filters by nothing reads the same page it always did.
 *
 * The box runs now, then not yet, then over - the order a desk reads a lobby in, which is not the order
 * the gate reaches for the three words. A fourth value here would be a window the read cannot answer.
 */
export const VISITOR_WINDOW_FILTERS: readonly {
  readonly value: VisitorWindowState | '';
  readonly label: string;
}[] = [
  { value: '', label: 'Any window' },
  ...(['current', 'future', 'lapsed'] as const).map((value) => ({
    value,
    label: visitorWindowStateLabel(value),
  })),
];

/** The page size is the API's own default; the book paginates rather than scrolls. */
export function buildVisitorQuery(filter: VisitorFilter): string {
  const params = new URLSearchParams({ page: String(filter.page), perPage: '20' });

  if (filter.status) params.set('status', filter.status);
  if (filter.window) params.set('window', filter.window);

  const search = filter.search?.trim();
  if (search) params.set('search', search);

  // Sent as typed, spaces and dashes included: the read folds it, so the same passport in three
  // spellings answers to one query.
  const idNumber = filter.idNumber?.trim();
  if (idNumber) params.set('idNumber', idNumber);

  return params.toString();
}

/** The seven documents plus the escape hatch, in the shared words, as the desk chooses from a box. */
export const VISITOR_ID_TYPE_OPTIONS: readonly {
  readonly value: VisitorIdType;
  readonly label: string;
}[] = VISITOR_ID_TYPES.map((value) => ({ value, label: visitorIdTypeLabel(value) }));

/**
 * The boxes the desk fills: three names, the document in the drawer, the plastic, and the two ends of
 * the window.
 */
export type VisitorForm = {
  readonly fullName: string;
  readonly host: string;
  readonly purpose: string;
  readonly presentedIdType: VisitorIdType | '';
  readonly presentedIdNumber: string;
  readonly uid: string;
  readonly validFrom: string;
  readonly validUntil: string;
};

export type VisitorFormField = keyof VisitorForm;
export type VisitorFormErrors = Partial<Record<VisitorFormField, string>>;

/**
 * The form as it opens: an empty desk and a window for the working day.
 *
 * `defaultVisitorPassWindow` is the shared rule the API also uses, so the two hours the desk sees
 * pre-filled are the eight hours the gate would have honoured, and the common case is a name typed and
 * a card scanned rather than four boxes filled. The document type is *not* pre-filled: the eight are
 * eight different pieces of plastic, and a default would put a passport in the drawer's record for a
 * visitor who showed a driver's licence.
 */
export function newVisitorForm(nowMs: number): VisitorForm {
  const window = defaultVisitorPassWindow(nowMs);

  return {
    fullName: '',
    host: '',
    purpose: '',
    presentedIdType: '',
    presentedIdNumber: '',
    uid: '',
    validFrom: localInputValue(window.fromMs),
    validUntil: localInputValue(window.untilMs),
  };
}

/**
 * An instant as the wall clock of this browser writes it, down to the minute the control offers.
 *
 * Deliberately *local*: the input is read back with `Date.parse`, which treats a value with no offset as
 * the machine's own zone, so printing a UTC string here would book every visitor eight hours out from the
 * hour the desk typed.
 */
export function localInputValue(ms: number): string {
  const at = new Date(ms);
  const pair = (value: number) => String(value).padStart(2, '0');

  return `${at.getFullYear()}-${pair(at.getMonth() + 1)}-${pair(at.getDate())}T${pair(
    at.getHours(),
  )}:${pair(at.getMinutes())}`;
}

/** The instant the desk meant, or `NaN` for a box left empty or half typed. */
export function instantFromLocalInput(value: string): number {
  const trimmed = value.trim();
  return trimmed.length === 0 ? Number.NaN : Date.parse(trimmed);
}

function textField(field: VisitorTextField, value: string): string | null {
  const typed = value.trim();
  if (typed.length === 0) return 'This box is required.';
  if (typed.length > VISITOR_TEXT_LIMITS[field]) return visitorLimitMessage(field);

  return null;
}

/**
 * The document number, checked with the same fold the drawer is searched with.
 *
 * A box of dashes holds no number, so it answers with the sentence every empty box gets rather than a
 * fourth one: the desk is pointed at the right box either way. The API's sharper copy - "not its
 * punctuation" - still reaches the screen through the panel for anything the fold lets through, and the
 * length ceiling is the shared one, because the same 40 characters have to fit the column and the box.
 */
function idNumberProblem(value: string): string | null {
  const typed = value.trim();
  if (typed.length > VISITOR_TEXT_LIMITS.presentedIdNumber) {
    return visitorLimitMessage('presentedIdNumber');
  }
  if (normalizeVisitorIdNumber(typed).length === 0) return 'This box is required.';

  return null;
}

/**
 * What the visitor step refuses to hand over: the three names and the document in the drawer.
 *
 * The kiosk asks these first because they are what the person in front of the desk answers, and the book
 * asks them in the same order. Nothing here predicts what the API will say about the plastic or the
 * window - that is the staff step's question.
 */
export function visitorStepErrors(form: VisitorForm): VisitorFormErrors {
  const errors: VisitorFormErrors = {};

  for (const field of ['fullName', 'host', 'purpose'] as const) {
    const problem = textField(field, form[field]);
    if (problem) errors[field] = problem;
  }

  if (!form.presentedIdType) errors.presentedIdType = 'Choose the document they showed.';

  const number = idNumberProblem(form.presentedIdNumber);
  if (number) errors.presentedIdNumber = number;

  return errors;
}

/**
 * What the staff step refuses: the plastic being lent and the hours it is lent for.
 *
 * The window question is handed to the shared rule with the browser's clock, exactly as the service hands
 * it its transaction's; which box is blamed follows the service's own split, so a form that refuses a
 * booking for starting too far back marks the start, not the end. Nothing here decides whether the card
 * is pass stock or already booked - the book answers those under a lock, in its own words.
 */
export function staffStepErrors(form: VisitorForm, nowMs: number): VisitorFormErrors {
  const errors: VisitorFormErrors = {};

  if (form.uid.trim().length === 0) errors.uid = 'Scan or type the UID of the card.';

  const fromMs = instantFromLocalInput(form.validFrom);
  const untilMs = instantFromLocalInput(form.validUntil);

  if (Number.isNaN(fromMs)) errors.validFrom = 'Give a date and a time.';
  if (Number.isNaN(untilMs)) errors.validUntil = 'Give a date and a time.';
  if (Number.isNaN(fromMs) || Number.isNaN(untilMs)) return errors;

  const problem = visitorPassWindowProblem({ fromMs, untilMs, nowMs });
  if (problem) {
    errors[problem === VISITOR_WINDOW_MESSAGES.tooOld ? 'validFrom' : 'validUntil'] = problem;
  }

  return errors;
}

/**
 * What the desk typed, checked before it travels.
 *
 * The book's one form is the kiosk's two steps asked together, so both screens refuse the same eight
 * mistakes with the same eight sentences and neither owns a vocabulary of its own.
 */
export function validateVisitorForm(form: VisitorForm, nowMs: number): VisitorFormErrors {
  return { ...visitorStepErrors(form), ...staffStepErrors(form, nowMs) };
}

export function hasErrors(errors: VisitorFormErrors): boolean {
  return Object.keys(errors).length > 0;
}

/** The request that goes out. */
export type VisitorPassBody = {
  fullName: string;
  host: string;
  purpose: string;
  presentedIdType: VisitorIdType;
  presentedIdNumber: string;
  uid: string;
  validFrom: string;
  validUntil: string;
};

/**
 * The request body: the three names as typed, the document as chosen and copied, the UID as scanned, the
 * window as one unambiguous instant.
 *
 * The cast on the document type is the same standing assumption the two window boxes make about a date
 * the control cannot read: this builder runs on a form `validateVisitorForm` already accepted, and an
 * unchosen box is one of the eight mistakes that check refuses.
 */
export function visitorRequestBody(form: VisitorForm): VisitorPassBody {
  return {
    fullName: form.fullName.trim(),
    host: form.host.trim(),
    purpose: form.purpose.trim(),
    presentedIdType: form.presentedIdType as VisitorIdType,
    presentedIdNumber: form.presentedIdNumber.trim(),
    uid: form.uid.trim(),
    validFrom: new Date(instantFromLocalInput(form.validFrom)).toISOString(),
    validUntil: new Date(instantFromLocalInput(form.validUntil)).toISOString(),
  };
}

/**
 * The colour of a visit.
 *
 * An open pass is coloured by its window, because that is the fact the office acts on: green while it
 * runs, blue before it starts, amber once it has run out. A closed one is coloured by how it closed -
 * a returned pass is an ordinary finished visit and a revoked one is the row that gets followed up.
 */
export function visitorTone(pass: WireVisitorPass): StatusTone {
  if (pass.status === 'revoked') return 'danger';
  if (pass.status === 'returned') return 'neutral';

  return pass.windowState === 'current'
    ? 'success'
    : pass.windowState === 'future'
      ? 'info'
      : 'warning';
}

/**
 * What the `Ended` row says about a pass nobody has closed, or one whose ending the row has no stamp for.
 *
 * The word it wears is the word the badge above it wears - `displayLabel`, composed on the server from
 * `status` and the window as the server's own instant read it - and the clause around it is chosen from
 * that same pair. So the two cannot disagree: a pass that overran its booking reads `Expired` on the
 * badge and cannot then be told the gate still opens for it, which is what a sentence keyed on `status`
 * alone promised. `windowState` is the gate's answer, not a description of the plastic.
 */
function openPassExplanation(pass: WireVisitorPass): string {
  if (pass.status !== 'active')
    return `${pass.displayLabel} - the gate no longer opens for this card`;

  if (pass.windowState === 'future') {
    return `Not ended - ${pass.displayLabel}, and the gate starts opening when the window does`;
  }

  if (pass.windowState === 'lapsed') {
    return `Not ended - ${pass.displayLabel}, so the gate no longer opens for this card`;
  }

  return `Not ended - ${pass.displayLabel}, and the gate opens while the window runs`;
}

/**
 * The document as every surface but one shows it: the word for it, the mask, and no number to read off
 * a screen a queue forms in front of.
 *
 * An empty string means the visit predates the custody rule, which the callers render as nothing rather
 * than as a placeholder that claims a document was taken.
 */
function custodyText(pass: WireVisitorPass): string {
  const type = pass.presentedIdType === null ? null : visitorIdTypeLabel(pass.presentedIdType);

  return [type, pass.presentedIdNumberMasked].filter((part) => part !== null).join(' ');
}

/** The custody line a row wears, or `null` for a visit that recorded no document. */
export function visitorRowId(pass: WireVisitorPass): string | null {
  const shown = custodyText(pass);
  return shown.length === 0 ? null : shown;
}

/**
 * The facts behind one row, in the order a desk reads them when it has to justify a pass.
 *
 * `fullNumber` is only ever passed by the details panel once `GET /visitors/:id` has answered, and it is
 * the only route through which a whole document number reaches this file. A panel built from the list row
 * - which is every panel that has not made that read - shows the mask the server sent and no row that
 * could be mistaken for the number itself.
 */
export function visitorDetailRows(
  pass: WireVisitorPass,
  fullNumber?: string | null,
): readonly InfoRow[] {
  const closed =
    pass.closedAt === null
      ? null
      : `${formatDateTime(pass.closedAt)}${pass.closedByName ? ` by ${pass.closedByName}` : ''}`;

  // Whose hand the document is in, said as the server's two flags have it and not as a guess from the
  // visit's status: `canRecordIdReturn` is the write's own precondition, and `idHeld` is the drawer.
  const held =
    pass.idReturnedAt !== null
      ? `${formatDateTime(pass.idReturnedAt)}${
          pass.idReturnedByName ? ` by ${pass.idReturnedByName}` : ''
        }`
      : pass.canRecordIdReturn
        ? 'Still in the drawer - the visit was revoked and nobody has recorded the hand-back'
        : pass.idHeld
          ? 'In the drawer - given back with the card'
          : null;

  const rows: InfoRow[] = [
    infoRow('Host', pass.host),
    infoRow('Purpose', pass.purpose),
    infoRow('Card', `UID ${pass.uidDisplay}`),
    infoRow('Presented ID', custodyText(pass)),
  ];

  if (fullNumber !== undefined) rows.push(infoRow('ID number', fullNumber));

  rows.push(
    infoRow('Valid from', formatDateTime(pass.validFrom)),
    infoRow('Valid until', formatDateTime(pass.validUntil)),
    infoRow('Booked by', pass.issuedByName),
    infoRow('Ended', closed ?? openPassExplanation(pass)),
    infoRow('ID returned', held),
    infoRow('Read at', formatDateTime(pass.readAt)),
  );

  return rows;
}

/** What the office is told after a write, in the words the returned row carries. */
export function passNotice(pass: WireVisitorPass): string {
  return `${pass.fullName} - ${pass.displayLabel.toLowerCase()}, card ${pass.uidDisplay}.`;
}

/**
 * The word for the document a visit recorded.
 *
 * `Document` stands in for a legacy row that carries a number under no type: the drawer holds
 * something, and the sentence the office reads should not go by without a subject.
 */
export function visitorIdTypeName(pass: WireVisitorPass): string {
  return pass.presentedIdType === null ? 'Document' : visitorIdTypeLabel(pass.presentedIdType);
}

/**
 * What the office is told after the recovery, and why it is not `passNotice`.
 *
 * A hand-back changes no state and closes no visit: the row's `displayLabel` still reads `Revoked`, so a
 * notice built from it would say the visit just changed when what changed is which drawer the document
 * sits in. The name of the document comes from the server's own vocabulary, and the number stays masked
 * for the same reason the row keeps it masked - a confirmation is read aloud in a lobby.
 */
export function idReturnNotice(pass: WireVisitorPass): string {
  const document = visitorIdTypeName(pass).toLowerCase();

  return `${pass.fullName} - ${document} given back, card ${pass.uidDisplay}.`;
}
