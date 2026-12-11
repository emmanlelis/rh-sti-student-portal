import { EMPTY_CARD_BACK_DEFAULTS, type CardBackDefaults } from '@rh-sti/shared';

import type { WireApplicationDetail } from '../applications/types';
import { cardFaceData, type CardFaceData } from '../print-id/print-layout';
import type { WireIdRecord } from '../id-records/types';
import type { WireStudentMe } from './types';

/**
 * The card a student is holding, as the two faces print it.
 *
 * The desk builds a card from a queue row plus whatever the person at the keyboard typed next to it. A
 * student has neither, and should not: this builds the same `CardFaceData` from the two reads a student
 * may already make - their own cards, and the application their card was cut from - so the screen shows
 * the printed card itself rather than a second drawing of it that could disagree. The number the LRN box
 * prints comes from the card row for that reason: it is what the office keyed onto this plastic, and not
 * this screen's guess at it.
 *
 * `released` is the only status a face is drawn for. A card on the shelf has not been handed over, a
 * replaced one is back at the office and a deactivated one does not work; showing any of those as a card
 * in the student's pocket would be the confusion this screen exists to end.
 */

/**
 * The Learner Reference Number of a card whose row never got one.
 *
 * The number lives on the card since 2026-11-24, and a card cut before that - or one the office has
 * not keyed yet - stores an absence. That absence prints as an empty box, exactly as the desk's
 * preview does before anyone types, because inventing a placeholder would put a fake number on a
 * drawing of a real document.
 */
export const NO_STORED_LRN = '';

/** The card in the student's hand, or `null` when they hold none. */
export function releasedCardOf(idRecords: readonly WireIdRecord[]): WireIdRecord | null {
  // Newest first, which is what `GET /me` answers with, so a student whose released card was later
  // replaced is shown the one that superseded it rather than the one that stopped working.
  return idRecords.find((record) => record.status === 'released') ?? null;
}

/**
 * What the front and the back of that card carry.
 *
 * The name and the student number come from the application when it has them, because that is the
 * snapshot the office judged and the desk cut from; the student's own row is the fallback for a card
 * whose application is gone. The framings, the three parts of the back and the LRN are read off the
 * card, so a picture the office repositioned prints where the office put it, a school year the office
 * typed over the school's standing one prints the typed one, and the number on the screen is the number
 * that went on the plastic.
 */
export function releasedCardFace(input: {
  readonly record: WireIdRecord;
  readonly student: WireStudentMe['student'];
  readonly application: WireApplicationDetail | undefined;
  readonly imageUrls: { readonly photo: string | null; readonly signature: string | null };
  readonly standing?: CardBackDefaults | undefined;
}): CardFaceData {
  const { record, student, application, imageUrls } = input;
  const standing: CardBackDefaults = input.standing ?? EMPTY_CARD_BACK_DEFAULTS;

  return cardFaceData(
    {
      fullName: student.fullName,
      studentNumber: student.studentNumber,
      idNumber: record.idNumber,
      createdAt: record.createdAt,
      framing: record.framing,
      cardBack: record.cardBack,
    },
    application,
    imageUrls,
    { lrn: record.lrn ?? NO_STORED_LRN },
    // No unsaved drag and no unsaved ink: this card was saved, cut and handed over, so every value is
    // already on a row rather than sitting in a desk's state waiting for a Save.
    {},
    {},
    standing,
  );
}
