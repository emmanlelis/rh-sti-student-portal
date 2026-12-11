import { describe, expect, it } from 'vitest';

import { REPLACEMENT_REASONS } from '@rh-sti/shared';

import type { WireIdRecord } from '../id-records/types';
import {
  DEFAULT_FORM_KIND,
  FORM_CHOICES,
  REASON_DETAIL_LIMIT_CHARACTERS,
  REASON_OPTIONS,
  EMPTY_REPLACEMENT_FORM,
  canFileReplacement,
  formChoiceFor,
  parseFormKind,
  replacementBlocker,
  replacementIssues,
  replacementRequestBody,
  replacementTargetCard,
} from './id-application-forms';

/**
 * Which form the section shows, and what a replacement request may carry.
 *
 * The card's own eligibility is the API's decision and this module only repeats it to pick a
 * sentence; these tests are about the sentence and the body, because those are the two things the
 * browser gets to choose.
 */

function card(overrides: Partial<WireIdRecord> = {}): WireIdRecord {
  return {
    id: 'aaaaaaaa-0000-4000-8000-000000000001',
    idNumber: 'ID-2026-00007',
    studentId: 'bbbbbbbb-0000-4000-8000-000000000002',
    applicationId: 'cccccccc-0000-4000-8000-000000000003',
    issueType: 'new',
    replacedFromRecordId: null,
    status: 'released',
    framing: { photo: null, signature: null },
    cardBack: { principalName: null, principalSignature: null, stampRows: null },
    lrn: null,
    createdAt: '2026-06-15T12:00:00',
    updatedAt: '2026-07-01T09:30:00',
    ...overrides,
  };
}

describe('the choice between the two forms', () => {
  it('offers the student ID application and the replacement, in that order', () => {
    expect(FORM_CHOICES.map((choice) => choice.kind)).toEqual(['new', 'replacement']);
    expect(FORM_CHOICES.map((choice) => choice.label)).toEqual([
      'Student ID application',
      'Replacement of ID',
    ]);
  });

  it('reads the form name from the address bar, and falls back when it is not a form', () => {
    expect(parseFormKind('new')).toBe('new');
    expect(parseFormKind('replacement')).toBe('replacement');
    expect(parseFormKind(null)).toBeNull();
    expect(parseFormKind('')).toBeNull();
    expect(parseFormKind('Profile')).toBeNull();
    expect(parseFormKind(DEFAULT_FORM_KIND)).toBe('new');
  });

  it('describes the form it settled on', () => {
    expect(formChoiceFor('replacement').label).toBe('Replacement of ID');
    expect(formChoiceFor('new').blurb).toContain('photograph');
  });
});

describe('which card a replacement may be filed against', () => {
  it('takes the card that was released, wherever it sits in the list', () => {
    const released = card({ id: 'r-1' });
    const cards = [card({ id: 'c-1', status: 'replaced' }), released];

    expect(replacementTargetCard(cards)?.id).toBe('r-1');
  });

  it('refuses a card the office still holds', () => {
    const cards = [
      card({ id: 'c-1', status: 'printed' }),
      card({ id: 'c-2', status: 'deactivated' }),
    ];

    expect(replacementTargetCard(cards)).toBeNull();
  });

  it('says there is nothing to replace, in the words the office would use', () => {
    expect(replacementBlocker([])).toContain('No card has been issued');

    // The status is quoted, not softened: a student reading "Printed" recognises the card they
    // never collected, and the sentence says why it cannot be replaced.
    expect(replacementBlocker([card({ status: 'pending_print' })])).toContain('Pending Print');
    expect(replacementBlocker([card({ status: 'ready_for_release' })])).toContain(
      'not a card the office has handed to you',
    );
  });
});

describe('the reasons the ledger accepts', () => {
  it('offers the lost card alone, and leaves the other answers to the office', () => {
    expect(REASON_OPTIONS.map((option) => option.value)).toEqual(['lost']);
    expect(REASON_OPTIONS[0]!.label).toBe('Lost ID');
    // Narrowing the offered list is not narrowing the vocabulary: the ledger and the database CHECK
    // still name all four, so an answer added back here needs no migration.
    expect(REPLACEMENT_REASONS).toEqual(['lost', 'damaged', 'incorrect_info', 'other']);
    // Nothing offered is unintelligible without the free-text box.
    expect(REASON_OPTIONS.filter((option) => option.needsDetail)).toEqual([]);
  });
});

describe('the replacement form', () => {
  it('names the missing answer rather than sending a request without one', () => {
    expect(replacementIssues(EMPTY_REPLACEMENT_FORM)).toEqual({
      reasonType: 'Choose what happened to the card.',
    });
    expect(canFileReplacement(EMPTY_REPLACEMENT_FORM)).toBe(false);
  });

  it('accepts a named reason with no explanation', () => {
    expect(replacementIssues({ reasonType: 'damaged', detail: '   ' })).toEqual({});
    expect(canFileReplacement({ reasonType: 'lost', detail: '' })).toBe(true);
  });

  it('insists on an explanation for "some other reason", including a blank one', () => {
    expect(replacementIssues({ reasonType: 'other', detail: '' })).toEqual({
      detail: 'Describe the reason so the office can act on it.',
    });
    expect(replacementIssues({ reasonType: 'other', detail: '   ' }).detail).toBeTypeOf('string');
    expect(canFileReplacement({ reasonType: 'other', detail: 'The laminate peeled off.' })).toBe(
      true,
    );
  });

  it('keeps the explanation inside the length the request shape allows', () => {
    const tooLong = 'x'.repeat(REASON_DETAIL_LIMIT_CHARACTERS + 1);

    expect(replacementIssues({ reasonType: 'lost', detail: tooLong }).detail).toContain(
      String(REASON_DETAIL_LIMIT_CHARACTERS),
    );
    expect(canFileReplacement({ reasonType: 'lost', detail: 'x'.repeat(3) })).toBe(true);
  });

  it('sends the card, the reason, and an explanation only when one was typed', () => {
    expect(replacementRequestBody({ reasonType: 'lost', detail: '  ' }, 'card-1')).toEqual({
      idRecordId: 'card-1',
      reasonType: 'lost',
    });

    expect(
      replacementRequestBody(
        { reasonType: 'other', detail: ' Cracked down the middle. ' },
        'card-1',
      ),
    ).toEqual({
      idRecordId: 'card-1',
      reasonType: 'other',
      reasonDetail: 'Cracked down the middle.',
    });
  });

  it('refuses to build a body for a reason the student never chose', () => {
    expect(() => replacementRequestBody(EMPTY_REPLACEMENT_FORM, 'card-1')).toThrow(
      'A replacement request needs a reason type.',
    );
  });
});
