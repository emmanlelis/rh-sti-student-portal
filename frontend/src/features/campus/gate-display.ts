import type { CampusDirection } from '@rh-sti/shared';

import type { StatusTone } from '../../components/ui/StatusBadge';
import type { WireCampusEventItem } from './types';

/**
 * Which door a screen stands at, and which rows belong to it.
 *
 * The office's monitor shows the whole building because the office is answerable for both gates. A
 * kiosk bolted to one door has the opposite job: everything on it must be about *that* door, because
 * the person reading it is standing there. Two things make that a decision rather than a preference.
 *
 * - **The direction is the door's own, and the API already filters by it.** `campus_events.direction`
 *   is copied from `campus_devices` at the moment of the tap and a reader can never send one, so a row
 *   whose direction is `in` was recorded at a door the register calls an entrance - no other gate's tap
 *   can reach this list, whatever a later edit of the device row does to the name.
 * - **The name picks the reader out of that direction.** A building with two entrance readers is one
 *   entrance, and a monitoring DB with five hundred devices called `gate-4f8a1c2b` is not the front
 *   door. So the screen prefers the rows whose reader the office named for this door - matched on the
 *   whole word, so `Main Entrance` counts and `gate-9c1d` does not - and falls back to every reader of
 *   the direction when nothing is named, which is the state of a building where the doors have not been
 *   registered yet.
 *
 * Nothing here invents a second vocabulary: `directionLabel`, `refusalMessage` and `holderLabel` stay
 * the server's words, and the only strings this file owns are the two summary words a gate screen needs
 * for the *outcome* (`Accepted` / `Refused`) and the words about its own connection.
 */

export type GateKey = 'entrance' | 'exit';

export type GateDefinition = {
  readonly key: GateKey;
  /** The direction every row this screen shows was recorded under. */
  readonly direction: CampusDirection;
  /** The largest word in the header, and the one the office typed into the URL. */
  readonly title: string;
  /** The word a reader's registered name has to carry for the office to mean this door. */
  readonly readerWord: string;
};

export const GATES: Record<GateKey, GateDefinition> = {
  entrance: { key: 'entrance', direction: 'in', title: 'Entrance', readerWord: 'entrance' },
  exit: { key: 'exit', direction: 'out', title: 'Exit', readerWord: 'exit' },
};

/** The kiosk's two addresses, spelled once so the router and a test cannot disagree about them. */
export const GATE_PATH_BY_KEY: Record<GateKey, string> = {
  entrance: '/gate-display/entrance',
  exit: '/gate-display/exit',
};

/** The gate a pathname belongs to, or null for every screen that wears the office's chrome. */
export function gateFromPathname(pathname: string): GateDefinition | null {
  const trimmed = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;

  for (const key of Object.keys(GATES) as GateKey[]) {
    if (GATE_PATH_BY_KEY[key] === trimmed) return GATES[key];
  }

  return null;
}

/** The words a reader's name is made of, in the only case that matters here. */
function nameWords(deviceName: string): string[] {
  return deviceName
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);
}

/**
 * Whether the office named this piece of hardware for this door.
 *
 * Whole words, not a substring: a fixture reader called `gate-entrance-ish` would match a substring
 * test and put another device's taps on a wall screen, while `Main Entrance` and `Entrance reader`
 * both mean the front door and both match here.
 */
export function isGateReader(deviceName: string, gate: GateDefinition): boolean {
  return nameWords(deviceName).includes(gate.readerWord);
}

/**
 * The rows this screen may show, newest first, from the direction the API already narrowed.
 *
 * The `direction` test is repeated here rather than trusted: the query asked for it, and a screen that
 * drew the other gate's row because a proxy rewrote a URL is a screen that lied at a door. The named
 * pass comes first and the direction pass is the fallback, so a registered reader is never crowded out
 * by an unnamed one and an unregistered building still shows its taps.
 */
export function selectGateEvents(
  rows: readonly WireCampusEventItem[],
  gate: GateDefinition,
): WireCampusEventItem[] {
  const atThisDirection = rows.filter((row) => row.direction === gate.direction);
  const named = atThisDirection.filter((row) => isGateReader(row.deviceName, gate));

  return named.length > 0 ? named : atThisDirection;
}

/**
 * The one-word answer under the name.
 *
 * `outcome` is the only field this rewords, and it does so for the screen's own question - did this
 * person come through - rather than for the reason it did not, which stays the server's sentence in
 * `refusalMessage`. `duplicate` has its own word because it is the one answer the gate gives without
 * keeping a row: a swallowed repeat tap must never read as a fresh passage, and if a row carrying it
 * ever reached a feed this screen says *not recorded* in the same red frame as any other refusal.
 */
export function tapResultLabel(item: WireCampusEventItem): string {
  if (item.refusal === 'duplicate') return 'Not recorded';
  return item.outcome === 'accepted' ? 'Accepted' : 'Refused';
}

/** Whether the screen's claim of being current is honest right now, and what to say instead. */
export type GateLinkState = {
  readonly tone: StatusTone;
  readonly label: string;
  /** True when the rows on screen are last-known rather than the ones a live feed is serving. */
  readonly stale: boolean;
};

/**
 * The connection strip's wording, decided from the query's state and nothing else.
 *
 * A wall display spends its nights with the backend restarted, the switch off, the office signed out.
 * "Live" has to mean *the last read worked*, and rows kept from a read that has since failed have to
 * wear a warning frame rather than the calm dot - otherwise the screen's last act is to show a name
 * from an hour ago to someone who asked about now.
 */
export function gateLinkState(input: {
  isError: boolean;
  offline: boolean;
  hasData: boolean;
}): GateLinkState {
  if (!input.isError) return { tone: 'success', label: 'Live', stale: false };
  if (!input.hasData) return { tone: 'danger', label: 'No feed', stale: false };

  return {
    tone: 'warning',
    label: input.offline ? 'Cannot reach the server' : 'Feed refused',
    stale: true,
  };
}
