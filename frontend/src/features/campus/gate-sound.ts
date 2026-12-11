import type { WireCampusEventItem } from './types';

/**
 * What a tap sounds like, and which taps deserve a sound at all.
 *
 * A kiosk at a door is read from four metres away and heard from across a corridor: the person walking
 * up to the reader is looking at their phone, not at the wall. Four sounds cover what they can be told,
 * and they are built the way the reader's own lamps are built - one state, one unmistakable shape - so
 * a confirmation and a refusal cannot be confused with the back of a head turned toward the door.
 *
 * The tones come from the laptop's speaker through the Web Audio API, which means a frequency and a
 * duration rather than a file: nothing to download, nothing to host, nothing that can 404 on a school
 * network. The whole vocabulary lives in `CUE_BEEPS` below, and every one of its entries is a stroke on
 * one oscillator, so the only knobs are pitch, waveform, when it starts and how long it sounds.
 *
 * Nothing here reaches a backend, and nothing here decides what a tap *was*: `tapCue` reads the same
 * `outcome` / `refusal` / `direction` the panel already renders, so a sound can never disagree with the
 * word on the screen.
 */

export type GateCue = 'entry' | 'exit' | 'refusal' | 'duplicate';

/**
 * The cue for a row, from the server's own words and nothing else.
 *
 * `duplicate` is tested before `outcome` for the same reason `tapResultLabel` tests it first: it is the
 * one answer the gate gives without keeping a row, and if a row carrying it ever reached a feed it must
 * not sound like a passage. Today no such row is written, so this cue waits for a backend that changes
 * its mind rather than pretending the screen can see a swallowed tap.
 */
export function tapCue(item: WireCampusEventItem): GateCue {
  if (item.refusal === 'duplicate') return 'duplicate';
  if (item.outcome === 'accepted') return item.direction === 'in' ? 'entry' : 'exit';

  return 'refusal';
}

export type ToneWave = 'sine' | 'triangle' | 'square' | 'sawtooth';

/** One stroke of one oscillator, measured from the moment its cue starts. */
export type Beep = {
  readonly hz: number;
  readonly atMs: number;
  readonly ms: number;
  readonly wave: ToneWave;
};

/**
 * The four sounds, as data.
 *
 * Two acceptances have to be told apart with the back of a head turned, so they differ in pitch *and*
 * length rather than in one of them: an entrance is a bright, short tick, an exit is one note lower and
 * held long enough to feel like a different gesture. A refusal is a descending pair on a square wave -
 * the shape that reads as a buzzer on a laptop speaker - and it is the longest cue here on purpose,
 * because it is the one a person at the door has to react to. A duplicate is the same pitch twice,
 * quickly, which is the sound of "I heard you the first time".
 */
export const CUE_BEEPS: Record<GateCue, readonly Beep[]> = {
  entry: [{ hz: 880, atMs: 0, ms: 120, wave: 'sine' }],
  exit: [{ hz: 523.25, atMs: 0, ms: 260, wave: 'sine' }],
  refusal: [
    { hz: 392, atMs: 0, ms: 170, wave: 'square' },
    { hz: 261.63, atMs: 210, ms: 320, wave: 'square' },
  ],
  duplicate: [
    { hz: 659.25, atMs: 0, ms: 70, wave: 'triangle' },
    { hz: 659.25, atMs: 140, ms: 70, wave: 'triangle' },
  ],
};

/** How loud a tone is allowed to get: loud enough for a corridor, quiet enough to leave on all day. */
export const PEAK_GAIN = 0.16;

/**
 * The part of the Web Audio API this module touches, spelled as a shape so a test can hand it a recorder.
 *
 * `connect` takes `unknown` rather than the node types it is called with, because the real browser
 * signatures want their own `AudioNode` classes and a `ToneSink` has to be satisfiable by both an
 * `AudioContext` and an object built in a test.
 */
type Ramp = {
  setValueAtTime(value: number, atSeconds: number): void;
  linearRampToValueAtTime(value: number, atSeconds: number): void;
};

type Oscillator = {
  type: string;
  readonly frequency: Ramp;
  connect(target: unknown): unknown;
  start(atSeconds: number): void;
  stop(atSeconds: number): void;
};

type Gain = {
  readonly gain: Ramp;
  connect(target: unknown): unknown;
};

export type ToneSink = {
  readonly currentTime: number;
  readonly destination: unknown;
  createOscillator(): Oscillator;
  createGain(): Gain;
};

/**
 * Play one cue on a context, right now.
 *
 * Every stroke is scheduled against `currentTime` rather than started on the spot, which is what lets a
 * refusal's two tones land in the right order without a timer that could be delayed by a busy poll. Each
 * one opens and closes its own oscillator, so a cue that finished cannot keep a voice alive.
 */
export function scheduleCue(sink: ToneSink, cue: GateCue): void {
  for (const beep of CUE_BEEPS[cue]) {
    const at = sink.currentTime + beep.atMs / 1000;
    const until = at + beep.ms / 1000;
    // A gain that jumps straight to its peak is a click out of a speaker, so both edges are ramped -
    // and the ramp is capped at a third of the tone so the shortest beep never crosses its own tail.
    const edge = Math.min(0.012, beep.ms / 3000);
    const oscillator = sink.createOscillator();
    const envelope = sink.createGain();

    oscillator.type = beep.wave;
    oscillator.frequency.setValueAtTime(beep.hz, at);
    envelope.gain.setValueAtTime(0, at);
    envelope.gain.linearRampToValueAtTime(PEAK_GAIN, at + edge);
    envelope.gain.setValueAtTime(PEAK_GAIN, until - edge);
    envelope.gain.linearRampToValueAtTime(0, until);

    oscillator.connect(envelope);
    envelope.connect(sink.destination);
    oscillator.start(at);
    oscillator.stop(until + 0.01);
  }
}

/** What the screen has already made a sound about. */
export type SoundMemory = {
  /** False until the first feed has landed, which is the difference between a new tap and a refresh. */
  readonly primed: boolean;
  readonly heard: readonly string[];
};

export const UNPRIMED: SoundMemory = { primed: false, heard: [] };

export type CuePlan = {
  readonly cues: readonly GateCue[];
  readonly memory: SoundMemory;
};

/**
 * Which rows are news, and what they sound like.
 *
 * The screen is polled every few seconds and every poll hands back the same newest rows, so "new" cannot
 * mean "on screen" - it means "not in the last poll's list". Two rules do the whole job:
 *
 * - **the first feed is remembered, never played.** A refresh, a reboot at 6am, a backend restart: the
 *   rows already there happened before anybody was watching this particular load, and a screen that
 *   chirps forty times as it fills in has told the corridor nothing. Same for turning sound on mid-day.
 * - **the memory is the list on screen.** A row that leaves the last forty cannot come back - the feed is
 *   the newest taps - so nothing is forgotten that could ever need to be recalled, and the memory stays
 *   bounded without a window of its own to get wrong.
 *
 * Cues come out oldest first: when two students pass between two polls, the corridor heard them in that
 * order and the speaker should too.
 */
export function planGateCues(rows: readonly WireCampusEventItem[], memory: SoundMemory): CuePlan {
  const onScreen = rows.map((row) => row.id);

  if (!memory.primed) return { cues: [], memory: { primed: true, heard: onScreen } };

  const known = new Set(memory.heard);
  const fresh = rows.filter((row) => !known.has(row.id));

  return { cues: fresh.map(tapCue).reverse(), memory: { primed: true, heard: onScreen } };
}
