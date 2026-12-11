import { useEffect, type ReactNode } from 'react';

import { campusDirectionLabel } from '@rh-sti/shared';

import { useDocumentObjectUrl } from '../../components/applications/DocumentImage';
import { LoadingPanel } from '../../components/ui/feedback';
import { StatusBadge } from '../../components/ui/StatusBadge';
import type { StatusTone } from '../../components/ui/StatusBadge';
import {
  directionTone,
  eventTone,
  formatTapAge,
  tapDetails,
  tapHeadline,
} from '../../features/campus/feed-display';
import {
  gateLinkState,
  selectGateEvents,
  tapResultLabel,
  type GateDefinition,
} from '../../features/campus/gate-display';
import { CAMPUS_POLL_INTERVAL_MS } from '../../features/campus/use-campus';
import { GATE_FEED_LIMIT, useGateFeed } from '../../features/campus/use-gate';
import { useGateSound } from '../../features/campus/use-gate-sound';
import type { WireCampusEventItem } from '../../features/campus/types';
import { profilePhotoContentPath } from '../../features/student-account/use-profile';
import { isOfflineError } from '../../lib/api';
import { formatDateTime } from '../../lib/status-presentation';

/**
 * A gate's own screen: one door, filling the monitor it is bolted above.
 *
 * The office's Campus Monitor answers for the whole building, so it wears the system's chrome, lists
 * both doors and counts the rows it holds. This screen has the opposite brief - somebody standing at
 * the door reads it, and they are asking about one door and one person - so it takes the same read and
 * spends the whole viewport on it. Nothing on it is clickable but the sound switch, which exists because
 * a browser needs a human to ask before a page may make a noise, and nothing on it is about the office:
 * no rail, no header, no account, no sign-out. A screen at a school gate is looked at by whoever walks
 * past, and an administrator's name on it is somebody else's business.
 *
 * Three things decide the layout:
 *
 * - **the passage that just happened, at door size.** Photograph, name, number or pass, direction,
 *   time, result. The history below exists to answer "who else came through", and it is deliberately
 *   one line per tap.
 * - **the door's own colour, all the way up.** Green for the entrance, blue for the exit, red for a
 *   refusal on either - the same three frames the office's monitor uses, from the same `eventTone`, so
 *   the two screens cannot disagree about what happened.
 * - **an honest claim about being current.** The dot says *Live* only while the last read worked. When
 *   it fails the rows already on screen stay - a corridor is not empty because a switch rebooted - but
 *   they wear a warning frame and a sentence saying they are the last ones the gate reported.
 *
 * A swallowed repeat tap never appears here at all, which is the requirement stated the other way: the
 * gate answers `duplicate` and writes no row, so there is no record for this screen to mislabel as a
 * passage. The one word this file owns about an outcome is `tapResultLabel`; the reason beside it is
 * the server's own `refusalMessage`, the same sentence the reader at the door was given.
 */
export function GateMonitorPage({ gate }: { gate: GateDefinition }): ReactNode {
  const feed = useGateFeed(gate);
  const items = selectGateEvents(feed.data?.items ?? [], gate);
  const newest = items[0] ?? null;
  const nowMs = Date.now();
  const sound = useGateSound(items);

  const link = gateLinkState({
    isError: feed.isError,
    offline: feed.error !== undefined && isOfflineError(feed.error),
    hasData: feed.data !== undefined,
  });

  useEffect(() => {
    document.title = `${gate.title} gate \u00b7 RH-STI`;
  }, [gate.title]);

  return (
    <div className="min-h-dvh bg-page text-ink">
      <div className="mx-auto flex min-h-dvh w-full max-w-[1600px] flex-col gap-6 px-5 py-5 sm:px-8 sm:py-6 lg:px-10">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-hairline pb-4">
          <div className="flex items-center gap-4">
            <StatusBadge
              tone={directionTone(gate.direction)}
              label={campusDirectionLabel(gate.direction)}
              srPrefix="This gate"
            />
            <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">{gate.title}</h1>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <SoundToggle sound={sound} gate={gate} />

            <p
              data-testid="gate-link"
              className={`flex items-center gap-2.5 text-base font-semibold ${TONE_TEXT[link.tone]}`}
            >
              <span
                aria-hidden
                className={`size-3 rounded-full ${TONE_DOT[link.tone]} ${link.stale ? '' : 'animate-pulse'}`}
              />
              {link.label}
              <span className="text-sm font-normal text-ink-muted">
                &middot; refreshed every {CAMPUS_POLL_INTERVAL_MS / 1000}s
              </span>
            </p>
          </div>
        </header>

        {link.stale ? <StaleNotice item={newest} gate={gate} nowMs={nowMs} /> : null}

        {feed.isPending ? (
          <LoadingPanel label={`Connecting to the ${gate.title.toLowerCase()}.`} />
        ) : null}

        {feed.isError && feed.data === undefined ? (
          <div
            role="alert"
            className="rounded-xl border-2 border-red-400 bg-red-50 p-6 text-danger"
          >
            <p className="text-xl font-bold">This screen has no feed.</p>
            <p className="mt-2 text-base">
              {isOfflineError(feed.error)
                ? 'The server cannot be reached. The gate keeps recording taps while it is out of touch, and this screen fills in on its own as soon as it answers.'
                : `${feed.error instanceof Error ? feed.error.message : 'The feed failed.'} It will be asked again every ${CAMPUS_POLL_INTERVAL_MS / 1000} seconds.`}
            </p>
          </div>
        ) : null}

        {feed.data !== undefined && items.length === 0 ? <WaitingGate gate={gate} /> : null}

        {newest ? <LatestPassage item={newest} nowMs={nowMs} /> : null}

        {items.length > 1 ? <GateHistory items={items.slice(1)} nowMs={nowMs} /> : null}

        <footer className="mt-auto pt-2 text-sm text-ink-muted">
          RH-STI &middot; {gate.title} gate monitor &middot; {items.length} of {GATE_FEED_LIMIT}{' '}
          most recent taps at this door
        </footer>
      </div>
    </div>
  );
}

/**
 * The one control on a kiosk.
 *
 * It is here because audio is the one thing a page may not decide for itself: a browser keeps a
 * silent tab silent until a person clicks something, and nobody clicks a wall display. So the switch
 * says plainly which of the two states the screen is in, and clicking it both asks for permission and
 * answers with a tone through the same path a tap will use - the operator hears it work at the moment
 * they enable it, rather than wondering until the next student arrives.
 *
 * The wording is the whole of the control. Nothing about it is remembered between loads: an armed
 * switch that a reloaded page cannot honour would be a screen claiming a sound it is not allowed to
 * make.
 */
function SoundToggle({
  sound,
  gate,
}: {
  sound: { armed: boolean; toggle: () => void };
  gate: GateDefinition;
}): ReactNode {
  return (
    <button
      type="button"
      onClick={sound.toggle}
      aria-pressed={sound.armed}
      data-testid="gate-sound-switch"
      className={`rounded-lg border px-3 py-1.5 text-base font-semibold transition-colors ${
        sound.armed
          ? 'border-emerald-400 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
          : 'border-hairline bg-surface text-ink-muted hover:bg-surface-muted'
      }`}
    >
      <span aria-hidden>{sound.armed ? '\u25b6 ' : '\u25b6\u0338 '}</span>
      {sound.armed ? 'Sound on' : 'Sound off'}
      <span className="sr-only">
        {sound.armed
          ? ' - new taps at this door make a sound'
          : ` - the ${gate.title.toLowerCase()} is silent until this is turned on`}
      </span>
    </button>
  );
}

/**
 * The passage that just happened, at the size a corridor reads.
 *
 * `aria-live` carries the whole of the automatic-update promise for anyone who cannot see the panel:
 * the region announces the new name when the newest tap changes, and React's diffing is what stops it
 * from repeating itself every four seconds.
 */
function LatestPassage({ item, nowMs }: { item: WireCampusEventItem; nowMs: number }): ReactNode {
  const tone = eventTone(item);
  const details = tapDetails(item);

  return (
    <section
      aria-live="polite"
      className={`rounded-2xl border-4 bg-surface p-6 shadow-xs sm:p-8 ${TONE_FRAME[tone]}`}
    >
      <div className="flex flex-wrap items-start gap-6 sm:gap-8">
        <PassagePhotograph item={item} />

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <StatusBadge tone={tone} label={item.directionLabel} srPrefix="Direction" />
            <StatusBadge tone={tone} label={tapResultLabel(item)} srPrefix="Result" />
            {item.holderLabel ? (
              <span className="text-base text-ink-muted">{item.holderLabel}</span>
            ) : null}
          </div>

          <p className="mt-3 text-4xl leading-tight font-bold break-words sm:text-5xl">
            {tapHeadline(item)}
          </p>

          {details.length > 0 ? (
            <ul className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xl text-ink-muted">
              {details.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}

          {item.refusalMessage ? (
            <p className="mt-3 text-xl font-semibold text-danger">{item.refusalMessage}</p>
          ) : null}

          <div className="mt-4 flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <p className="text-2xl font-semibold tabular-nums">{formatDateTime(item.occurredAt)}</p>
            <p className="text-lg text-ink-muted">{formatTapAge(item.occurredAt, nowMs)}</p>
            <p className="text-base text-ink-muted">
              Card {item.uidDisplay}
              {item.deviceLocation ? ` \u00b7 ${item.deviceLocation}` : ''}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * The holder's picture, or a box that says there is none.
 *
 * Only the newest tap gets one: a gate screen is not a gallery, and the bytes come through the same
 * authorised read every other stored photograph in this system uses - there is no public URL for a
 * student's face to be hanging off. A visitor has no picture in this phase, and a visitor's pass facts
 * (host, purpose) are on the lines beside the box instead.
 */
function PassagePhotograph({ item }: { item: WireCampusEventItem }): ReactNode {
  const path = item.photoStudentId === null ? null : profilePhotoContentPath(item.photoStudentId);
  const { url } = useDocumentObjectUrl(path);

  const frame =
    'grid size-40 shrink-0 place-items-center overflow-hidden rounded-xl border border-hairline bg-surface-muted sm:size-56 lg:size-64';

  return (
    <div className={frame}>
      {url ? (
        <img
          src={url}
          alt={`Photograph of ${tapHeadline(item)}`}
          className="size-full object-cover"
        />
      ) : (
        <span className="px-2 text-center text-sm text-ink-muted">No photo</span>
      )}
    </div>
  );
}

/** The taps behind the newest one, newest first, one line each. */
function GateHistory({
  items,
  nowMs,
}: {
  items: readonly WireCampusEventItem[];
  nowMs: number;
}): ReactNode {
  return (
    <section className="flex min-h-0 flex-1 flex-col rounded-xl border border-hairline bg-surface shadow-xs">
      <h2 className="flex items-baseline justify-between gap-3 border-b border-hairline px-5 py-3 text-lg font-semibold">
        <span>Recent passages</span>
        <span className="text-sm font-normal tabular-nums text-ink-muted">
          {items.length} earlier
        </span>
      </h2>

      <ul className="min-h-0 flex-1 overflow-y-auto">
        {items.map((item) => (
          <EarlierPassage key={item.id} item={item} nowMs={nowMs} />
        ))}
      </ul>
    </section>
  );
}

function EarlierPassage({ item, nowMs }: { item: WireCampusEventItem; nowMs: number }): ReactNode {
  const tone = eventTone(item);
  const details = tapDetails(item);

  return (
    <li className={`border-l-4 px-5 py-3 text-lg ${TONE_STRIPE[tone]}`}>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <StatusBadge tone={tone} label={item.directionLabel} srPrefix="Direction" />
        <span className="font-semibold">{tapHeadline(item)}</span>
        <span className="text-sm font-semibold uppercase tracking-wide text-ink-muted">
          {tapResultLabel(item)}
        </span>
        {details.length > 0 ? (
          <span className="text-base text-ink-muted">{details.join(' \u00b7 ')}</span>
        ) : null}
        {item.refusalMessage ? (
          <span className="text-base font-semibold text-danger">{item.refusalMessage}</span>
        ) : null}

        <span className="ml-auto text-sm tabular-nums text-ink-muted">
          {formatDateTime(item.occurredAt)} &middot; {formatTapAge(item.occurredAt, nowMs)}
        </span>
      </div>
    </li>
  );
}

/**
 * A gate with nothing to show yet, in the words that keep it from looking broken.
 *
 * The distinction matters more here than on the office's monitor: an empty wall screen at 7am is read
 * as a dead screen by the first person who walks past it, so it says what it is waiting for, names the
 * door it is watching, and promises the update happens by itself.
 */
function WaitingGate({ gate }: { gate: GateDefinition }): ReactNode {
  return (
    <section className="grid flex-1 place-items-center rounded-2xl border-2 border-dashed border-hairline bg-surface p-10 text-center">
      <div>
        <p className="text-2xl font-semibold">No one has come through yet.</p>
        <p className="mx-auto mt-2 max-w-2xl text-lg text-ink-muted">
          A card held to the reader at the {gate.title.toLowerCase()} appears here on its own,
          whether the gate opened for it or not.
        </p>
      </div>
    </section>
  );
}

/**
 * The last-known rows, labelled as such.
 *
 * A failed poll is not an empty corridor, and clearing the screen would be the more damaging lie: the
 * office would lose the sight of who it last saw go by. So the rows stay and the frame says when the
 * feed stopped answering, with the newest row's own time as the honest end of the record.
 */
function StaleNotice({
  item,
  gate,
  nowMs,
}: {
  item: WireCampusEventItem | null;
  gate: GateDefinition;
  nowMs: number;
}): ReactNode {
  return (
    <div
      role="alert"
      className="rounded-xl border-2 border-amber-300 bg-amber-50 px-5 py-3 text-warning"
    >
      <p className="text-lg font-semibold">
        The {gate.title.toLowerCase()} feed stopped answering. Showing the last taps it reported
        {item ? ` - newest ${formatTapAge(item.occurredAt, nowMs).toLowerCase()}` : ''}.
      </p>
      <p className="mt-1 text-sm">
        Taps are still written to the register while this screen is out of touch, and it refills by
        itself when the server answers.
      </p>
    </div>
  );
}

/**
 * The door's colour, at kiosk weight.
 *
 * The three tones come from `eventTone` and `directionTone`, so a passage cannot be green in the hero
 * and blue in the history; the heavier frames are the only difference from the office's monitor,
 * because this one is read from four metres away rather than across a desk.
 */
const TONE_FRAME: Record<StatusTone, string> = {
  neutral: 'border-hairline',
  info: 'border-sky-400',
  success: 'border-emerald-400',
  warning: 'border-amber-400',
  danger: 'border-red-500',
};

const TONE_STRIPE: Record<StatusTone, string> = {
  neutral: 'border-l-hairline',
  info: 'border-l-sky-300',
  success: 'border-l-emerald-400',
  warning: 'border-l-amber-400',
  danger: 'border-l-red-500',
};

const TONE_DOT: Record<StatusTone, string> = {
  neutral: 'bg-slate-400',
  info: 'bg-sky-500',
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-red-600',
};

const TONE_TEXT: Record<StatusTone, string> = {
  neutral: 'text-ink-muted',
  info: 'text-sky-700',
  success: 'text-emerald-700',
  warning: 'text-warning',
  danger: 'text-danger',
};
