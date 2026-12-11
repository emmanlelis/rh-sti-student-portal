import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CARD_FRAMING,
  FRAMING_PAN_STEP,
  FRAMING_ZOOM_STEP,
  MAX_FRAMING_PAN,
  MAX_FRAMING_ZOOM,
  MIN_FRAMING_ZOOM,
  cardFramingTransform,
  clampCardFraming,
  isCardFraming,
  isDefaultCardFraming,
  maxPanForZoom,
} from '../src/card-framing.js';

/**
 * Where the desk is allowed to put a picture inside its box on the card.
 *
 * Nothing downstream can notice a bad framing: the preview and the printout both apply the same
 * transform, so a pan that carries the photograph off its frame looks correct on screen and prints
 * a blank corner on plastic - after the card is cut. These tests are the only place the two rules
 * that prevent that are written down as arithmetic: how far a picture may slide at a given zoom,
 * and how far the zoom itself may go.
 */

describe('the default framing', () => {
  it('is no change at all', () => {
    expect(DEFAULT_CARD_FRAMING).toEqual({ zoom: 1, offsetX: 0, offsetY: 0 });
    expect(isDefaultCardFraming(DEFAULT_CARD_FRAMING)).toBe(true);
    expect(cardFramingTransform(DEFAULT_CARD_FRAMING)).toBe('translate(0%, 0%) scale(1)');
  });

  it('survives clamping for either picture', () => {
    expect(clampCardFraming(DEFAULT_CARD_FRAMING, 'cover')).toEqual(DEFAULT_CARD_FRAMING);
    expect(clampCardFraming(DEFAULT_CARD_FRAMING, 'contain')).toEqual(DEFAULT_CARD_FRAMING);
  });

  it('is the only framing with nothing to save', () => {
    expect(isDefaultCardFraming({ zoom: 1.05, offsetX: 0, offsetY: 0 })).toBe(false);
    expect(isDefaultCardFraming({ zoom: 1, offsetX: 0, offsetY: 0.01 })).toBe(false);
  });
});

describe('how far a photograph may slide', () => {
  it('is nowhere at all at 1x, because a cover picture has no slack', () => {
    // The one case that used to print a bare corner: at the natural size the photograph exactly
    // fills the shorter axis of its box, so any shift at all is a shift into nothing.
    expect(maxPanForZoom(1, 'cover')).toBe(0);
    expect(clampCardFraming({ zoom: 1, offsetX: 0.4, offsetY: -0.25 }, 'cover')).toEqual(
      DEFAULT_CARD_FRAMING,
    );
  });

  it('grows with the zoom, and only as far as the enlarged picture still covers the box', () => {
    // Half of the growth, because the slack is split between the two sides of the frame.
    expect(maxPanForZoom(2, 'cover')).toBe(0.5);
    expect(maxPanForZoom(3, 'cover')).toBe(1);
    expect(maxPanForZoom(MAX_FRAMING_ZOOM, 'cover')).toBe(MAX_FRAMING_PAN);
  });

  it('rounds the slack down, never up, when the step lands between two stored values', () => {
    // 1.05x leaves 0.025 of a box. A pan stored at 0.03 would be past that and print a sliver of
    // bare card, so the usable bound is the step below: the frame is allowed to be tight.
    expect(maxPanForZoom(1.05, 'cover')).toBe(0.02);
    expect(maxPanForZoom(3.35, 'cover')).toBe(1.17);
  });

  it('gives a stepped zoom the whole slack its zoom bought', () => {
    // 1.2x is a third slider stop and its slack is exactly 0.10. Binary floats make `(1.2 - 1) / 2`
    // a hair *under* a tenth, and a floor on that float gives 0.09 - a bound the database's exact
    // `numeric` does not impose, so the desk would be stopped short of where the card still prints.
    expect(maxPanForZoom(1.2, 'cover')).toBe(0.1);
    expect(clampCardFraming({ zoom: 1.2, offsetX: 0.1, offsetY: -0.1 }, 'cover')).toEqual({
      zoom: 1.2,
      offsetX: 0.1,
      offsetY: -0.1,
    });
  });

  it('is, at every slider stop, the widest two-decimal pan the card can print', () => {
    // The inequality `id_records_photo_framing_whole` stores, evaluated on the same two-decimal grid
    // the columns use: the bound must satisfy it, and the next pan step above must not. A bound eroded
    // by float rounding - or slackened by rounding up - fails one half of this pair.
    for (let zoom = MIN_FRAMING_ZOOM; zoom <= MAX_FRAMING_ZOOM; zoom += FRAMING_ZOOM_STEP) {
      const bound = maxPanForZoom(zoom, 'cover');
      const slack = (Math.round(zoom * 100) - 100) / 200;

      expect(bound).toBeLessThanOrEqual(slack);
      expect(bound + FRAMING_PAN_STEP).toBeGreaterThan(slack);
    }
  });

  it('never exceeds what the columns hold', () => {
    // The migration checks |offset| <= 1.50. That ceiling is the slack at the largest zoom, so it
    // has to stay true for every zoom the slider can reach - or the desk gets a constraint error.
    for (let zoom = MIN_FRAMING_ZOOM; zoom <= MAX_FRAMING_ZOOM; zoom += FRAMING_ZOOM_STEP) {
      expect(maxPanForZoom(zoom, 'cover')).toBeLessThanOrEqual(MAX_FRAMING_PAN);
    }
    expect(MAX_FRAMING_PAN).toBe((MAX_FRAMING_ZOOM - 1) / 2);
  });

  it('spells a pan it gave up as zero, not as minus zero', () => {
    // At 1x the whole pan is past the slack, so both axes come back as nothing - and a card whose
    // framing says `-0` does not compare equal to one that says `0`, which is the test the save
    // button uses to decide that there is nothing left to store.
    const clamped = clampCardFraming({ zoom: 1, offsetX: -0.25, offsetY: -0.4 }, 'cover');
    expect(Object.is(clamped.offsetX, 0)).toBe(true);
    expect(Object.is(clamped.offsetY, 0)).toBe(true);
    expect(clampCardFraming({ zoom: 1, offsetX: -0.001, offsetY: 0 }, 'contain')).toEqual(
      DEFAULT_CARD_FRAMING,
    );
  });
});

describe('how far a signature may slide', () => {
  it('has margin to spend, because the picture is letterboxed rather than cropped', () => {
    // The signature prints whole inside its strip, so the empty space beside it belongs to the
    // desk too: pushing it is how a signature that drifts left on the pad is centred on the card.
    expect(maxPanForZoom(1, 'contain')).toBe(0.5);
    expect(maxPanForZoom(MAX_FRAMING_ZOOM, 'contain')).toBe(0.5);
    expect(clampCardFraming({ zoom: 1, offsetX: 0.9, offsetY: -0.5 }, 'contain')).toEqual({
      zoom: 1,
      offsetX: 0.5,
      offsetY: -0.5,
    });
  });

  it('is still bounded, so a signature can be pushed out of the card and lost', () => {
    const pushed = clampCardFraming({ zoom: 1, offsetX: 40, offsetY: -40 }, 'contain');
    expect(pushed).toEqual({ zoom: 1, offsetX: 0.5, offsetY: -0.5 });
    expect(cardFramingTransform(pushed)).toBe('translate(50%, -50%) scale(1)');
  });
});

describe('the zoom', () => {
  it('stays between the natural size and four times it', () => {
    expect(clampCardFraming({ zoom: 0.1, offsetX: 0, offsetY: 0 }, 'cover').zoom).toBe(1);
    expect(clampCardFraming({ zoom: 99, offsetX: 0, offsetY: 0 }, 'cover').zoom).toBe(4);
    expect(clampCardFraming({ zoom: 2.5, offsetX: 0, offsetY: 0 }, 'cover').zoom).toBe(2.5);
  });

  it('carries the pan with it when it is pulled back down', () => {
    // Drag a face to the corner at 4x, then reduce the zoom: the framing the desk was happy with is
    // now past the slack, so the clamp has to give up the pan rather than the card give up a corner.
    const zoomedOut = clampCardFraming({ zoom: 2, offsetX: 1.5, offsetY: -1.5 }, 'cover');
    expect(zoomedOut).toEqual({ zoom: 2, offsetX: 0.5, offsetY: -0.5 });
  });

  it('is kept to the steps the slider moves in', () => {
    expect(clampCardFraming({ zoom: 1.333, offsetX: 0.266, offsetY: -0.999 }, 'contain')).toEqual({
      zoom: 1.33,
      offsetX: 0.27,
      offsetY: -0.5,
    });
  });
});

describe('a clamped framing', () => {
  it('leaves a photograph that cannot show a blank corner', () => {
    // The invariant the whole feature rests on, checked at every zoom the slider reaches, with the
    // pan asked for far beyond what is possible on both axes and in both directions.
    for (let zoom = MIN_FRAMING_ZOOM; zoom <= MAX_FRAMING_ZOOM; zoom += FRAMING_ZOOM_STEP) {
      const clamped = clampCardFraming({ zoom, offsetX: 9, offsetY: -9 }, 'cover');
      // In hundredths, because `(1.2 - 1) / 2` on the floats is a hair *under* a tenth and this loop
      // then fails on a pan the database's exact `numeric` allows. The CHECK computes the decimal.
      const slack = (Math.round(clamped.zoom * 100) - 100) / 200;
      expect(Math.abs(clamped.offsetX)).toBeLessThanOrEqual(slack);
      expect(Math.abs(clamped.offsetY)).toBeLessThanOrEqual(slack);
    }
  });

  it('is stable under a second clamp', () => {
    // The desk clamps while dragging and the API clamps again before storing. A value that moved on
    // the second pass would make the saved framing disagree with the preview that was accepted.
    const asked = { zoom: 3.7, offsetX: -2.4, offsetY: 0.13 };
    const once = clampCardFraming(asked, 'cover');
    expect(clampCardFraming(once, 'cover')).toEqual(once);
    const onceContain = clampCardFraming(asked, 'contain');
    expect(clampCardFraming(onceContain, 'contain')).toEqual(onceContain);
  });

  it('holds to two decimal places, which is what the columns store', () => {
    for (const fit of ['cover', 'contain'] as const) {
      const framing = clampCardFraming({ zoom: 2.345, offsetX: 0.678, offsetY: -0.901 }, fit);
      for (const value of [framing.zoom, framing.offsetX, framing.offsetY]) {
        expect(Math.round(value * 100)).toBeCloseTo(value * 100, 10);
      }
    }
  });
});

describe('what the API will accept as a framing', () => {
  it('takes the shape, and only the shape, the card can print', () => {
    expect(isCardFraming(DEFAULT_CARD_FRAMING)).toBe(true);
    expect(isCardFraming({ zoom: 4, offsetX: MAX_FRAMING_PAN, offsetY: -MAX_FRAMING_PAN })).toBe(
      true,
    );
  });

  it('refuses a number that is not a number', () => {
    for (const value of [
      null,
      undefined,
      '1',
      1,
      [],
      {},
      { zoom: 1, offsetX: 0 },
      { zoom: 1, offsetX: 0, offsetY: null },
      { zoom: Number.NaN, offsetX: 0, offsetY: 0 },
      { zoom: Number.POSITIVE_INFINITY, offsetX: 0, offsetY: 0 },
      { zoom: 1, offsetX: Number.NaN, offsetY: 0 },
    ]) {
      expect(isCardFraming(value)).toBe(false);
    }
  });

  it('refuses a value outside the columns', () => {
    // Clamping is the desk's job, where a drag has an obvious nearest answer. On the wire an
    // out-of-range number is a bug or an attack, and the honest reply is no.
    for (const value of [
      { zoom: 0.99, offsetX: 0, offsetY: 0 },
      { zoom: 4.01, offsetX: 0, offsetY: 0 },
      { zoom: 1, offsetX: MAX_FRAMING_PAN + 0.01, offsetY: 0 },
      { zoom: 1, offsetX: 0, offsetY: -(MAX_FRAMING_PAN + 0.01) },
    ]) {
      expect(isCardFraming(value)).toBe(false);
    }
  });

  it('does not judge the pan against the zoom', () => {
    // The slack belongs to which picture is being framed, and a request says only that it wants a
    // framing. The store clamps per target; the check is the outer wall.
    expect(isCardFraming({ zoom: 1, offsetX: 1.5, offsetY: 0 })).toBe(true);
  });
});

describe('the transform the card applies', () => {
  it('is a percentage of the box and a bare zoom multiple', () => {
    expect(cardFramingTransform({ zoom: 1.4, offsetX: -0.29, offsetY: 0.07 })).toBe(
      'translate(-29%, 7%) scale(1.4)',
    );
    expect(cardFramingTransform({ zoom: 2, offsetX: -1, offsetY: 1 })).toBe(
      'translate(-100%, 100%) scale(2)',
    );
  });

  it('does not leak the rounding of binary fractions into the string', () => {
    // 0.29 of a box is 28.999999999999996 per cent. A style that changes between two identical
    // framings is a style that breaks the equality the save button is disabled on.
    for (const offset of [-0.29, -0.07, 0.03, 0.21, 0.49]) {
      expect(cardFramingTransform({ zoom: 1, offsetX: offset, offsetY: 0 })).toBe(
        `translate(${Math.round(offset * 100)}%, 0%) scale(1)`,
      );
    }
  });

  it('is what the pan bound is measured in', () => {
    // Half a box at 3x is the same 1.5 that the columns bound - the numbers in the model are the
    // numbers on screen, so a slider reading is something the desk can reason about.
    expect(cardFramingTransform({ zoom: 3, offsetX: 1.5, offsetY: 0 })).toBe(
      'translate(150%, 0%) scale(3)',
    );
  });
});

describe('the steps the desk moves in', () => {
  it('are values the model stores unchanged', () => {
    // A slider stop the model rounds is a framing that differs from the one on screen, and a save
    // button that never settles on "nothing changed". Every handle position has to survive the
    // clamp untouched.
    for (let stop = 0; stop <= 60; stop += 1) {
      const zoom = MIN_FRAMING_ZOOM + stop * FRAMING_ZOOM_STEP;
      const framed = clampCardFraming({ zoom, offsetX: 0, offsetY: 0 }, 'cover');
      expect(framed.zoom).toBeCloseTo(zoom, 10);
    }
    for (let stop = -50; stop <= 50; stop += 1) {
      const pan = stop * FRAMING_PAN_STEP;
      const framed = clampCardFraming(
        { zoom: MAX_FRAMING_ZOOM, offsetX: pan, offsetY: 0 },
        'cover',
      );
      expect(framed.offsetX).toBeCloseTo(pan, 10);
      const signed = clampCardFraming({ zoom: 1, offsetX: pan, offsetY: 0 }, 'contain');
      expect(signed.offsetX).toBeCloseTo(Math.max(-0.5, Math.min(0.5, pan)), 10);
    }
  });

  it('are finer on the pan than on the zoom', () => {
    // A face is centred in fractions of a millimetre of card; a zoom is judged by eye at a glance.
    expect(FRAMING_PAN_STEP).toBeLessThan(FRAMING_ZOOM_STEP);
  });
});
