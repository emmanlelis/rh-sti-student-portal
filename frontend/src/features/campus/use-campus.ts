import { useQuery } from '@tanstack/react-query';

import { apiGet } from '../../lib/api';
import type { WireCampusFeed, WireCampusTimeline } from './types';

/**
 * The three reads of the gates, and who is allowed to make each.
 *
 * None is a mutation: nothing on any of these screens is writable, because a monitoring page that let
 * somebody edit a passage would be a page whose passages cannot be trusted. The write side belongs to
 * the doors themselves - a device-keyed report the browser has no credential to make - and the
 * office's part of the RFID and the roster stays on the screens that already own it.
 *
 * What separates the three is who is asking. The feed is a wall that has to be current, so it polls; the
 * timeline is an office worker who typed a name, so it runs once per search; the own log is a student
 * looking at their own day, so it runs when the page opens and again only when they change a date.
 */

export const campusKeys = {
  feed: ['campus-feed'] as const,
  timeline: ['campus-timeline'] as const,
  ownLog: ['campus-own-log'] as const,
};

/**
 * Four seconds, which is how long an unanswered question at a school gate is tolerable.
 *
 * The same number is the whole of the "live" claim: there is no socket here, because the backend has
 * nothing to push and a monitor that needs one is a monitor that shows a stale wall when the push is
 * lost. Four seconds is short enough that a person walking through the door is on the screen before
 * they are past the reception desk, and long enough that an all-day display is a modest poll rate on
 * one indexed read.
 */
export const CAMPUS_POLL_INTERVAL_MS = 4_000;

/** The feed's own ceiling, asked for rather than defaulted, so the panel below knows what it holds. */
export const CAMPUS_FEED_LIMIT = 60;

export function useCampusFeed() {
  return useQuery({
    queryKey: [...campusKeys.feed, CAMPUS_FEED_LIMIT],
    queryFn: () => apiGet<WireCampusFeed>(`/api/v1/campus/events?limit=${CAMPUS_FEED_LIMIT}`),
    refetchInterval: CAMPUS_POLL_INTERVAL_MS,
    // A wall display loses focus to a screensaver, a projection switch, a colleague's Windows update.
    // Pausing then would freeze the feed on a screen whose whole job is to be current, and the cost of
    // not pausing is one small read every four seconds on a machine doing nothing else.
    refetchIntervalInBackground: true,
  });
}

/**
 * The log's own ceiling, asked for rather than left to the API's default.
 *
 * The screen and the printed sheet are given the same number so that what the office read is what it
 * handed to the registrar: a log that listed four hundred passages and printed a sheet cut at two
 * hundred would be a document nobody could tell was incomplete.
 */
export const CAMPUS_LOG_LIMIT = 500;

/** The one search the gate log answers: what to look for, and the days to look inside. */
export type CampusLogQuery = {
  readonly term: string;
  /** An empty string means the office left the box alone, which is not the same answer as a date. */
  readonly from: string;
  readonly to: string;
};

/** The two days a learner may bound their own log by, either of them left alone. */
export type CampusWindow = {
  readonly from: string;
  readonly to: string;
};

/**
 * The reader's own passages, newest first.
 *
 * The query takes no subject. `/campus/my-log` is answered by the service from the signed-in student's
 * own record, so there is nothing on this URL for a learner to change into somebody else's day, and no
 * term box for the page to wait on: the question is already asked the moment the screen opens.
 *
 * Like the office's log and unlike the wall, this read carries no timer. The screen becomes a printed
 * sheet, and a document whose rows moved while somebody was counting them is not a document.
 */
export function useCampusOwnLog(days: CampusWindow) {
  const params = new URLSearchParams({ limit: String(CAMPUS_LOG_LIMIT) });
  if (days.from) params.set('from', days.from);
  if (days.to) params.set('to', days.to);

  return useQuery({
    queryKey: [...campusKeys.ownLog, days.from, days.to],
    queryFn: () => apiGet<WireCampusTimeline>(`/api/v1/campus/my-log?${params.toString()}`),
  });
}

/**
 * Every passage the query names, newest first.
 *
 * `null` is the panel having been opened with nothing searched yet, so the read does not run: the query
 * a name box stands in for is a question, and asking it against the whole ledger on the first render of
 * a tab is how a search screen becomes the most expensive page in the system.
 *
 * There is deliberately no `refetchInterval`. The wall's timer exists because a wall has to be current;
 * a log is read for one person at one moment, and a copy that refreshes under someone who is about to
 * print it would be a document whose rows changed while they were counting them. A new search, a
 * window change or a focus return is the only thing that re-reads.
 */
export function useCampusTimeline(query: CampusLogQuery | null) {
  const term = query?.term.trim() ?? '';
  const from = query?.from ?? '';
  const to = query?.to ?? '';

  const params = new URLSearchParams({ q: term, limit: String(CAMPUS_LOG_LIMIT) });
  if (from) params.set('from', from);
  if (to) params.set('to', to);

  return useQuery({
    queryKey: [...campusKeys.timeline, term, from, to],
    queryFn: () => apiGet<WireCampusTimeline>(`/api/v1/campus/timeline?${params.toString()}`),
    enabled: term.length > 0,
  });
}
