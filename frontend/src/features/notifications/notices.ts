import type { IdRecordStatus } from '@rh-sti/shared';

/**
 * What the student has not been told yet, read off the cards they already own.
 *
 * There is no notifications table and no record of who saw what: the office marks a card ready, and
 * that fact is the notification. A student who opens the bell and walks away is reminded again, which
 * is the point - the news is not "the office did something once" but "your card is waiting for you",
 * and it stays true until they come and take it. The notice therefore disappears on its own, written
 * by the release at the desk rather than by anything typed into this screen.
 */

/** The one stage a card makes news at; a card still being cut or filed away says nothing. */
const STAGES_WITH_NEWS: readonly IdRecordStatus[] = ['ready_for_release'];

/** The part of a card this read needs, so the projection stays honest about its source. */
export type NoticeCard = {
  readonly id: string;
  readonly idNumber: string;
  readonly status: IdRecordStatus;
};

export type CardNotice = {
  /** The card, which is also the key: nothing is stored about the notice apart from what it says. */
  readonly recordId: string;
  readonly idNumber: string;
  readonly text: string;
};

/**
 * One notice per ready card, in the order the cards arrive.
 *
 * Two cards can be ready at once - a first issue and a replacement both reach the shelf - so the
 * answer is a list rather than a flag, and a student with two waiting sees two lines rather than a
 * number that hides one of them.
 */
export function cardNotices(cards: readonly NoticeCard[]): CardNotice[] {
  return cards
    .filter((card) => STAGES_WITH_NEWS.includes(card.status))
    .map((card) => ({
      recordId: card.id,
      idNumber: card.idNumber,
      text: `Your ID card ${card.idNumber} is ready for release. Collect it at the office.`,
    }));
}
