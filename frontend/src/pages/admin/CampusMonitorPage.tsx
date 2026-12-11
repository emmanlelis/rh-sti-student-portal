import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useDocumentObjectUrl } from '../../components/applications/DocumentImage';
import {
  eventTone,
  formatTapAge,
  tapDetails,
  tapHeadline,
} from '../../features/campus/feed-display';
import {
  CAMPUS_FEED_LIMIT,
  CAMPUS_POLL_INTERVAL_MS,
  useCampusFeed,
} from '../../features/campus/use-campus';
import type { WireCampusEventItem } from '../../features/campus/types';
import { profilePhotoContentPath } from '../../features/student-account/use-profile';
import { formatDateTime } from '../../lib/status-presentation';
import { EmptyPanel, ErrorPanel, LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import type { StatusTone } from '../../components/ui/StatusBadge';
import { GateLogPanel } from './campus/GateLogPanel';

/**
 * Campus monitoring: the two gates, on the wall of the office - and, on the other tab, the log one
 * person's passages are read out of.
 *
 * The section used to be a read of one endpoint and nothing else, which was the shape the 2026-11-26
 * brief asked for: a monitor someone walks past, with no control that would let it ask about a named
 * student. That ruling ended on 2026-12-01, when the office asked for exactly that question - and the
 * answer is two tabs rather than one screen with a box bolted onto it. The wall stays as it was, so the
 * question it was built not to ask is still not asked on a four-second timer; the gate log asks it once
 * per search, and prints what it finds.
 *
 * Three things are the point of the wall's layout:
 *
 * - **the newest tap, large.** Everything else on that panel is context for it, which is why the hero
 *   gets the photograph, the name, the number, the door and the time, and the list below gets one line
 *   each. A student walks in, and the name is readable from the doorway of the office.
 * - **direction as a colour and as a word.** `IN` is green, `OUT` is blue, and both letters stay on the
 *   panel whatever the monitor's calibration does to the colour, because the brief's rule is that the
 *   two doors never look the same.
 * - **a refusal is the loudest row on the page.** A stranger's card, a lost card, an expired pass: the
 *   office acts on those, so they wear the red frame and the sentence the gate itself gave the reader -
 *   and on the log they are listed with the accepted passages, because a refused tap is the reason the
 *   log gets asked for.
 *
 * The picture is fetched the way every other stored image in this system is - an authorised bytes
 * request, never a public URL - and only for the newest event. Sixty avatars pulled on a four-second
 * timer is not what a monitor needs, and the brief asked for the student's photo beside the latest tap.
 *
 * The open tab rides in the URL (`?tab=live|logs`), the way the RFID register's four sections do: the
 * office bookmarks what it uses and reloads during a demo, and a monitor that came back to the wall
 * after a refresh would undo the search somebody had just printed from. Only the open panel mounts, so
 * the wall's poll stops the moment the log is open - which is the one property the two tabs had to have
 * to be tabs at all.
 */

export const CAMPUS_TABS = [
  { value: 'live', label: 'Live' },
  { value: 'logs', label: 'Gate log' },
] as const;

export type CampusTab = (typeof CAMPUS_TABS)[number]['value'];

const TAB_PARAM = 'tab';

const TAB_VALUES: readonly string[] = CAMPUS_TABS.map((candidate) => candidate.value);

/** An unknown or missing value opens the wall, which is what this section has always been. */
function tabFromSearch(raw: string | null): CampusTab {
  return TAB_VALUES.includes(raw ?? '') ? (raw as CampusTab) : 'live';
}

export function CampusMonitorPage(): ReactNode {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = tabFromSearch(searchParams.get(TAB_PARAM));

  function goTab(next: CampusTab): void {
    const params = new URLSearchParams(searchParams);
    params.set(TAB_PARAM, next);
    setSearchParams(params);
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            Campus monitoring
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            {tab === 'live'
              ? 'Every tap at the entrance and the exit, as the office records it. Press F11 to fill the wall.'
              : 'Every passage a student, a visitor or a piece of plastic made, newest first, and a sheet of it to print.'}
          </p>
        </div>

        <nav aria-label="Campus sections" className="flex flex-wrap gap-2">
          {CAMPUS_TABS.map((candidate) => (
            <button
              key={candidate.value}
              type="button"
              aria-current={candidate.value === tab ? 'page' : undefined}
              onClick={() => goTab(candidate.value)}
              className={`rounded-md border px-3.5 py-2 text-sm font-medium transition-colors ${
                candidate.value === tab
                  ? 'border-brand-700 bg-brand-700 text-white'
                  : 'border-hairline bg-surface text-ink hover:bg-surface-muted'
              }`}
            >
              {candidate.label}
            </button>
          ))}
        </nav>
      </header>

      {/* Only one of the two is mounted, which is the whole of the wall's pause: an unmounted query has
          no subscriber, so the four-second poll stops while the office is reading a log. */}
      {tab === 'live' ? <LiveWall /> : <GateLogPanel />}
    </div>
  );
}

/** The wall itself: the newest tap large, the earlier ones beneath it, on a timer nobody touches. */
function LiveWall(): ReactNode {
  const feed = useCampusFeed();
  const items = feed.data?.items ?? [];
  const newest = items[0] ?? null;
  const nowMs = Date.now();

  return (
    <div className="flex flex-col gap-5">
      <p className="flex items-center gap-2 text-xs text-ink-muted">
        <span
          aria-hidden
          className="size-2 animate-pulse rounded-full bg-emerald-500"
          data-testid="live-indicator"
        />
        Live &middot; refreshed every {CAMPUS_POLL_INTERVAL_MS / 1000}s
      </p>

      {feed.isLoading ? <LoadingPanel label="Loading the gates." /> : null}
      {feed.isError ? <ErrorPanel error={feed.error} context="the campus feed" /> : null}

      {feed.data && items.length === 0 ? (
        <EmptyPanel>
          No card has been read at a gate yet. Registered readers appear here the moment they report
          a tap, and a card the gate refuses is listed too - that is the news the office acts on.
        </EmptyPanel>
      ) : null}

      {newest ? <LatestTap item={newest} nowMs={nowMs} /> : null}

      {items.length > 1 ? (
        <section className="rounded-lg border border-hairline bg-surface shadow-xs">
          <h2 className="flex items-center justify-between gap-3 border-b border-hairline px-4 py-2.5 text-sm font-semibold text-ink">
            <span>Recent activity</span>
            <span className="text-xs font-normal tabular-nums text-ink-muted">
              {items.length} of {CAMPUS_FEED_LIMIT} most recent
            </span>
          </h2>

          <ul className="max-h-[30rem] overflow-y-auto">
            {items.slice(1).map((item) => (
              <RecentTap key={item.id} item={item} nowMs={nowMs} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/**
 * The newest passage, at the size a person reads from across a room.
 *
 * `aria-live` is the whole of the "updates automatically" claim for anyone who cannot see the panel:
 * the region announces its new content when the name in it changes, and React's own diffing is what
 * keeps it from repeating itself every four seconds.
 */
function LatestTap({ item, nowMs }: { item: WireCampusEventItem; nowMs: number }): ReactNode {
  const tone = eventTone(item);
  const details = tapDetails(item);

  return (
    <section
      aria-live="polite"
      className={`rounded-xl border-2 bg-surface p-5 shadow-xs sm:p-6 ${TONE_FRAME[tone]}`}
    >
      <p className="text-xs font-semibold tracking-widest text-ink-muted uppercase">Latest tap</p>

      <div className="mt-4 flex flex-wrap items-start gap-5">
        <TapPhotograph item={item} />

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={tone} label={item.directionLabel} srPrefix="Direction" />
            <span className="text-xs text-ink-muted">
              {item.deviceName}
              {item.deviceLocation ? ` · ${item.deviceLocation}` : ''}
            </span>
          </div>

          <p className="mt-2 text-2xl leading-tight font-bold break-words text-ink sm:text-3xl">
            {tapHeadline(item)}
          </p>

          {details.length > 0 ? (
            <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-sm text-ink-muted">
              {details.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}

          {item.refusalMessage ? (
            <p className="mt-2 text-sm font-semibold text-danger">{item.refusalMessage}</p>
          ) : null}

          <p className="mt-3 text-base tabular-nums text-ink">
            {formatDateTime(item.occurredAt)}
            <span className="ml-2 text-sm text-ink-muted">
              &middot; {formatTapAge(item.occurredAt, nowMs)}
            </span>
          </p>
        </div>
      </div>
    </section>
  );
}

/**
 * The holder's picture, or an honest box beside a name.
 *
 * Only the newest event gets one: a wall monitor is not a gallery, and the brief's ask is the photo of
 * the student walking through the door. A visitor has no stored picture at all in this phase, so the
 * box says so rather than drawing an empty frame a reader has to interpret.
 */
function TapPhotograph({ item }: { item: WireCampusEventItem }): ReactNode {
  const path = item.photoStudentId === null ? null : profilePhotoContentPath(item.photoStudentId);
  const { url } = useDocumentObjectUrl(path);

  const frame =
    'grid size-28 shrink-0 place-items-center overflow-hidden rounded-lg border border-hairline bg-surface-muted sm:size-36';

  return (
    <div className={frame}>
      {url ? (
        <img
          src={url}
          alt={`Photograph of ${tapHeadline(item)}`}
          className="size-full object-cover"
        />
      ) : (
        <span className="px-1 text-center text-xs text-ink-muted">No photo</span>
      )}
    </div>
  );
}

/** One earlier passage, in the row height the list needs to hold sixty of them. */
function RecentTap({ item, nowMs }: { item: WireCampusEventItem; nowMs: number }): ReactNode {
  const tone = eventTone(item);
  const details = tapDetails(item);

  return (
    <li className={`border-l-4 px-4 py-2.5 ${TONE_STRIPE[tone]}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <StatusBadge tone={tone} label={item.directionLabel} srPrefix="Direction" />
        <span className="text-sm font-semibold text-ink">{tapHeadline(item)}</span>
        {details.length > 0 ? (
          <span className="text-xs text-ink-muted">{details.join(' · ')}</span>
        ) : null}
        {item.refusalMessage ? (
          <span className="text-xs font-semibold text-danger">{item.refusalMessage}</span>
        ) : null}

        <span className="ml-auto text-xs tabular-nums text-ink-muted">
          {item.deviceName} &middot; {formatDateTime(item.occurredAt)} &middot;{' '}
          {formatTapAge(item.occurredAt, nowMs)}
        </span>
      </div>
    </li>
  );
}

/**
 * The colour of the door, in the three frames the screen uses.
 *
 * `info` is the exit's blue and `success` the entrance's green; `danger` is any refusal, from either
 * door. Nothing here is a fourth judgement about the event - the tone comes from `eventTone`, so a row
 * cannot be green in the hero and blue in the list.
 */
const TONE_FRAME: Record<StatusTone, string> = {
  neutral: 'border-hairline',
  info: 'border-sky-300',
  success: 'border-emerald-300',
  warning: 'border-amber-300',
  danger: 'border-red-400',
};

const TONE_STRIPE: Record<StatusTone, string> = {
  neutral: 'border-l-hairline',
  info: 'border-l-sky-300',
  success: 'border-l-emerald-400',
  warning: 'border-l-amber-400',
  danger: 'border-l-red-500',
};
