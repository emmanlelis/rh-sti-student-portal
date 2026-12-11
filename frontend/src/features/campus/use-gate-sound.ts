import { useCallback, useEffect, useRef, useState } from 'react';

import { planGateCues, scheduleCue, UNPRIMED, type SoundMemory } from './gate-sound';
import type { WireCampusEventItem } from './types';

/**
 * The kiosk's voice: one armed switch, one set of tones, one laptop speaker.
 *
 * A browser will not let a page make a sound until a person has touched it, and a wall display is
 * nobody's finger. So the switch starts off, and turning it on is the gesture - which is also the moment
 * the screen proves itself, because the click plays a tone through the same path a tap will use. That is
 * the honest order of things: silence until somebody at the keyboard says otherwise, then a beep they
 * can hear arriving.
 *
 * The state deliberately does not outlive the page. A stored "sound on" would survive a reboot into a
 * browser that has already forgotten the gesture, and the screen would look armed while making no sound
 * at all - the worst of both, because nobody would think to click it. Two doors, two mounts, two
 * switches: the exit's beeps are the exit's business.
 *
 * `rows` is the screen's own list, already narrowed by `selectGateEvents`, so a tap at the other door
 * is not merely quiet here - it is not in the array.
 */
export function useGateSound(rows: readonly WireCampusEventItem[]) {
  const [armed, setArmed] = useState(false);
  const speaker = useRef<AudioContext | null>(null);
  const memory = useRef<SoundMemory>(UNPRIMED);

  // Runs on every render whose rows changed identity, which is every poll and then some. That is the
  // cheap direction: planGateCues answers "nothing new" with no cues, so a poll cannot stutter.
  useEffect(() => {
    const context = speaker.current;
    if (!armed || context === null) return;

    const plan = planGateCues(rows, memory.current);
    memory.current = plan.memory;
    for (const cue of plan.cues) scheduleCue(context, cue);
  }, [armed, rows]);

  useEffect(
    () => () => {
      const context = speaker.current;
      speaker.current = null;
      if (context !== null) void context.close();
    },
    [],
  );

  const toggle = useCallback(() => {
    if (armed) {
      setArmed(false);
      return;
    }

    const context = speaker.current ?? new AudioContext();
    speaker.current = context;
    if (context.state === 'suspended') void context.resume();

    // The confirmation the switch itself deserves: the same scheduler, at the same volume, so what the
    // operator hears on the click is what a student's tap will sound like at this door.
    scheduleCue(context, 'entry');
    setArmed(true);
  }, [armed]);

  return { armed, toggle };
}
