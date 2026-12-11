import type { ReplacementReason } from '@rh-sti/shared';

import { formatStatusLabel } from '../../lib/status-presentation';
import type { WireIdRecord } from '../id-records/types';
import type { WireOpenReplacementRequest } from './types';

/**
 * The two forms the "ID Application" section houses, and the rules of the replacement one.
 *
 * A student asks for two different things with two different pieces of evidence, and until now the
 * menu only offered the first. Choosing between them is the student's job; deciding whether the
 * choice is possible is not - the application form is always there, while a replacement is filed
 * against a card the office has already put in the student's hands. So the switcher never disables
 * or hides an option: the form says what it needs, and the server's refusal arrives in its own words
 * if the student's copy of the facts is stale.
 */

export type ApplicationFormKind = 'new' | 'replacement';

/** The query parameter that keeps the chosen form in the URL, so reload and Back both work. */
export const FORM_QUERY_PARAM = 'form';

/** What `/id-application` shows when nothing has been chosen yet. */
export const DEFAULT_FORM_KIND: ApplicationFormKind = 'new';

export type FormChoice = {
  readonly kind: ApplicationFormKind;
  readonly label: string;
  readonly blurb: string;
};

export const FORM_CHOICES: readonly FormChoice[] = [
  {
    kind: 'new',
    label: 'Student ID application',
    blurb: 'Ask the school for an ID: your details, a photograph and a signature.',
  },
  {
    kind: 'replacement',
    label: 'Replacement of ID',
    blurb: 'Ask for another card when the one you hold is lost, and attach an affidavit of loss.',
  },
];

/**
 * A form name arrives from the address bar, which is user input.
 *
 * Anything else - a typo, a hand-typed path, an old link - answers `null`, and the page reads that
 * as "fall back to the default" rather than rendering a form nobody asked for.
 */
export function parseFormKind(raw: string | null): ApplicationFormKind | null {
  return FORM_CHOICES.some((choice) => choice.kind === raw) ? (raw as ApplicationFormKind) : null;
}

export function formChoiceFor(kind: ApplicationFormKind): FormChoice {
  const choice = FORM_CHOICES.find((item) => item.kind === kind);
  if (!choice) throw new Error(`Unknown application form: ${kind}`);
  return choice;
}

/**
 * The card a replacement is filed against, or `null` when the student holds none.
 *
 * `released` and nothing else, because that is the office's rule and this front end repeats it only
 * to choose which sentence to show - a request naming any other card is refused by the API, with the
 * same reason in its own words.
 */
export function replacementTargetCard(idRecords: readonly WireIdRecord[]): WireIdRecord | null {
  return idRecords.find((record) => record.status === 'released') ?? null;
}

/** Why the replacement form has nothing to file against, for a student who has cards or has none. */
export function replacementBlocker(idRecords: readonly WireIdRecord[]): string {
  const first = idRecords[0];

  if (!first) {
    return 'No card has been issued on this account yet, so there is nothing to replace. Apply for a student ID first.';
  }

  return `Your card is "${formatStatusLabel(first.status)}", which is not a card the office has handed to you, so there is nothing to replace.`;
}

/** The ceiling the request shape puts on the free-text explanation. */
export const REASON_DETAIL_LIMIT_CHARACTERS = 500;

export type ReasonOption = {
  readonly value: ReplacementReason;
  readonly label: string;
  readonly hint: string;
  /** Whether this answer is unintelligible without the explanation box. */
  readonly needsDetail: boolean;
};

const REASON_LABELS: Record<ReplacementReason, { label: string; hint: string }> = {
  lost: {
    label: 'Lost ID',
    hint: 'The card cannot be found, so an affidavit of loss is attached.',
  },
  damaged: { label: 'Damaged', hint: 'It is cracked, faded or no longer readable.' },
  incorrect_info: {
    label: 'Incorrect information on the card',
    hint: 'The name, grade, section, tracks, cluster or photograph printed on it is wrong.',
  },
  other: { label: 'Some other reason', hint: 'Say what happened, in your own words.' },
};

/**
 * The one answer this form offers.
 *
 * The ledger accepts four (`REPLACEMENT_REASONS`, and the database CHECK still names all of them),
 * but the school asks a student for a written statement only when the card is gone, so a damaged or
 * misprinted card is brought to the office instead of filed here. Narrowing the list rather than the
 * vocabulary keeps that decision reversible in one line.
 */
const OFFERED_REASONS: readonly ReplacementReason[] = ['lost'];

/** The offered answers, in the order the shared vocabulary lists them. */
export const REASON_OPTIONS: readonly ReasonOption[] = OFFERED_REASONS.map((value) => ({
  value,
  label: REASON_LABELS[value].label,
  hint: REASON_LABELS[value].hint,
  needsDetail: value === 'other',
}));

export type ReplacementForm = {
  readonly reasonType: ReplacementReason | '';
  readonly detail: string;
};

export const EMPTY_REPLACEMENT_FORM: ReplacementForm = { reasonType: '', detail: '' };

/** What is wrong with the form, keyed by box; empty means the request is worth sending. */
export function replacementIssues(form: ReplacementForm): {
  readonly reasonType?: string;
  readonly detail?: string;
} {
  const detail = form.detail.trim();

  if (form.reasonType === '') return { reasonType: 'Choose what happened to the card.' };
  if (form.reasonType === 'other' && detail.length === 0) {
    return { detail: 'Describe the reason so the office can act on it.' };
  }
  if (detail.length > REASON_DETAIL_LIMIT_CHARACTERS) {
    return {
      detail: `Keep the explanation to ${REASON_DETAIL_LIMIT_CHARACTERS} characters or fewer.`,
    };
  }

  return {};
}

export function canFileReplacement(form: ReplacementForm): boolean {
  return Object.keys(replacementIssues(form)).length === 0;
}

/**
 * The body the route accepts.
 *
 * An explanation that was typed into the box but left blank is dropped rather than sent as an empty
 * string, because the request shape trims it and then refuses a value of no length. Which card is
 * named is the only fact the student cannot be asked to restate: `GET /me` already said it.
 */
export function replacementRequestBody(
  form: ReplacementForm,
  idRecordId: string,
): WireOpenReplacementRequest {
  const detail = form.detail.trim();
  if (form.reasonType === '') throw new Error('A replacement request needs a reason type.');

  return {
    idRecordId,
    reasonType: form.reasonType,
    ...(detail.length > 0 ? { reasonDetail: detail } : {}),
  };
}
