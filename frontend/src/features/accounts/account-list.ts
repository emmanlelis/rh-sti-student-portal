import type { StudentAccountStatus } from '@rh-sti/shared';

import type { WireAccountItem, WireAccountPurgeResult } from './types';

/**
 * The account list, described as data rather than as markup.
 *
 * Three decisions live here instead of in the page: the query string the backend parses, the
 * name an administrator reads, and which decision a row offers. The last is a policy statement -
 * verification is what unlocks card issuance and disable is what locks the login, so a button
 * appears only where the click behind it changes something the backend will honour.
 */

export type AccountFilter = {
  readonly page: number;
  readonly search?: string;
  readonly accountStatus?: StudentAccountStatus | '';
  readonly card?: AccountCardFilter;
};

/**
 * The card question, which is a second axis beside the sections rather than a sixth section.
 *
 * `none` asks for the students holding no live credential; `''` asks nothing and sends no parameter.
 * The owner's ruling of 2026-11-28 is the *no live credential* rule, so a lost, replaced or retired
 * card brings the student back into the list - the plastic they hold no longer works, and the office
 * has to know that.
 */
export type AccountCardFilter = 'none' | '';

/** The word on the toggle, which is the office's own phrase for the list. */
export const CARDLESS_LABEL = 'No RFID assigned';

/**
 * The count the toggle reports with.
 *
 * It is the filtered `total` the same request already answered with, not a second query: the list
 * carries the number, so the screen has no reason to ask the server the same question twice and the
 * figure cannot disagree with the rows on the page.
 */
export function cardlessCount(total: number): string {
  return `${total} student${total === 1 ? '' : 's'} without a card`;
}

/**
 * What an empty list says with the toggle on.
 *
 * The section's own sentence would blame the account status for a list the card filter emptied, and
 * the search stays inside the copy because the three questions are ANDed rather than tried in turn.
 */
export function cardlessEmpty(search: string): string {
  return search
    ? `Nothing matching "${search}" is waiting for a card.`
    : 'Everyone in this list already holds one.';
}

/** One of the five lists an administrator can be looking at. `''` is the roster whole. */
export type AccountSection = StudentAccountStatus | '';

export type AccountSectionItem = {
  readonly value: AccountSection;
  readonly label: string;
  /** The line under the section bar: what this list holds, and what can be done in it. */
  readonly blurb: string;
};

/**
 * The sections the screen is split into, in the order the office works through them.
 *
 * They replaced a `Status` dropdown, and they are the same five values the API already filters on -
 * `''` sends no `accountStatus` at all. Nothing about the request changed, only how the choice is
 * offered: a click that says which list is on screen, instead of a control hidden behind the word
 * "Status" beside the search box.
 *
 * The order is the queue and then the escape hatch: the sign-ups waiting for a verdict come first,
 * because that is what the desk opens this screen to do, and the whole roster comes last, because it
 * is the one list that asks nothing of anyone. `Awaiting validation` is the office's word for
 * `pending`, and the section keeps it: the database column and the badge both still say what the
 * status is called, and a section name is a question asked of the list rather than an answer about
 * a row.
 *
 * The five are the whole bar. The card question is not a sixth: it crosses the sections rather than
 * standing beside them, since the office asks it inside a section it is already working through.
 */
export const ACCOUNT_SECTIONS: readonly AccountSectionItem[] = [
  {
    value: 'pending',
    label: 'Awaiting validation',
    blurb:
      'Sign-ups nobody has decided on. Until one is verified the student cannot submit an application.',
  },
  {
    value: 'verified',
    label: 'Verified',
    blurb:
      'Confirmed students. They sign in, they can ask for an ID card, and a forgotten password is reset from this list.',
  },
  {
    value: 'rejected',
    label: 'Rejected',
    blurb:
      'Sign-ups refused at the desk. A corrected record can be verified again from here, without a second registration.',
  },
  {
    value: 'disabled',
    label: 'Disabled',
    blurb:
      'Accounts an administrator switched off. Sign-in and any live session are refused until Restore access is clicked.',
  },
  {
    value: '',
    label: 'All accounts',
    blurb:
      'Every account on the roster, whichever decision it reached - including a name the registrar typed in that nobody has registered yet.',
  },
];

/** The section an administrator is looking at, for the copy that has to repeat it back. */
export function accountSection(value: AccountSection): AccountSectionItem {
  // The fallback is the roster whole rather than whichever item happens to stand first, so that
  // reordering the bar above cannot quietly change what an unknown value is called.
  return (
    ACCOUNT_SECTIONS.find((section) => section.value === value) ??
    ACCOUNT_SECTIONS.find((section) => section.value === '') ??
    ACCOUNT_SECTIONS[0]!
  );
}

/** The page size is fixed at the API's default; this screen paginates rather than scrolls. */
export function buildAccountQuery(filter: AccountFilter): string {
  const params = new URLSearchParams({ page: String(filter.page), perPage: '20' });

  const search = filter.search?.trim();
  if (search) params.set('search', search);
  if (filter.accountStatus) params.set('accountStatus', filter.accountStatus);
  if (filter.card) params.set('card', filter.card);

  return params.toString();
}

/**
 * The name as the office writes it. The middle name belongs to the record, not to a row.
 *
 * Typed against the two parts it reads, not the whole `WireAccountItem`: the print desk's selected
 * student is the narrower `DeskStudent` (a Waiting to Print row has no email or join date), and the
 * name rule has to hold for it exactly as it does for a roster row. Every caller passes a value that
 * already has these two fields, so widening the parameter asks nothing of them.
 */
export function displayName(item: {
  readonly firstName: string;
  readonly lastName: string;
}): string {
  return `${item.firstName} ${item.lastName}`;
}

/**
 * The letters an avatar shows when the student has not set a picture.
 *
 * Read from the two parts `displayName` prints, so the fallback cannot disagree with the name beside
 * it: a middle name is not on the row and does not sneak into the circle either. A part that is empty
 * or only spaces - a roster row typed in with one name - trims away to nothing rather than contributing
 * a stray space, and two of them give the empty string the component draws as a bare circle.
 */
export function avatarInitials(item: {
  readonly firstName: string;
  readonly lastName: string;
}): string {
  return [item.firstName, item.lastName]
    .map((part) => part.trim().charAt(0))
    .join('')
    .toUpperCase();
}

/**
 * The statuses this screen can write, which is the set the decision route accepts. `pending` is
 * absent because it is the state before a decision rather than one an administrator can make.
 */
export type AccountDecisionStatus = 'verified' | 'rejected' | 'disabled';

export type AccountAction = {
  readonly status: AccountDecisionStatus;
  readonly label: string;
  readonly tone: 'success' | 'danger' | 'warning';
  /** Read before the click that commits, because this decision is what lets a stranger request a card. */
  readonly consequence: string;
  /** The word the screen reports with once the decision is recorded. */
  readonly completion: string;
};

const VERIFY: AccountAction = {
  status: 'verified',
  label: 'Verify',
  tone: 'success',
  consequence: 'They will be able to request an ID card.',
  completion: 'Verified',
};

const REJECT: AccountAction = {
  status: 'rejected',
  label: 'Reject',
  tone: 'danger',
  consequence: 'They will not be able to request an ID card.',
  completion: 'Rejected',
};

/**
 * Disabling is the only decision that reaches past the account: `disabled` is what the backend
 * reads as "this login is switched off", so it ends the sign-ins and blocks card issuance too.
 */
const DISABLE: AccountAction = {
  status: 'disabled',
  label: 'Disable',
  tone: 'warning',
  consequence:
    'Their sign-in and any live session are switched off, and no card can be cut for them. A tab already open keeps working until its access token expires.',
  completion: 'Disabled',
};

/** The other way out of `disabled` is a verification, because the lock is derived from the status. */
const RESTORE: AccountAction = {
  ...VERIFY,
  label: 'Restore access',
  consequence: 'Their sign-in opens again and they will be able to request an ID card.',
  completion: 'Restored',
};

/**
 * Which rows offer a decision.
 *
 * Each status has exactly one path out of it, and the buttons are the ones that lead somewhere:
 * a disabled row is not offered a rejection, because rejecting it would open the sign-in the
 * disable just closed. A row with no login is not a decision either - there is no account to
 * confirm until the student registers one. Deletion is separate from all of these, because it is
 * not a status the route can be PATCHed into; see `deletableAccount`.
 */
export function actionsFor(item: WireAccountItem): readonly AccountAction[] {
  switch (item.accountStatus) {
    case 'pending':
      // A nameless sign-up is spam, and waiting for a rejection does not mean letting it log in.
      return [VERIFY, REJECT, DISABLE];
    case 'verified':
      return [DISABLE];
    case 'rejected':
      // The number can be corrected at the registrar's office, and the same student should then
      // be verifiable rather than pushed into a second account.
      return [VERIFY, DISABLE];
    case 'disabled':
      return [RESTORE];
    default:
      return [];
  }
}

/** Why a row has no buttons, or why the buttons it has are the ones it has. */
export function noteFor(item: WireAccountItem): string | null {
  switch (item.accountStatus) {
    case null:
      return 'Nothing to confirm until the student registers an account.';
    case 'disabled':
      return 'Access was disabled by an administrator. Their sign-in and any live session are refused until a decision here opens it again.';
    default:
      return null;
  }
}

/**
 * Which rows may be asked for outright.
 *
 * One rule, taken from what the route actually needs: `DELETE /students/:id` closes a login and withdraws
 * the roster row beside it, so a roster row nobody has registered has no account to delete and answers
 * 404 rather than hiding the name. Every account - pending, verified, rejected, disabled - may be asked,
 * because the status says nothing about whether the school has paperwork on file.
 *
 * What is deliberately *not* filtered here is the paperwork, and since 2026-11-30 that is a plainer
 * statement than it used to be: a delete no longer refuses an account for having an application, a card
 * or a tag behind it. The list carries no counts and the tables that hold them are five the screen has
 * no business knowing about, so the button is offered on every account and the server decides.
 *
 * "Delete forever" is not this screen's action at all any more - it lives on the Recently Deleted
 * Accounts shelf, on a row this list has already dropped - so nothing here has to reason about it.
 */
export function deletableAccount(item: WireAccountItem): boolean {
  return item.accountStatus !== null;
}

/**
 * The sentence the confirmation puts in front of the click.
 *
 * It was rewritten on 2026-11-30, when the office ruled that the button on this screen is a soft delete.
 * The earlier version promised destruction and no way back, which is what the route did then; saying that
 * now would frighten an operator away from an act they can undo, and hiding the undo would leave them
 * hunting this screen for a Restore button that is not here.
 */
export const DELETE_CONSEQUENCE =
  'The account leaves this roster and every sign-in it holds closes. Everything the student filed stays on file behind it, and the row appears under Recently Deleted, where it can be restored or erased for good.';

/**
 * The sentence the erasure confirmation puts up.
 *
 * It is longer than `DELETE_CONSEQUENCE` because it is a different claim. Since 2026-11-30 deletion
 * *hides* what the student is; erasure destroys what they *own* - requests, filings, cards, credentials,
 * passes and taps - and the office has to hear that before clicking, since the alternative reading ("the
 * account only") is the one a person would assume. The kept ledger row is named because the erasure
 * leaves one trace on purpose: a line in Recently Deleted Accounts saying who was erased and by whom.
 */
export const PURGE_CONSEQUENCE =
  'The account and every record it owns are destroyed: applications and their documents, ID cards and print events, RFID assignments, visitor passes and gate taps. Only the entry in Recently Deleted Accounts survives, and nothing here brings the rest back.';

/**
 * The receipt, in the office's words: what the erasure says it took.
 *
 * Every number comes from the transaction that did the erasing, so the sentence describes rows that are
 * already gone rather than what this screen guessed at, and a count of zero is a fact worth having - it
 * tells the office the student never got as far as a card. Only the non-zero categories are named, since
 * a list of nine zeros reads as nothing happening when something very large did.
 *
 * The order is the order the erasure walks the dependencies: what the student filed, then what was cut
 * for them, then what the gate recorded. It is not alphabetical and not by size, because the office
 * checks the sentence against what they know of the student in that same direction.
 */
export function purgeNotice(
  name: string,
  studentNumber: string,
  result: WireAccountPurgeResult,
): string {
  // Both forms of each noun, because adding an "s" is not pluralising: "visitor pass" would come out
  // of the naive rule as "visitor passs", which is the sentence the office actually reads.
  const named: readonly (readonly [number, string, string])[] = [
    [result.applications, 'application', 'applications'],
    [result.documents, 'supporting document', 'supporting documents'],
    [result.statusHistory, 'status entry', 'status entries'],
    [result.cards, 'ID card', 'ID cards'],
    [result.printEvents, 'print event', 'print events'],
    [result.replacementRequests, 'replacement request', 'replacement requests'],
    [result.rfidCards, 'RFID tag', 'RFID tags'],
    [result.rfidAssignments, 'card holder record', 'card holder records'],
    [result.visits, 'visitor pass', 'visitor passes'],
    [result.gateEvents, 'gate tap', 'gate taps'],
  ];

  const parts: string[] = [];
  for (const [count, one, many] of named) {
    if (count > 0) parts.push(`${count} ${count === 1 ? one : many}`);
  }

  const sessions =
    result.sessionsEnded === 0
      ? 'No session was open.'
      : `${result.sessionsEnded} ${result.sessionsEnded === 1 ? 'session was' : 'sessions were'} signed out.`;

  const taken =
    parts.length === 0
      ? 'The account owned no other record, so the login and the roster row were all there was.'
      : `${parts.join(', ')} went with the account.`;

  return `${name} (${studentNumber}) is erased for good. ${taken} ${sessions}`;
}
