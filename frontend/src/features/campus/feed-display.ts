import type { StatusTone } from '../../components/ui/StatusBadge';
import type { WireCampusEventItem, WireCampusLogItem } from './types';

/**
 * What one tap looks like, decided from the feed row and nothing else.
 *
 * The monitor runs unattended on a wall, so these four functions carry the parts of the screen that
 * have to be right without anyone being there to notice they are wrong: how recent a passage reads,
 * which colour belongs to which door, what word stands where a name cannot, and which facts about the
 * holder are worth a line. The words themselves come from the API wherever the API has them -
 * `directionLabel`, `holderLabel`, `refusalMessage` are the server's sentences, reused rather than
 * paraphrased, because a screen that rewords a refusal gives the corridor and the office two answers.
 */

/**
 * How long ago the gate answered, in the handful of buckets a person glancing up can use.
 *
 * The clock is the browser's and the timestamp is the server's, which is the one place in this feature
 * where that gap is visible: a reader whose machine runs a few seconds ahead would otherwise read
 * "-4 s ago" beside a tap that has not happened yet, so anything in the past-hat is called *just now*.
 * A minute is the smallest unit worth a number, because a wall screen polled every few seconds changes
 * that digit constantly and the useful fact is whether the news is minutes old or hours old.
 */
export function formatTapAge(occurredAt: string, nowMs: number): string {
  const then = Date.parse(occurredAt);
  if (Number.isNaN(then)) return 'no time';

  const elapsed = nowMs - then;
  if (elapsed < 60_000) return 'just now';
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} min ago`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} h ago`;

  return `${Math.floor(elapsed / 86_400_000)} d ago`;
}

/**
 * The door's colour: green for the way in, blue for the way out.
 *
 * Not red and not amber - those two are spent on refusals, and a gate that works is not an alarm. The
 * letters stay on screen whatever the colour means to a monitor nobody calibrated.
 */
export function directionTone(direction: WireCampusEventItem['direction']): StatusTone {
  return direction === 'in' ? 'success' : 'info';
}

/** A passage that was refused is red on both doors, because that is the row the office has to act on. */
export function eventTone(item: WireCampusEventItem): StatusTone {
  return item.outcome === 'rejected' ? 'danger' : directionTone(item.direction);
}

/** The largest word on the screen: whose passage this was, or the plastic that could not be named. */
export function tapHeadline(item: WireCampusEventItem): string {
  const name = item.holderName?.trim() ?? '';
  return name.length > 0 ? name : `Card ${item.uidDisplay}`;
}

/**
 * The lines under the name, in the order the office reads them.
 *
 * A student is identified by the number printed on their card, so it leads. A visitor has no number,
 * and the two facts that make their pass checkable - who they are seeing and why they came - are the
 * ones the front desk wrote when it issued the pass. An unnamed card gets nothing: its own refusal
 * sentence is the whole of what is known about it, and the panel already prints that.
 */
export function tapDetails(item: WireCampusEventItem): readonly string[] {
  if (item.holderKind === 'student')
    return [item.studentNumber ?? 'No student number', item.holderLabel ?? 'Student'];

  if (item.holderKind === 'visitor')
    return [
      item.holderLabel ?? 'Visitor',
      ...(item.host === null ? [] : [`Host: ${item.host}`]),
      ...(item.purpose === null ? [] : [`Purpose: ${item.purpose}`]),
    ];

  return [];
}

/**
 * Who the school could name behind the plastic, minus the card.
 *
 * Split out of {@link logIdentityLines} because a printed page identifies its subject once, at the top,
 * and then has to say which pieces of plastic that subject tapped - which is more than one answer when a
 * student lost a card mid-term. The rows keep the joined form; the sheet reads these lines and the card
 * list separately.
 */
export function logHolderLines(item: WireCampusLogItem): readonly string[] {
  if (item.holderKind === 'student') {
    const lines = [item.studentNumber ?? 'No student number'];
    if (item.course) lines.push(item.course);
    if (item.yearLevel) lines.push(`Year ${item.yearLevel}`);
    return lines;
  }

  if (item.holderKind === 'visitor') {
    return [
      item.holderLabel ?? 'Visitor',
      ...(item.host === null || item.host.length === 0 ? [] : [`Host: ${item.host}`]),
      ...(item.purpose === null || item.purpose.length === 0 ? [] : [`Purpose: ${item.purpose}`]),
    ];
  }

  return [];
}

/**
 * Who a logged passage belongs to, in the lines a printed sheet and a log row both read.
 *
 * This is `tapDetails` for a surface that has more to say: the wall knows only what the gate resolved,
 * while a log row arrives with the roster's class beside the name, because a school with two learners
 * called "Jhoan Villanueva" settles which one it was on the section, not the surname.
 *
 * The card is named on every row that has a holder, and on none that does not. A passage with nobody
 * behind it is already headed by its own card number - {@link tapHeadline} says so - and printing it
 * twice on a page that has nothing else on it would make the plastic look like a person.
 */
export function logIdentityLines(item: WireCampusLogItem): readonly string[] {
  const lines = logHolderLines(item);

  return lines.length === 0 ? lines : [...lines, `Card ${item.uidDisplay}`];
}
