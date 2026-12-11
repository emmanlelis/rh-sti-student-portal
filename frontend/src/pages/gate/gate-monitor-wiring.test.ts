import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * What the two kiosks are made of, read off the source they are written in.
 *
 * These screens run unattended at doors, and the properties worth pinning are the ones nobody at a
 * keyboard would notice breaking: that each one asks only for its own direction, that it keeps asking
 * after the window loses focus, that a word about the outcome comes from the model rather than from a
 * comparison invented at the panel, that the photograph arrives through the authorised bytes read, and
 * - the one that would be a finding rather than a bug - that a door's credential and the office's chrome
 *   appear nowhere in what a browser at a corridor is given.
 *
 * The office's own monitor is asserted to be untouched, because the brief asked for two new screens and
 * not for a change of the one the office works from.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const APP = sourceOf('../../App.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');
const PAGE = sourceOf('./GateMonitorPage.tsx').replace(/\s+/g, ' ');
const MODEL = sourceOf('../../features/campus/gate-display.ts');
const HOOK = sourceOf('../../features/campus/use-gate.ts');
const TYPES = sourceOf('../../features/campus/types.ts');
const DISPLAY = sourceOf('../../features/campus/feed-display.ts');
const SOUND = sourceOf('../../features/campus/gate-sound.ts').replace(/\s+/g, ' ');
const SOUND_HOOK = sourceOf('../../features/campus/use-gate-sound.ts').replace(/\s+/g, ' ');
const ADMIN_PAGE = sourceOf('../admin/CampusMonitorPage.tsx');

/** Everything the kiosks add, which is what a forbidden word has to be absent from. */
const GATE_SOURCE = [PAGE, MODEL, SOUND, SOUND_HOOK, HOOK, TYPES, DISPLAY].join('\n');

describe('the kiosk is routed, guarded, and alone on the screen', () => {
  it('names exactly two addresses', () => {
    expect(MODEL).toContain("entrance: '/gate-display/entrance'");
    expect(MODEL).toContain("exit: '/gate-display/exit'");
  });

  it('answers those addresses before the office shell, behind the admin guard', () => {
    const branch = APP.slice(
      APP.indexOf('if (gate !== null)'),
      APP.indexOf('return (\n    <AppShell>'),
    );

    expect(branch).toContain('<GateScreen gate={gate} />');
    expect(APP).toMatch(
      new RegExp(
        `path=\\{GATE_PATH_BY_KEY\\[gate\\.key\\]\\}[\\s\\S]{0,140}<ProtectedRoute role="admin">\\s*<GateMonitorPage gate=\\{gate\\}`,
        'u',
      ),
    );
    // The decision is made on the pathname and the kiosk tree is returned from it, so the shell - and
    // everything it renders - is never mounted at a gate.
    expect(APP).toContain('const gate = gateFromPathname(pathname);');
    expect(branch).not.toContain('AppShell');
  });

  it('borrows none of the office chrome', () => {
    expect(SHELL).not.toContain('gate-display');
    for (const forbidden of [
      'AppShell',
      'NavLink',
      'NAV_BY_ROLE',
      'Sign out',
      'signOut',
      'useBadgeCounts',
      'Dashboard',
    ]) {
      expect(GATE_SOURCE, `the gate screen reached for ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('fills the viewport instead of a page column', () => {
    expect(PAGE).toContain('min-h-dvh');
    expect(PAGE).toContain('max-w-[1600px]');
  });

  it('leaves the office monitor about the whole building, as it was', () => {
    expect(ADMIN_PAGE).not.toContain('gate-display');
    expect(ADMIN_PAGE).not.toContain('use-gate');
    expect(ADMIN_PAGE).toContain('Campus monitoring');
  });
});

describe('the read each screen makes', () => {
  it('asks the shared feed for one direction and no more', () => {
    expect(HOOK).toContain(
      '`/api/v1/campus/events?direction=${gate.direction}&limit=${GATE_FEED_LIMIT}`',
    );
    expect(HOOK).toContain('export const GATE_FEED_LIMIT = 40;');
    // Reused rather than repeated: one poll rate for two screens watching the same rows.
    expect(HOOK).toContain("import { CAMPUS_POLL_INTERVAL_MS } from './use-campus';");
  });

  it('keeps asking with nobody watching, and recovers on its own', () => {
    expect(HOOK).toContain('refetchInterval: CAMPUS_POLL_INTERVAL_MS');
    expect(HOOK).toContain('refetchIntervalInBackground: true');
  });

  it('never carries a door’s credential and never posts a tap', () => {
    for (const forbidden of [
      'X-Device-Key',
      'X-Device-Id',
      'secretDigest',
      'campus/scans',
      'apiPost',
    ]) {
      expect(GATE_SOURCE, `the gate screen reached for ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('narrows the rows to its own door in the model, not in a panel', () => {
    expect(PAGE).toContain('selectGateEvents(feed.data?.items ?? [], gate)');
    expect(MODEL).toContain('rows.filter((row) => row.direction === gate.direction)');
    expect(MODEL).toContain('isGateReader(row.deviceName, gate)');
  });
});

describe('what the kiosk shows about the newest passage', () => {
  it('draws the name, the door, the time and the result at reading size', () => {
    expect(PAGE).toContain('tapHeadline(item)');
    expect(PAGE).toContain('{item.directionLabel}');
    expect(PAGE).toContain('{tapResultLabel(item)}');
    expect(PAGE).toContain('formatDateTime(item.occurredAt)');
    expect(PAGE).toContain('formatTapAge(item.occurredAt, nowMs)');
    expect(PAGE).toContain('tapDetails(item)');
    expect(PAGE).toContain('text-4xl leading-tight font-bold');
  });

  it('shows the plastic as well as the person', () => {
    expect(PAGE).toContain('Card {item.uidDisplay}');
  });

  /**
   * The requirement in its sharp form: a scan the gate did not record must not read as a passage.
   *
   * A panel is allowed one vocabulary word for the outcome and it comes from `tapResultLabel`, so the
   * screen cannot branch on `outcome` here and decide that a refusal of some new kind was an entry.
   */
  it('never decides for itself that a tap was accepted', () => {
    expect(PAGE).not.toContain('item.outcome');
    expect(MODEL).toContain("if (item.refusal === 'duplicate') return 'Not recorded';");
  });

  it('reuses the gate’s own refusal sentence instead of writing a second one', () => {
    expect(PAGE).toContain('{item.refusalMessage}');
    expect(DISPLAY).not.toContain('unknown_card');
  });

  it('lists the earlier passages of this door only, and says how many', () => {
    expect(PAGE).toContain('Recent passages');
    expect(PAGE).toContain('items.slice(1)');
    expect(PAGE).toContain('most recent taps at this door');
  });
});

describe('the photograph, and the states around it', () => {
  it('comes through the authorised bytes path and only for the newest tap', () => {
    expect(PAGE).toContain('useDocumentObjectUrl(path)');
    expect(PAGE).toContain('profilePhotoContentPath(item.photoStudentId)');
    expect(PAGE.split('useDocumentObjectUrl(').length - 1).toBe(1);
  });

  it('says there is no photo instead of drawing an empty frame', () => {
    expect(PAGE).toContain('>No photo<');
  });

  it('answers a gate with no taps yet', () => {
    expect(PAGE).toContain('No one has come through yet.');
    expect(PAGE).toContain('<WaitingGate gate={gate} />');
  });

  it('answers a link that died with rows already on screen', () => {
    expect(PAGE).toContain('gateLinkState({');
    expect(PAGE).toContain('<StaleNotice item={newest} gate={gate} nowMs={nowMs} />');
    expect(PAGE).toContain('Showing the last taps it reported');
    // A wall screen that stops polling is a lie by omission, so it also says why nothing new can arrive.
    expect(PAGE).toContain('isOfflineError(feed.error)');
  });

  it('answers a first read that never worked', () => {
    expect(PAGE).toContain('feed.isError && feed.data === undefined');
    expect(PAGE).toContain('This screen has no feed.');
    expect(PAGE).toContain(
      '<LoadingPanel label={`Connecting to the ${gate.title.toLowerCase()}.`}',
    );
  });
});

/**
 * The sound, and the four moments it has to keep quiet.
 *
 * The requirement is a list of negatives - not on a poll, not on a refresh, not on a load that already
 * has rows, not from the other door - and a negative is exactly what a source contract is good at: the
 * rule lives in one function whose silence is unit-tested, so what is pinned here is that the screen
 * *asks that function* and never improvises a tone of its own.
 */
describe('the sound the kiosk makes, and the switch that allows it', () => {
  it('takes the cue from the model and never invents one at the panel', () => {
    expect(PAGE).toContain("from '../../features/campus/use-gate-sound'");
    expect(SOUND).toContain("if (item.refusal === 'duplicate') return 'duplicate';");
    expect(SOUND).toContain(
      "if (item.outcome === 'accepted') return item.direction === 'in' ? 'entry' : 'exit';",
    );
    // The page owns no vocabulary about what a tap sounded like, so it cannot disagree with the word
    // it prints under it.
    expect(PAGE).not.toContain('tapCue');
    expect(PAGE).not.toContain("'entry'");
  });

  it('sounds only for the rows this screen shows', () => {
    expect(PAGE).toContain('const items = selectGateEvents(feed.data?.items ?? [], gate);');
    expect(PAGE).toContain('const sound = useGateSound(items);');
    // Handing the hook the raw feed would beep the other door's taps at this one.
    expect(PAGE).not.toContain('useGateSound(feed');
  });

  it('stays silent on the first feed and on a poll that brought nothing new', () => {
    expect(SOUND).toContain(
      'if (!memory.primed) return { cues: [], memory: { primed: true, heard: onScreen } };',
    );
    expect(SOUND).toContain('const fresh = rows.filter((row) => !known.has(row.id));');
  });

  /**
   * A refresh has to be silent, and the only way to guarantee that is to forget.
   *
   * An armed switch stored in `localStorage` would survive the reload into a browser that already
   * revoked its right to make a noise, and the screen would sit there looking on and staying quiet.
   */
  it('remembers nothing across a reload, so a refresh cannot replay the day', () => {
    expect(SOUND_HOOK).toContain('const memory = useRef<SoundMemory>(UNPRIMED);');
    for (const forbidden of ['localStorage', 'sessionStorage', 'indexedDB', 'cookie']) {
      expect(GATE_SOURCE, `the kiosk persisted its sound state in ${forbidden}`).not.toContain(
        forbidden,
      );
    }
  });

  it('offers one switch, and it is the only thing on the wall to click', () => {
    expect(PAGE).toContain('onClick={sound.toggle}');
    expect(PAGE).toContain('aria-pressed={sound.armed}');
    expect(PAGE).toContain('data-testid="gate-sound-switch"');
    expect(PAGE).toContain("{sound.armed ? 'Sound on' : 'Sound off'}");
    expect(PAGE.split('<button').length - 1).toBe(1);
  });

  it('opens the speaker inside the click, which is the only gesture it will get', () => {
    expect(SOUND_HOOK).toContain('const context = speaker.current ?? new AudioContext();');
    expect(SOUND_HOOK).toContain("if (context.state === 'suspended') void context.resume();");
    // Turning sound on is also the moment it proves itself, through the same scheduler a tap uses.
    expect(SOUND_HOOK).toContain("scheduleCue(context, 'entry');");
    expect(SOUND).toContain('export function scheduleCue(sink: ToneSink, cue: GateCue): void {');
  });

  it('stops making noise the moment the switch is thrown', () => {
    expect(SOUND_HOOK).toContain('if (!armed || context === null) return;');
    expect(SOUND_HOOK).toContain('if (armed) { setArmed(false); return; }');
    expect(PAGE).toContain('const sound = useGateSound(items);');
  });

  it('makes its tones from an oscillator, so there is no file to fetch and no box to wire', () => {
    expect(SOUND).toContain('createOscillator(): Oscillator;');
    for (const forbidden of [
      '.mp3',
      '.ogg',
      '.flac',
      'new Audio(',
      'decodeAudioData',
      'createBufferSource',
      '/api/v1',
      'navigator.vibrate',
    ]) {
      expect(`${SOUND}\n${SOUND_HOOK}`, `the sound reached for ${forbidden}`).not.toContain(
        forbidden,
      );
    }
    // The bare substring `.wav` lives inside `beep.wave`, so the extension needs a word boundary to be
    // a test at all rather than a failure waiting to be deleted.
    expect(`${SOUND}\n${SOUND_HOOK}`).not.toMatch(/\.wav\b/u);
  });

  it('leaves the feed, the layout and the gate itself exactly as they were', () => {
    expect(HOOK).toContain('const GATE_FEED_LIMIT = 40;');
    expect(PAGE).toContain('min-h-dvh');
    expect(PAGE).toContain('<SoundToggle sound={sound} gate={gate} />');
    expect(PAGE).toContain('<LatestPassage item={newest} nowMs={nowMs} />');
    // The sound reads the feed the screen already renders; it asks for nothing of its own.
    expect(SOUND_HOOK).not.toContain('useQuery');
    expect(ADMIN_PAGE).not.toContain('use-gate-sound');
  });
});
