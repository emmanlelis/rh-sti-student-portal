import { describe, expect, it } from 'vitest';

import {
  CUE_BEEPS,
  PEAK_GAIN,
  UNPRIMED,
  planGateCues,
  scheduleCue,
  tapCue,
  type SoundMemory,
  type ToneSink,
} from './gate-sound';
import type { WireCampusEventItem } from './types';

/**
 * The kiosk's voice, tested as data.
 *
 * Four requirements hide in this file and each gets a test written so the wrong choice fails it: an
 * entrance and an exit must not share a sound, a refusal must not be mistakable for a confirmation, a
 * sound must follow a *new* row rather than a fresh poll, and the tones must be built from an oscillator
 * instead of a file. Nothing here needs a browser - `scheduleCue` is handed a recorder, so the pitches,
 * the order and the envelope are asserted rather than listened for.
 */

function event(overrides: Partial<WireCampusEventItem> = {}): WireCampusEventItem {
  return {
    id: 'e-1',
    occurredAt: new Date('2026-11-29T01:00:00.000Z').toISOString(),
    direction: 'in',
    directionLabel: 'IN',
    outcome: 'accepted',
    refusal: null,
    refusalMessage: null,
    uidDisplay: '04-A2-1F-33',
    deviceName: 'Entrance',
    deviceLocation: 'Main door',
    holderKind: 'student',
    holderLabel: 'Student',
    holderName: 'Juan Dela Cruz',
    studentNumber: '2024-0142',
    host: null,
    purpose: null,
    hasPhotograph: true,
    photoStudentId: 's-1',
    ...overrides,
  };
}

const entered = event({ id: 'in-1' });
const left = event({
  id: 'out-1',
  direction: 'out',
  directionLabel: 'OUT',
  deviceName: 'Exit',
});
const refused = event({
  id: 'no-1',
  outcome: 'rejected',
  refusal: 'unknown_card',
  refusalMessage: 'This card is not in the register.',
});
const swallowed = event({ id: 'dup-1', outcome: 'rejected', refusal: 'duplicate' });

describe('which sound a tap earns', () => {
  it('answers a card that came in', () => {
    expect(tapCue(entered)).toBe('entry');
  });

  it('answers a card that went out with a different sound', () => {
    expect(tapCue(left)).toBe('exit');
    expect(tapCue(left)).not.toBe(tapCue(entered));
  });

  it('answers a card the gate turned away', () => {
    expect(tapCue(refused)).toBe('refusal');
  });

  /**
   * The cue a kiosk cannot yet hear.
   *
   * A swallowed repeat tap is answered by the gate and written nowhere, so no feed row carries it and
   * this branch never fires today. It is pinned anyway because the mapping is the screen's answer to
   * "what did this row mean", and a backend that starts recording duplicates should find the kiosk
   * already calling it by the right sound - not beeping a passage.
   */
  it('never sounds a swallowed repeat tap as a passage', () => {
    expect(tapCue(swallowed)).toBe('duplicate');
  });
});

describe('the four sounds are four different sounds', () => {
  /** The whole of a cue, as the speaker would receive it. */
  function signature(cue: keyof typeof CUE_BEEPS): string {
    return CUE_BEEPS[cue]
      .map((beep) => `${beep.hz}/${beep.wave}/${beep.atMs}/${beep.ms}`)
      .join(' + ');
  }

  function totalMs(cue: keyof typeof CUE_BEEPS): number {
    return CUE_BEEPS[cue].reduce((last, beep) => Math.max(last, beep.atMs + beep.ms), 0);
  }

  it('gives every state its own shape', () => {
    const cues = Object.keys(CUE_BEEPS) as (keyof typeof CUE_BEEPS)[];

    expect(new Set(cues.map(signature)).size).toBe(cues.length);
  });

  it('confirms an entry and an exit with one stroke each, at different pitches', () => {
    expect(CUE_BEEPS.entry).toHaveLength(1);
    expect(CUE_BEEPS.exit).toHaveLength(1);
    expect(CUE_BEEPS.entry[0]?.hz).toBeGreaterThan(CUE_BEEPS.exit[0]!.hz);
    // A pitch alone is a subtle difference at the back of a corridor, so the length differs too.
    expect(CUE_BEEPS.entry[0]!.ms).not.toBe(CUE_BEEPS.exit[0]!.ms);
  });

  it('beeps twice for a duplicate, and both are short', () => {
    const [first, second] = CUE_BEEPS.duplicate;

    expect(CUE_BEEPS.duplicate).toHaveLength(2);
    expect(first?.hz).toBe(second?.hz);
    expect(first?.atMs).toBe(0);
    expect(second!.atMs).toBeGreaterThan(first!.ms);
    expect(totalMs('duplicate')).toBeLessThan(300);
  });

  /**
   * The warning has to be the one nobody mistakes for good news.
   *
   * Descending pitch on a square wave, and longer than any confirmation: the corridor's ear reads a
   * fall as a problem, and a refusal that was shorter than a beep would be a bug nobody could unhear.
   */
  it('makes the refusal the longest and the lowest of them', () => {
    const [first, second] = CUE_BEEPS.refusal;

    expect(first!.hz).toBeGreaterThan(second!.hz);
    expect(second!.atMs).toBeGreaterThan(first!.ms);
    expect(totalMs('refusal')).toBeGreaterThan(totalMs('entry'));
    expect(totalMs('refusal')).toBeGreaterThan(totalMs('exit'));
    expect(totalMs('refusal')).toBeGreaterThan(totalMs('duplicate'));
  });
});

describe('which rows are news', () => {
  const primed = (rows: readonly WireCampusEventItem[]): SoundMemory =>
    planGateCues(rows, UNPRIMED).memory;

  it('says nothing while the first feed fills in', () => {
    const plan = planGateCues([entered, left, refused], UNPRIMED);

    expect(plan.cues).toEqual([]);
    expect(plan.memory.primed).toBe(true);
  });

  it('says nothing again on a poll that brought no new tap', () => {
    const rows = [entered, left];

    expect(planGateCues(rows, primed(rows)).cues).toEqual([]);
  });

  it('says nothing on an empty screen, primed or not', () => {
    expect(planGateCues([], UNPRIMED).cues).toEqual([]);
    expect(planGateCues([], primed([])).cues).toEqual([]);
  });

  it('sounds once for a tap that was not on screen a moment ago', () => {
    const before = [left, refused];
    const refusedLate = event({ id: 'no-2', outcome: 'rejected', refusal: 'card_lost' });

    expect(planGateCues([entered, ...before], primed(before)).cues).toEqual(['entry']);
    expect(planGateCues([refusedLate, ...before], primed(before)).cues).toEqual(['refusal']);
  });

  /**
   * Oldest first, because that is the order the corridor heard them.
   *
   * Two students can pass between two four-second polls, and the feed lists them newest first. Beeping
   * the second one before the first would tell anybody listening with their back turned the wrong story.
   */
  it('keeps the order of two taps that arrived between polls', () => {
    const earlier = event({ id: 'a' });
    const middle = event({
      id: 'b',
      direction: 'out',
      directionLabel: 'OUT',
      deviceName: 'Exit',
    });
    const later = event({
      id: 'c',
      outcome: 'rejected',
      refusal: 'card_lost',
    });

    const plan = planGateCues([later, middle, earlier], primed([earlier]));

    expect(plan.cues).toEqual(['exit', 'refusal']);
  });

  it('remembers the screen, not an ever-growing list', () => {
    const rows = [entered, left, refused];

    expect(primed(rows).heard).toEqual(['in-1', 'out-1', 'no-1']);
    // A row that leaves the last forty never returns, so the visible ids are the whole memory and it
    // stays this size however many days the kiosk runs.
    expect(primed(rows).heard).toHaveLength(rows.length);
  });

  it('does not forget a tap that stayed, and does not remember one that left', () => {
    const first = [entered, left];
    const second = [refused, entered];

    const afterFirst = planGateCues(first, UNPRIMED);
    const afterSecond = planGateCues(second, afterFirst.memory);

    expect(afterSecond.cues).toEqual(['refusal']);
    expect(afterSecond.memory.heard).toEqual(['no-1', 'in-1']);
  });
});

describe('the tones the speaker is told to make', () => {
  type Stroke = {
    hz: number;
    wave: string;
    start: number;
    stop: number;
    points: [number, number][];
  };

  /** Everything `scheduleCue` does to an audio context, recorded instead of heard. */
  function recorder(currentTime: number) {
    const strokes: Stroke[] = [];
    let latest: Stroke | null = null;

    const sink: ToneSink = {
      currentTime,
      destination: {},
      createOscillator() {
        const stroke: Stroke = { hz: 0, wave: '', start: 0, stop: 0, points: [] };

        strokes.push(stroke);
        latest = stroke;

        return {
          // The wave reaches the stroke through the assignment `scheduleCue` makes, not through a
          // field it is handed, so a wave the code forgot to set reads as '' here and fails the test.
          get type() {
            return stroke.wave;
          },
          set type(value: string) {
            stroke.wave = value;
          },
          frequency: {
            setValueAtTime: (hz) => {
              stroke.hz = hz;
            },
            linearRampToValueAtTime: (hz) => {
              stroke.hz = hz;
            },
          },
          connect: () => undefined,
          start: (at) => {
            stroke.start = at;
          },
          stop: (at) => {
            stroke.stop = at;
          },
        };
      },
      createGain() {
        const stroke = latest;

        return {
          gain: {
            setValueAtTime: (value, at) => stroke?.points.push([value, at]),
            linearRampToValueAtTime: (value, at) => stroke?.points.push([value, at]),
          },
          connect: () => undefined,
        };
      },
    };

    return { sink, strokes };
  }

  it('plays the entry as one sine stroke from now', () => {
    const { sink, strokes } = recorder(12.5);

    scheduleCue(sink, 'entry');

    expect(strokes).toHaveLength(1);
    expect(strokes[0]?.wave).toBe('sine');
    expect(strokes[0]?.hz).toBe(880);
    expect(strokes[0]?.start).toBeCloseTo(12.5, 6);
    expect(strokes[0]!.stop).toBeGreaterThan(strokes[0]!.start);
  });

  it('plays the exit at a pitch nobody could confuse with the entry', () => {
    const entry = recorder(0);
    const exit = recorder(0);

    scheduleCue(entry.sink, 'entry');
    scheduleCue(exit.sink, 'exit');

    expect(exit.strokes[0]?.hz).not.toBe(entry.strokes[0]?.hz);
    expect(exit.strokes[0]?.start).toBe(entry.strokes[0]?.start);
    expect(exit.strokes[0]!.stop).toBeGreaterThan(entry.strokes[0]!.stop);
  });

  it('lays the refusal out as a fall, the second tone after the first has stopped', () => {
    const { sink, strokes } = recorder(3);

    scheduleCue(sink, 'refusal');

    expect(strokes).toHaveLength(2);
    expect(strokes[0]!.hz).toBeGreaterThan(strokes[1]!.hz);
    expect(strokes[1]!.start).toBeGreaterThan(strokes[0]!.stop);
    expect(strokes.map((stroke) => stroke.wave)).toEqual(['square', 'square']);
  });

  it('spaced the duplicate as two same-pitch ticks', () => {
    const { sink, strokes } = recorder(0);

    scheduleCue(sink, 'duplicate');

    expect(strokes).toHaveLength(2);
    expect(strokes[0]?.hz).toBe(strokes[1]?.hz);
    expect(strokes[1]!.start).toBeGreaterThan(strokes[0]!.stop);
    expect(strokes.every((stroke) => stroke.wave === 'triangle')).toBe(true);
  });

  /**
   * A tone that never ends is the worst way to fail here.
   *
   * The wall runs unattended, so every stroke has to be opened and closed, and it has to start and end
   * at silence rather than at a level - a gain that jumps is a click out of a laptop speaker.
   */
  it('closes every stroke it opens, at a level a corridor can live with', () => {
    const { sink, strokes } = recorder(7);

    for (const cue of ['entry', 'exit', 'refusal', 'duplicate'] as const) scheduleCue(sink, cue);

    expect(strokes).toHaveLength(6);
    for (const stroke of strokes) {
      expect(stroke.stop).toBeGreaterThan(stroke.start);
      expect(stroke.points[0]?.[0]).toBe(0);
      expect(stroke.points.at(-1)?.[0]).toBe(0);
      for (const [value] of stroke.points) {
        expect(value).toBeLessThanOrEqual(PEAK_GAIN);
      }
    }
  });

  it('schedules from the context clock rather than its own', () => {
    const early = recorder(0);
    const late = recorder(100);

    scheduleCue(early.sink, 'entry');
    scheduleCue(late.sink, 'entry');

    expect(late.strokes[0]?.start).toBeCloseTo(100, 6);
    expect(late.strokes[0]?.hz).toBe(early.strokes[0]?.hz);
  });
});
