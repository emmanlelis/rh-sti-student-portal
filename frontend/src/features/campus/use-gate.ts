import { useQuery } from '@tanstack/react-query';

import { apiGet } from '../../lib/api';
import type { GateDefinition } from './gate-display';
import type { WireCampusFeed } from './types';
import { CAMPUS_POLL_INTERVAL_MS } from './use-campus';

/**
 * One door's feed, asked as the same polling question the office's monitor asks.
 *
 * The screen is bolted to a wall and the question it has is the office's question with one word
 * changed: not "what happened at the gates" but "what happened at *this* gate". So the read is the
 * existing admin endpoint with its `direction` filter, and nothing else about it is new - same
 * interval, same background polling, same bearer session. A second endpoint for a second screen would
 * be a second role check to remember and a second payload to keep honest about the same rows.
 *
 * The rows still get narrowed again on the client (`selectGateEvents`), because a direction is a door's
 * *kind* and this screen is one *reader*: on a building with several readers at one gate the feed
 * carries all of them, and the kiosk named for the front door shows the front door.
 */

export const gateKeys = {
  feed: (direction: GateDefinition['direction']) => ['campus-gate', direction] as const,
};

/**
 * Forty rows, which is a lesson period of taps at one door and a screenful of history at the height
 * this layout gives it.
 *
 * Less than the office's sixty on purpose: the office watches two gates from one list, and this screen
 * deliberately throws away the rows that belong to the other one. Asking for sixty to display forty of
 * them would be a poll whose payload nobody reads.
 */
export const GATE_FEED_LIMIT = 40;

export function useGateFeed(gate: GateDefinition) {
  return useQuery({
    queryKey: [...gateKeys.feed(gate.direction), GATE_FEED_LIMIT],
    queryFn: () =>
      apiGet<WireCampusFeed>(
        `/api/v1/campus/events?direction=${gate.direction}&limit=${GATE_FEED_LIMIT}`,
      ),
    // The same four seconds the office's wall runs on, read from that file rather than repeated here:
    // two monitors of one gate should change at one rate, or the two screens disagree about what
    // "just now" means for as long as nobody is looking at both.
    refetchInterval: CAMPUS_POLL_INTERVAL_MS,
    refetchIntervalInBackground: true,
  });
}
