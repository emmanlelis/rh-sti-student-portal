import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CARD_FRAMING,
  DEFAULT_OIC_SIGNATURE_CELLS,
  MAX_FRAMING_PAN,
  MAX_FRAMING_ZOOM,
  type CardFraming,
} from '@rh-sti/shared';

import type { WireIdRecordQueueItem } from '../id-records/types';
import {
  FRAMING_BOXES,
  framingBoxFor,
  framingFromPixelDrag,
  framingFromZoom,
  framingInEffect,
  framingIsDirty,
  framingRequestBody,
  framingToStore,
  panLimit,
  withFraming,
} from './card-framing-desk';
import { DEFAULT_STAMP_ROWS, type CardFaceData } from './print-layout';

/**
 * The arithmetic of a desk dragging a face around a card.
 *
 * Three things can go wrong here and all three print badly: a drag measured against the wrong box
 * (the picture runs twice as fast as the pointer at 2x), a pan the card cannot show (a bare corner
 * of plastic), and a save that stores something other than what the preview drew. The first is this
 * file's own; the second is the shared model's bounds, applied per box; the third is why every
 * answer here is taken from the resolved card rather than from the draft the screen holds.
 */

const PHOTO: CardFraming = { zoom: 1.4, offsetX: -0.2, offsetY: 0.1 };
const SIGNATURE: CardFraming = { zoom: 1.05, offsetX: 0.3, offsetY: -0.02 };

function card(overrides: Partial<CardFaceData> = {}): CardFaceData {
  return {
    fullName: 'Ana Rosario Dela Cruz',
    studentNumber: '2022-0451',
    grade: '12',
    section: 'Sto. Domingo',
    track: 'TechPro Track',
    cluster: 'Maritime',
    address: '12 Sampaguita Street',
    contactNumber: '0917 000 0000',
    emergencyName: 'Rosa Rosario',
    emergencyNumber: '0918 000 0000',
    lrn: '107949150106',
    idNumber: 'ID-2026-0007',
    issuedAt: '2026-06-15T12:00:00',
    principalName: 'Dr. Reynaldo A. Dela Cruz',
    principalSignature: null,
    oicSignature: null,
    oicCells: DEFAULT_OIC_SIGNATURE_CELLS,
    stampRows: DEFAULT_STAMP_ROWS,
    photoUrl: 'blob:photo',
    signatureUrl: 'blob:signature',
    photoFraming: DEFAULT_CARD_FRAMING,
    signatureFraming: DEFAULT_CARD_FRAMING,
    ...overrides,
  };
}

function framedRecord(framing: {
  readonly photo: CardFraming | null;
  readonly signature: CardFraming | null;
}): WireIdRecordQueueItem {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    idNumber: 'ID-2026-0007',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationId: '33333333-3333-4333-8333-333333333333',
    issueType: 'new',
    replacedFromRecordId: null,
    status: 'printed',
    framing,
    cardBack: { principalName: null, principalSignature: null, stampRows: null },
    lrn: null,
    createdAt: '2026-06-15T12:00:00',
    updatedAt: '2026-06-15T12:00:00',
    studentNumber: '2022-0451',
    fullName: 'Ana R. Dela Cruz',
    applicationNumber: 'APP-2026-0041',
    applicationStatus: 'approved',
    accountStatus: 'verified',
    rfidAssignmentId: null,
  };
}

/** A drag of a card whose photograph is zoomed to 2x, drawn 200px wide on the desk's screen. */
const ZOOMED_PHOTO: CardFraming = { zoom: 2, offsetX: 0, offsetY: 0 };

describe('a drag measured in pixels', () => {
  it('divides by the box the desk dragged across, not by the picture on it', () => {
    // The 200px the pointer crossed is a 100px box scaled to 2x, so 20px is a fifth of the box.
    // Measuring against the rendered 200 instead would send the face half as far as the hand moved -
    // and half as far again at 4x, which is a control that cannot be aimed.
    const framing = framingFromPixelDrag(ZOOMED_PHOTO, 'photo', {
      dxPx: 20,
      dyPx: 0,
      widthPx: 200,
      heightPx: 100,
    });
    expect(framing).toEqual({ zoom: 2, offsetX: 0.2, offsetY: 0 });
  });

  it('measures each axis against its own edge', () => {
    // A portrait slot is not square: the same 20px is a longer way across a 50px box of width than
    // down a 100px box of height, and a drag that used one measure for both would move the face too
    // far up the card.
    const framing = framingFromPixelDrag(ZOOMED_PHOTO, 'photo', {
      dxPx: 20,
      dyPx: 20,
      widthPx: 100,
      heightPx: 200,
    });
    expect(framing.offsetX).toBe(0.4);
    expect(framing.offsetY).toBe(0.2);
  });

  it('gives a photograph no pan at all until the desk zooms in', () => {
    // At 1x a `cover` picture fills its slot exactly: there is nothing beside it to bring into the
    // card, so the drag is clamped to where it started rather than printing a bare edge.
    const framing = framingFromPixelDrag(DEFAULT_CARD_FRAMING, 'photo', {
      dxPx: 500,
      dyPx: -500,
      widthPx: 100,
      heightPx: 100,
    });
    expect(framing).toEqual(DEFAULT_CARD_FRAMING);
  });

  it('spells that refusal as zero and not as minus zero', () => {
    // Both print the same, but a `-0` in a save body is a value the office's own equality then
    // reports as a change on a card nobody moved - and a Save button that offers to save nothing.
    const framing = framingFromPixelDrag(DEFAULT_CARD_FRAMING, 'photo', {
      dxPx: -40,
      dyPx: 0,
      widthPx: 100,
      heightPx: 100,
    });
    expect(Object.is(framing.offsetX, 0)).toBe(true);
  });

  it('stops the drag where the card runs out of picture', () => {
    // 2x buys one box width of slack in total, half of it to each side.
    const framing = framingFromPixelDrag(ZOOMED_PHOTO, 'photo', {
      dxPx: 400,
      dyPx: 0,
      widthPx: 200,
      heightPx: 100,
    });
    expect(framing.offsetX).toBe(0.5);
  });

  it('lets the signature off its leash to half a box, because the strip is wider than the ink', () => {
    const framing = framingFromPixelDrag(DEFAULT_CARD_FRAMING, 'signature', {
      dxPx: 90,
      dyPx: 0,
      widthPx: 100,
      heightPx: 100,
    });
    expect(framing.offsetX).toBe(0.5);
    expect(framing.offsetX).toBeLessThan(MAX_FRAMING_PAN);
  });

  it('refuses to divide a drag by a box that is not being drawn', () => {
    // A face hidden for print has no measured width. Dividing by zero is not a big number here, it
    // is an `Infinity` in a framing, and `Infinity` is a card that prints nowhere at all.
    const framing = framingFromPixelDrag(ZOOMED_PHOTO, 'photo', {
      dxPx: 30,
      dyPx: 30,
      widthPx: 0,
      heightPx: 0,
    });
    expect(framing).toEqual(ZOOMED_PHOTO);
  });
});

describe('a slider moved to a new zoom', () => {
  it('keeps the pan the new zoom can still afford', () => {
    // A face pushed to the edge at 2x has nothing under it at 1.2x. The clamp pulls it back to the
    // nearest place that prints whole, which is where the desk was already looking.
    const framing = framingFromZoom({ zoom: 2, offsetX: 0.5, offsetY: -0.5 }, 'photo', 1.2);
    expect(framing).toEqual({ zoom: 1.2, offsetX: 0.1, offsetY: -0.1 });
  });

  it('will not zoom past what the card can show', () => {
    expect(framingFromZoom(DEFAULT_CARD_FRAMING, 'photo', 99).zoom).toBe(MAX_FRAMING_ZOOM);
    expect(framingFromZoom(PHOTO, 'photo', 0.2).zoom).toBe(1);
  });

  it('answers the desk when its drag will do nothing', () => {
    // The photo's slack grows with the zoom it bought, in hundredths, and rounds *down*: 1.05x has
    // 0.02 of it, not the 0.025 the halves would say, because a rounded-up bound prints a sliver of
    // bare card. Below that, the hint is the only thing that explains a picture that will not move.
    expect(panLimit(1, 'photo')).toBe(0);
    expect(panLimit(1.05, 'photo')).toBe(0.02);
    expect(panLimit(1.1, 'photo')).toBe(0.05);
    expect(panLimit(1, 'signature')).toBe(0.5);
  });
});

describe('what a save stores', () => {
  it('writes nothing for a picture the desk moved back to where it started', () => {
    // `null` is the row's own word for "the student's crop, untouched", and a framing that says the
    // same thing in six numbers is a card that looks framed to the next reader without being so.
    expect(framingToStore(card(), 'photo')).toBeNull();
    expect(framingToStore(card({ photoFraming: PHOTO }), 'photo')).toEqual(PHOTO);
  });

  it('sends both halves every time', () => {
    const body = framingRequestBody(card({ photoFraming: PHOTO }));
    expect(body).toEqual({ photo: PHOTO, signature: null });
    expect(Object.keys(body).sort()).toEqual(['photo', 'signature']);
  });

  it('takes its answer from the card on screen, not from the box it was dragged in', () => {
    // The preview resolves stored framing and draft into one pair of numbers; the save reads that
    // same resolution, which is the only way the face that was looked at is the face stored.
    const record = framedRecord({ photo: PHOTO, signature: null });
    const shown = card({ photoFraming: SIGNATURE, signatureFraming: PHOTO });
    expect(framingRequestBody(shown)).toEqual({ photo: SIGNATURE, signature: PHOTO });
    expect(framingIsDirty(record, shown)).toBe(true);
  });
});

describe('whether there is anything to save', () => {
  it('is quiet on a card nobody touched', () => {
    const record = framedRecord({ photo: null, signature: null });
    expect(framingIsDirty(record, card(), 'photo')).toBe(false);
    expect(framingIsDirty(record, card(), 'signature')).toBe(false);
    expect(framingIsDirty(record, card())).toBe(false);
  });

  it('treats a stored default and an empty row as the same card', () => {
    // Two clerks, one answer: the desk that pressed Reset and saved, and the card that was never
    // framed, print identically - so the second one is not offered a save that changes nothing.
    const record = framedRecord({ photo: DEFAULT_CARD_FRAMING, signature: null });
    expect(framingIsDirty(record, card(), 'photo')).toBe(false);
  });

  it('notices the half the desk moved, and only that half', () => {
    const record = framedRecord({ photo: PHOTO, signature: SIGNATURE });
    const moved = card({ photoFraming: DEFAULT_CARD_FRAMING, signatureFraming: SIGNATURE });
    expect(framingIsDirty(record, moved, 'photo')).toBe(true);
    expect(framingIsDirty(record, moved, 'signature')).toBe(false);
    expect(framingIsDirty(record, moved)).toBe(true);
  });
});

describe('the boxes a card has', () => {
  it('are the two the desk can put a picture in, photograph first', () => {
    expect(FRAMING_BOXES).toEqual(['photo', 'signature']);
  });

  it('reads the box the pointer landed on off the face, and nothing else', () => {
    expect(framingBoxFor('photo')).toBe('photo');
    expect(framingBoxFor('signature')).toBe('signature');
    // The name band, the motto, a caption: text the desk may have touched but cannot frame.
    expect(framingBoxFor('name')).toBeNull();
    expect(framingBoxFor(undefined)).toBeNull();
  });

  it('takes each box from the field the card carries it in', () => {
    const shown = card({ photoFraming: PHOTO, signatureFraming: SIGNATURE });
    expect(framingInEffect(shown, 'photo')).toEqual(PHOTO);
    expect(framingInEffect(shown, 'signature')).toEqual(SIGNATURE);
  });

  it('answers for one box without touching the other', () => {
    // A draft that says nothing about a picture is the row's answer still standing; a draft that
    // overwrote both would reset the signature every time the desk dragged the face.
    expect(withFraming({ signature: SIGNATURE }, 'photo', PHOTO)).toEqual({
      signature: SIGNATURE,
      photo: PHOTO,
    });
    expect(withFraming({ photo: PHOTO }, 'signature', null)).toEqual({
      photo: PHOTO,
      signature: null,
    });
    expect(withFraming({}, 'photo', null).signature).toBeUndefined();
  });
});
