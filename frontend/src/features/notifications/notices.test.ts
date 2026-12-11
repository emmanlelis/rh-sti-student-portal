import { describe, expect, it } from 'vitest';

import { cardNotices, type NoticeCard } from './notices';

/**
 * The bell's whole model, in one function: which card statuses are news.
 *
 * The component is not tested here - there is no browser runner in this project - so what is pinned is
 * the claim the component is allowed to make: one line per ready card, and nothing at all for every
 * other stage a card passes through on its way to that shelf.
 */

function card(id: string, status: NoticeCard['status']): NoticeCard {
  return { id, idNumber: `ID-${id}`, status };
}

describe('cardNotices', () => {
  it('says nothing while a card is still on the way', () => {
    for (const status of [
      'pending_print',
      'printed',
      'released',
      'replaced',
      'deactivated',
    ] as const) {
      expect(cardNotices([card('1', status)])).toEqual([]);
    }
  });

  it('names the card and the office, because a student needs both to act on it', () => {
    const [notice] = cardNotices([card('7', 'ready_for_release')]);

    expect(notice).toEqual({
      recordId: '7',
      idNumber: 'ID-7',
      text: 'Your ID card ID-7 is ready for release. Collect it at the office.',
    });
  });

  it('gives one line per waiting card, and keeps the quiet ones out of the count', () => {
    const notices = cardNotices([
      card('a', 'released'),
      card('b', 'ready_for_release'),
      card('c', 'ready_for_release'),
    ]);

    // Two cards can wait at once - a first issue and its replacement both reach the shelf - and a
    // single flag would hide one of them.
    expect(notices.map((notice) => notice.recordId)).toEqual(['b', 'c']);
  });

  it('says nothing for a student with no cards at all', () => {
    expect(cardNotices([])).toEqual([]);
  });
});
