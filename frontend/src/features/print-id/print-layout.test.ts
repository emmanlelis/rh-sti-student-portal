// These three files are read as text, which the browser build never does. The reference is scoped
// to this test file rather than added to the app's `tsconfig` types, so Node's globals stay out of
// the application's reach; and `?raw` is not an option because the test runner stubs CSS imports.
/// <reference types="node" />
import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_CARD_FRAMING,
  DEFAULT_OIC_SIGNATURE_CELLS,
  EMPTY_CARD_BACK_DEFAULTS,
  ID_RECORD_STATUSES,
  PRINTABLE_ID_RECORD_STATUSES,
  type CardBackDefaults,
  type CardFraming,
  type CardStampRow,
  type IdRecordStatus,
  type PrincipalSignature,
} from '@rh-sti/shared';

import { cardActionsFor } from '../id-records/card-actions';
import type { WireApplicationDetail } from '../applications/types';
import type { WireCardBack, WireIdRecordQueueItem } from '../id-records/types';
import {
  BACK_CONTENT_WIDTH_MM,
  BACK_DEMAND_MM,
  BACK_GAP_MM,
  BACK_PADDING_MM,
  BACK_ROOM_MM,
  BACK_SLOTS_MM,
  BACK_STAMP_COLUMNS_MM,
  BACK_STAMP_INSET_MM,
  BACK_STAMP_ROW_MM,
  BACK_STAMP_ROWS,
  BACK_TOP_INSET_MM,
  BRANDING_GAP,
  CARD_BACK,
  CARD_BREAK_CLASS,
  CARD_BRANDING,
  CARD_FACE_CLASS,
  CARD_HEIGHT_MM,
  CARD_PAGE_NAME,
  CARD_SCHOOL,
  CARD_WIDTH_MM,
  DEFAULT_STAMP_ROWS,
  type CardBackDraft,
  type CardFaceData,
  type DeskTypedFields,
  EMPTY_DESK_FIELDS,
  FRONT_BOTTOM_ROW_MM,
  FRONT_DEMAND_MM,
  FRONT_GAP_MM,
  FRONT_INNER_WIDTH_MM,
  FRONT_PADDING_MM,
  FRONT_ROOM_MM,
  FRONT_ROW_GAP_MM,
  FRONT_SLOTS_MM,
  IMAGE_SETTLE_CEILING_MS,
  IMAGE_SETTLE_POLL_MS,
  type ImageState,
  LRN_MESSAGE,
  OIC_SIGNATURE_INK_MM,
  OIC_SIGNATURE_PEN_UNITS,
  PAGE_SIZE_CSS,
  PHOTO_HEIGHT_MM,
  PHOTO_WIDTH_MM,
  PRINCIPAL_SIGNATURE_INK_MM,
  PRINCIPAL_SIGNATURE_PEN_MM,
  PRINT_CONTEXT_CLASS,
  PRINT_SHEET_CLASS,
  PRINT_TARGETS,
  QR_BOX_MM,
  QR_QUIET_ZONE_MM,
  QR_SYMBOL_MM,
  SAFE_MARGIN_MM,
  SCHOOL_BAND_GROUND,
  SCHOOL_BAND_INK,
  SIGNATURE_BLEND,
  SIGNATURE_BOX_MM,
  SIGNATURE_GROUND,
  SIGNATURE_INK_MM,
  browserCanPrint,
  cardFaceData,
  cardSituation,
  facesFor,
  formatCardDate,
  imagesAreSettled,
  incompleteCardNotice,
  isLrn,
  lrnIsDirty,
  lrnToStore,
  missingCardFields,
  printGateFor,
  waitForImages,
} from './print-layout';

/**
 * The printed card, tested as the data it is: the size, which faces a click puts on paper, what
 * makes a card unprintable, and what the stylesheet has to promise back.
 *
 * The screens cannot be rendered here - there is no browser runner in this project - so what this
 * file can prove is the decisions and the contract. A change to a rule in `print-layout.ts` fails
 * here; so does a change to a class name or a page size in `src/index.css`, or to the geometry in
 * `IdCardFace.tsx`, because a rename on one side of that seam is a card printed at the wrong size,
 * or a whole dashboard printed onto a card.
 */

function record(overrides: Partial<WireIdRecordQueueItem> = {}): WireIdRecordQueueItem {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    idNumber: 'ID-2026-0007',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationId: '33333333-3333-4333-8333-333333333333',
    issueType: 'new',
    replacedFromRecordId: null,
    status: 'pending_print',
    framing: { photo: null, signature: null },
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
    ...overrides,
  };
}

function application(
  overrides: Partial<WireApplicationDetail['information']> = {},
): WireApplicationDetail {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationNumber: 'APP-2026-0041',
    status: 'approved',
    type: 'new',
    source: 'student',
    submittedAt: '2026-06-10T09:00:00',
    createdAt: '2026-06-01T09:00:00',
    isEditable: false,
    information: {
      fullName: 'Ana Rosario Dela Cruz',
      studentNumber: '2022-0451',
      grade: '12',
      section: 'Sto. Domingo',
      track: 'TechPro Track',
      cluster: 'Maritime',
      address: '12 Sampaguita Street',
      contactNumber: '0917-000-1234',
      ...overrides,
    },
    emergencyContact: { name: 'Rosa Dela Cruz', relation: 'Mother', number: '0917-000-5678' },
    documents: { photo: null, signature: null, affidavit: null },
    readiness: { canSubmit: true, missing: [] },
    review: { photo: 'approved', signature: 'approved', info: 'approved', reason: null },
    history: [],
    accountStatus: 'verified',
  };
}

const COMPLETE_IMAGES = { photo: 'blob:photo', signature: 'blob:signature' };

/** What the desk has typed for the student under the card, in the shape the box hands it over. */
const DESK: DeskTypedFields = { lrn: '107949150106' };

function completeCard(): CardFaceData {
  return cardFaceData(record(), application(), COMPLETE_IMAGES, DESK);
}

/** The WCAG ratio between two `#rrggbb` colours - the arithmetic a reader's eye follows. */
function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string): number => {
    const channel = (at: number): number => {
      const v = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  };
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe('the card size', () => {
  it('is the CR80 card stood upright, stated in millimetres', () => {
    expect(CARD_WIDTH_MM).toBe(54);
    expect(CARD_HEIGHT_MM).toBe(85.6);
    expect(PAGE_SIZE_CSS).toBe('54mm 85.6mm');
  });

  it('keeps the readable content inside the margin the printer can reach', () => {
    // 2.4mm is about what a desktop printer cannot print; a margin that wide on both sides still
    // leaves the card itself, rather than eating half of it.
    expect(SAFE_MARGIN_MM).toBeGreaterThan(2);
    expect(SAFE_MARGIN_MM * 2).toBeLessThan(CARD_HEIGHT_MM);
    expect(SAFE_MARGIN_MM * 2).toBeLessThan(CARD_WIDTH_MM);
  });
});

describe('the front fits the card it is printed on', () => {
  it('asks for no more millimetres than the card has', () => {
    // The bands are drawn at these heights, so this is the difference between a card and a card with
    // its signature and QR square cut off at the bottom edge - which nobody notices until the stock
    // is spent. The arithmetic is the assertion.
    expect(FRONT_DEMAND_MM).toBeLessThanOrEqual(FRONT_ROOM_MM);
    expect(FRONT_ROOM_MM).toBeGreaterThan(0);
  });

  it('holds every band the front of the school card carries', () => {
    expect(Object.keys(FRONT_SLOTS_MM)).toEqual([
      'school',
      'motto',
      'photo',
      'lrn',
      'name',
      'programme',
      'signature',
    ]);
  });

  it('gives the last band the height the code needs to stay square', () => {
    // The code is a square, so the corner it shares with the signature is measured on both edges: a
    // band shorter than the symbol forces the printer to squash a QR into a rectangle, and a squashed
    // code does not scan - silently, at the gate, for every card of the run.
    expect(QR_BOX_MM).toBeLessThanOrEqual(FRONT_SLOTS_MM.signature);
    // And the signature strip inside the same band still has its caption over it.
    expect(SIGNATURE_BOX_MM.height).toBeLessThan(FRONT_SLOTS_MM.signature);
  });

  it('fits the signature and the code across the card, not only down it', () => {
    // Two boxes set side by side overflow a card whose every band fits, and the vertical budget above
    // cannot see it happen. The arithmetic is the assertion: strip, gap, code, against the width the
    // padding leaves.
    expect(FRONT_BOTTOM_ROW_MM).toBeLessThanOrEqual(FRONT_INNER_WIDTH_MM);
    // 54mm of card less the 1.5mm the front stands off each edge. Pinned, because a wider margin is
    // paid for out of this row before anyone notices the code has nowhere left to go.
    expect(FRONT_INNER_WIDTH_MM).toBe(51);
    // Nothing in the row is so small that the pair only fits by shrinking one of them.
    expect(FRONT_ROW_GAP_MM).toBeGreaterThan(1);
    expect(QR_BOX_MM).toBeGreaterThan(10);
  });

  it('gives the code a white frame that is a margin and not a hairline', () => {
    // The artwork runs under the corner the code sits in, and a decoder locates a symbol by its edges,
    // so the white is what makes the code scannable - but every millimetre of it comes off the black
    // square a camera then has to resolve. The two numbers are checked against each other, not
    // separately, because either half of the trade can be lost on its own: a frame so thin it is a
    // border, or so wide the code shrinks back to the size it was before the corner was cleared for it.
    // Both numbers come out of the same panel, or a wider margin is a code clipped by its own frame.
    expect(QR_SYMBOL_MM).toBe(QR_BOX_MM - QR_QUIET_ZONE_MM * 2);
    // A margin, not a border: under a millimetre the printer drops the white and the artwork is back
    // under the modules, which is the thing the frame was asked to prevent.
    expect(QR_QUIET_ZONE_MM).toBeGreaterThanOrEqual(1);
    // And the frame has not eaten the code it was bought to save.
    expect(QR_SYMBOL_MM).toBeGreaterThanOrEqual(12);
    // And the panel, which is what the row is measured against, is still inside both bounds.
    expect(QR_BOX_MM).toBeLessThanOrEqual(FRONT_SLOTS_MM.signature);
    expect(FRONT_BOTTOM_ROW_MM).toBeLessThanOrEqual(FRONT_INNER_WIDTH_MM);
  });

  it('prints the photograph wider than the frame it is cropped in', () => {
    // The box stopped being the 3:4 of the desk's frame because the school asked for more width, and
    // `object-fit: cover` spends that width by growing the picture: a 3:4 portrait prints 20 mm across
    // and gives up about 1.3 mm each of crown and chin, which is what the framing on the record is for.
    // What still holds is that the height is the band's own and the box stays inside the card.
    expect(PHOTO_WIDTH_MM / PHOTO_HEIGHT_MM).toBeGreaterThan(3 / 4);
    expect(PHOTO_HEIGHT_MM).toBe(FRONT_SLOTS_MM.photo);
    expect(PHOTO_WIDTH_MM).toBeLessThanOrEqual(FRONT_INNER_WIDTH_MM);
    expect(PHOTO_HEIGHT_MM).toBeLessThan(FRONT_ROOM_MM);
  });

  it('keeps the signature smaller than the strip it prints into', () => {
    // The pad exports the strokes cropped to their own bounds, so the ink carries no margin of its
    // own: a picture as large as the strip prints touching the frame on all four sides, which is the
    // signature that reads as too big for the card. The strip stays; the ink stops short of it.
    expect(SIGNATURE_INK_MM.width).toBeLessThan(SIGNATURE_BOX_MM.width);
    expect(SIGNATURE_INK_MM.height).toBeLessThan(SIGNATURE_BOX_MM.height);
    // And it stays big enough to read as a signature rather than as a smudge on plastic.
    expect(SIGNATURE_INK_MM.height / SIGNATURE_BOX_MM.height).toBeGreaterThanOrEqual(2 / 3);
  });
});

describe('which faces go on paper', () => {
  it('puts two pages under both sides and one page under a single side', () => {
    expect(facesFor('both')).toEqual(['front', 'back']);
    expect(facesFor('front')).toEqual(['front']);
    expect(facesFor('back')).toEqual(['back']);
  });

  it('offers exactly the three targets the section promises, each with a hint', () => {
    expect(PRINT_TARGETS.map((target) => target.value)).toEqual(['both', 'front', 'back']);
    for (const target of PRINT_TARGETS) {
      expect(target.label.length).toBeGreaterThan(0);
      expect(target.hint.length).toBeGreaterThan(0);
    }
  });

  it('does not claim that duplex printing is guaranteed', () => {
    const both = PRINT_TARGETS.find((target) => target.value === 'both');
    expect(both?.hint).toContain('if the printer supports it');
    expect(both?.hint.toLowerCase()).not.toContain('automatic');
    expect(both?.hint.toLowerCase()).not.toContain('guaranteed');
  });
});

describe('what the card shows', () => {
  it('takes the name from the application snapshot, not the roster row', () => {
    const card = cardFaceData(
      record({ fullName: 'Ana R. Dela Cruz' }),
      application({ fullName: 'Ana Rosario Dela Cruz' }),
      COMPLETE_IMAGES,
      DESK,
    );

    expect(card.fullName).toBe('Ana Rosario Dela Cruz');
    expect(card.studentNumber).toBe('2022-0451');
  });

  it('falls back to the card row when no application has been read', () => {
    const card = cardFaceData(record(), undefined, COMPLETE_IMAGES, DESK);

    expect(card.fullName).toBe('Ana R. Dela Cruz');
    expect(card.studentNumber).toBe('2022-0451');
    expect(card.grade).toBeNull();
    expect(card.track).toBeNull();
    expect(card.cluster).toBeNull();
    expect(card.address).toBeNull();
  });

  it('prints the card number and the issue date from the record', () => {
    const card = cardFaceData(
      record({ idNumber: 'ID-2026-0007', createdAt: '2026-06-15T12:00:00' }),
      application(),
      COMPLETE_IMAGES,
      DESK,
    );

    expect(card.idNumber).toBe('ID-2026-0007');
    expect(card.issuedAt).toBe('2026-06-15T12:00:00');
  });

  it('carries the image URLs through unchanged, in either direction', () => {
    expect(cardFaceData(record(), application(), COMPLETE_IMAGES, DESK)).toMatchObject({
      photoUrl: 'blob:photo',
      signatureUrl: 'blob:signature',
    });
    expect(
      cardFaceData(record(), application(), { photo: null, signature: null }, DESK).photoUrl,
    ).toBeNull();
  });

  it('takes the address from the application, which is the only record that holds one', () => {
    const card = cardFaceData(
      record(),
      application({ address: '12 Sampaguita Street' }),
      COMPLETE_IMAGES,
      DESK,
    );

    expect(card.address).toBe('12 Sampaguita Street');
  });

  it('carries the desk typing onto the face verbatim, and holds nothing of its own', () => {
    const card = cardFaceData(record(), application(), COMPLETE_IMAGES, { lrn: '107949150106' });

    expect(card.lrn).toBe('107949150106');
    expect(cardFaceData(record(), application(), COMPLETE_IMAGES, EMPTY_DESK_FIELDS).lrn).toBe('');
  });

  it('names no expiry date, because the record carries none', () => {
    const fields = Object.keys(completeCard());
    expect(fields).not.toContain('validUntil');
    expect(fields).not.toContain('validFrom');
  });
});

describe('where each picture sits in its box', () => {
  const PHOTO: CardFraming = { zoom: 1.4, offsetX: -0.2, offsetY: 0.1 };
  const SIGNATURE: CardFraming = { zoom: 1, offsetX: 0.3, offsetY: -0.2 };

  it('prints the student crop when nobody has framed the card', () => {
    // `null` on the row is the state of every card cut before this feature existed, and the answer
    // the face gives has to be the one that reproduces exactly what those cards printed.
    const card = completeCard();

    expect(card.photoFraming).toEqual(DEFAULT_CARD_FRAMING);
    expect(card.signatureFraming).toEqual(DEFAULT_CARD_FRAMING);
  });

  it('replays what the card stores, per picture', () => {
    const card = cardFaceData(
      record({ framing: { photo: PHOTO, signature: SIGNATURE } }),
      application(),
      COMPLETE_IMAGES,
      DESK,
    );

    expect(card.photoFraming).toEqual(PHOTO);
    expect(card.signatureFraming).toEqual(SIGNATURE);
  });

  it('shows the framing the desk is dragging before any of it is saved', () => {
    // The draft answers for one box only. The picture the desk has not touched keeps what the row
    // holds, or a preview would silently undo an earlier adjustment.
    const card = cardFaceData(
      record({ framing: { photo: null, signature: SIGNATURE } }),
      application(),
      COMPLETE_IMAGES,
      DESK,
      { photo: PHOTO },
    );

    expect(card.photoFraming).toEqual(PHOTO);
    expect(card.signatureFraming).toEqual(SIGNATURE);
  });

  it('prints an unframed card the moment the desk presses Reset', () => {
    // A `null` in the draft is not the same as saying nothing: it is the desk's answer, and the
    // stored framing is still on the row until the save lands. A preview that could not tell the
    // two apart would show one card and print another.
    const card = cardFaceData(
      record({ framing: { photo: PHOTO, signature: PHOTO } }),
      application(),
      COMPLETE_IMAGES,
      DESK,
      { photo: null },
    );

    expect(card.photoFraming).toEqual(DEFAULT_CARD_FRAMING);
    expect(card.signatureFraming).toEqual(PHOTO);
  });

  it('asks nothing of a card for having no framing', () => {
    // Framing is an adjustment, not a field the sheet needs; a card the desk never touched prints.
    expect(missingCardFields(completeCard())).toHaveLength(0);
    expect(
      missingCardFields(
        cardFaceData(
          record({ framing: { photo: PHOTO, signature: PHOTO } }),
          application(),
          {
            photo: null,
            signature: null,
          },
          DESK,
        ),
      ),
    ).toContain('a photograph');
  });
});

describe('what the office wrote on the back of the card', () => {
  const INK: PrincipalSignature = [
    [
      { x: 0.1, y: 0.8 },
      { x: 0.5, y: 0.2 },
    ],
    [
      { x: 0.6, y: 0.7 },
      { x: 0.9, y: 0.3 },
    ],
  ];
  const GRID: readonly CardStampRow[] = [
    { schoolYear: 'Grade 11 - 2025-2026', firstInitials: 'JRS', secondInitials: '' },
    { schoolYear: 'Grade 12 - 2026-2027', firstInitials: '', secondInitials: 'MAB' },
  ];
  const WRITTEN: WireCardBack = {
    principalName: 'Atty. Perla T. Villanueva',
    principalSignature: INK,
    stampRows: GRID,
  };

  it('prints the school standing back when nobody has written on the card', () => {
    // Every card cut before this feature existed, and every card the desk has left alone since, is
    // three nulls on a row. The face has to reproduce the card those nulls always printed.
    const card = completeCard();

    expect(card.principalName).toBe(CARD_BACK.signatory);
    expect(card.principalSignature).toBeNull();
    expect(card.stampRows).toEqual(DEFAULT_STAMP_ROWS);
  });

  it('replays what the card stores, per field', () => {
    const card = cardFaceData(record({ cardBack: WRITTEN }), application(), COMPLETE_IMAGES, DESK);

    expect(card.principalName).toBe('Atty. Perla T. Villanueva');
    expect(card.principalSignature).toEqual(INK);
    expect(card.stampRows).toEqual(GRID);
  });

  it('shows what the desk typed or drew before any of it is saved', () => {
    // One field at a time: the grid the desk has not touched keeps what the row holds, or a preview
    // would silently erase an earlier decision while the operator was still making a later one.
    const card = cardFaceData(
      record({ cardBack: { principalName: null, principalSignature: INK, stampRows: null } }),
      application(),
      COMPLETE_IMAGES,
      DESK,
      {},
      { principalName: 'Atty. Perla T. Villanueva', stampRows: GRID },
    );

    expect(card.principalName).toBe('Atty. Perla T. Villanueva');
    expect(card.stampRows).toEqual(GRID);
    // Untouched in the draft, so the row's own ink is what prints.
    expect(card.principalSignature).toEqual(INK);
  });

  it('prints the standing card the moment the desk presses Clear', () => {
    // `null` in the draft is the desk's answer rather than the desk's silence, and for the name and
    // the grid it means the school's standing card - the same thing a null on the row means.
    const card = cardFaceData(
      record({ cardBack: WRITTEN }),
      application(),
      COMPLETE_IMAGES,
      DESK,
      {},
      { principalName: null, stampRows: null },
    );

    expect(card.principalName).toBe(CARD_BACK.signatory);
    expect(card.stampRows).toEqual(DEFAULT_STAMP_ROWS);
    // Cleared ink means "ask the school", and this fixture is a school that has never signed - so the
    // rule prints unsigned. The standing school's own hand is the next section.
    const wiped = cardFaceData(
      record({ cardBack: WRITTEN }),
      application(),
      COMPLETE_IMAGES,
      DESK,
      {},
      { principalSignature: null },
    );

    expect(wiped.principalSignature).toBeNull();
    expect(wiped.principalName).toBe('Atty. Perla T. Villanueva');
  });

  it('prints a standing Principal for a box the desk emptied', () => {
    // An empty string typed into the name box is the same decision as pressing Clear, and the save
    // body sends `null` for it. A card that printed a rule with no name under it while its body said
    // "no decision" would be a preview that shows one card and prints another.
    const erased = cardFaceData(
      record({ cardBack: WRITTEN }),
      application(),
      COMPLETE_IMAGES,
      DESK,
      {},
      { principalName: '   ' },
    );

    expect(erased.principalName).toBe(CARD_BACK.signatory);
  });

  it('asks nothing of a card for being unsigned', () => {
    // The standing back is a printable back: a blank rule and the two printed years are what the
    // school's own card looks like before anyone stamps it.
    expect(missingCardFields(completeCard())).toHaveLength(0);
    expect(
      missingCardFields(
        cardFaceData(record({ cardBack: WRITTEN }), application(), COMPLETE_IMAGES, DESK),
      ),
    ).toHaveLength(0);
  });
});

describe('what the school keeps on file for every card', () => {
  const PRINCIPAL: PrincipalSignature = [
    [
      { x: 0.1, y: 0.8 },
      { x: 0.5, y: 0.2 },
    ],
    [
      { x: 0.6, y: 0.7 },
      { x: 0.9, y: 0.3 },
    ],
  ];
  const OFFICER: PrincipalSignature = [
    [
      { x: 0.2, y: 0.9 },
      { x: 0.75, y: 0.15 },
    ],
  ];
  const OWN: PrincipalSignature = [
    [
      { x: 0.4, y: 0.4 },
      { x: 0.45, y: 0.9 },
    ],
  ];
  const TERM: readonly CardStampRow[] = [
    { schoolYear: 'Grade 11 - 2027-2028', firstInitials: '', secondInitials: '' },
    { schoolYear: 'Grade 12 - 2028-2029', firstInitials: '', secondInitials: '' },
  ];
  const OWN_GRID: readonly CardStampRow[] = [
    { schoolYear: 'Grade 11 - 2025-2026', firstInitials: 'JRS', secondInitials: '' },
    { schoolYear: 'Grade 12 - 2026-2027', firstInitials: '', secondInitials: 'MAB' },
  ];
  const STANDING: CardBackDefaults = {
    principalSignature: PRINCIPAL,
    oicSignature: OFFICER,
    stampRows: TERM,
    oicCells: null,
  };

  function face(
    cardBack: Partial<WireCardBack> = {},
    standing: CardBackDefaults = STANDING,
    backDraft: CardBackDraft = {},
  ): CardFaceData {
    return cardFaceData(
      record({
        cardBack: { principalName: null, principalSignature: null, stampRows: null, ...cardBack },
      }),
      application(),
      COMPLETE_IMAGES,
      DESK,
      {},
      backDraft,
      standing,
    );
  }

  it('prints the school’s hand on a card that has none of its own', () => {
    // The whole of why the panel exists: a hundred cards cut with three nulls on their rows, and the
    // office signed once. Nothing here is copied onto the card, so the year the school re-signs next
    // term moves all hundred of them.
    const card = face();

    expect(card.principalSignature).toBe(PRINCIPAL);
    expect(card.oicSignature).toBe(OFFICER);
    expect(card.stampRows).toBe(TERM);
    expect(card.principalName).toBe(CARD_BACK.signatory);
  });

  it('keeps what the office wrote on this card over what the school wrote for all of them', () => {
    // The override the school asked to keep: one card signed by hand for a signing ceremony is that
    // card's own ink, while its year column - untouched - still follows the term the school named.
    const card = face({ principalSignature: OWN, stampRows: null });

    expect(card.principalSignature).toBe(OWN);
    expect(card.stampRows).toBe(TERM);
  });

  it('presses the standing ink the moment the desk clears its own', () => {
    // `null` in the draft is the desk's answer, not its silence, and on a card the answer it gives is
    // "ask the school" - the same thing a null on the row has always meant.
    const card = face({ principalSignature: OWN, stampRows: OWN_GRID }, STANDING, {
      principalSignature: null,
      stampRows: null,
    });

    expect(card.principalSignature).toBe(PRINCIPAL);
    expect(card.stampRows).toBe(TERM);
  });

  it('prints an Officer in Charge nobody can overrule from one card', () => {
    // There is no OIC column on the record, on purpose: the officer signs a term, not a student. The
    // standing ink passes straight through, so the initials typed below it stay the card's own answer.
    const card = face({ principalSignature: OWN, stampRows: OWN_GRID }, STANDING);

    expect(card.oicSignature).toBe(OFFICER);
    expect(card.stampRows).toBe(OWN_GRID);
    expect(face({}, EMPTY_CARD_BACK_DEFAULTS).oicSignature).toBeNull();
  });

  it('puts the Officer in every box the school chose, and the first box when it chose none', () => {
    // The choice travels with the ink and not with the card: a row has nowhere to store which boxes the
    // officer signed, so every card that says nothing of its own prints the standing answer.
    const chosen: CardBackDefaults = {
      ...STANDING,
      oicCells: [{ row: 1, column: 'secondInitials' }],
    };
    const bothRows: CardBackDefaults = {
      ...STANDING,
      oicCells: [
        { row: 0, column: 'firstInitials' },
        { row: 1, column: 'secondInitials' },
      ],
    };

    expect(face({}, chosen).oicCells).toEqual([{ row: 1, column: 'secondInitials' }]);
    expect(face({ stampRows: OWN_GRID }, chosen).oicCells).toEqual([
      { row: 1, column: 'secondInitials' },
    ]);
    // Two boxes checked is two boxes printed: nothing on the way to the paper narrows the list back
    // down to the one mark it started with.
    expect(face({}, bothRows).oicCells).toEqual([
      { row: 0, column: 'firstInitials' },
      { row: 1, column: 'secondInitials' },
    ]);
    // A school that has never answered prints the box every card already in a pocket was signed in,
    // which is the whole reason the absence is a one-box list and not nothing.
    expect(face({}, EMPTY_CARD_BACK_DEFAULTS).oicCells).toEqual(DEFAULT_OIC_SIGNATURE_CELLS);
    expect(face().oicCells).toEqual(DEFAULT_OIC_SIGNATURE_CELLS);
    // Unchecking every box is an answer, not an absence: the empty list travels through unchanged, so
    // the ink the school drew prints nowhere.
    expect(face({}, { ...STANDING, oicCells: [] }).oicCells).toEqual([]);
  });

  it('keeps the Officer on the paper when a card’s term is shorter than a chosen row', () => {
    // A card may type one year under a school that signs the second. Each mark follows its own column
    // and moves up to a row this card has, rather than vanishing into one it does not - and two of them
    // landing on the same box is the same mark drawn once, because the render asks this per cell.
    const chosen: CardBackDefaults = {
      ...STANDING,
      oicCells: [
        { row: 0, column: 'secondInitials' },
        { row: 1, column: 'secondInitials' },
      ],
    };
    const oneRow: readonly CardStampRow[] = [
      { schoolYear: 'Grade 11 - 2025-2026', firstInitials: 'JRS', secondInitials: '' },
    ];

    expect(face({ stampRows: oneRow }, chosen).oicCells).toEqual([
      { row: 0, column: 'secondInitials' },
      { row: 0, column: 'secondInitials' },
    ]);
  });

  it('prints the card this screen drew before the school could sign', () => {
    // The fallback for a school that has never used the panel, and for every card cut before it
    // existed: a blank rule, the two years the card stock was designed around, and no officer's ink.
    const card = face({}, EMPTY_CARD_BACK_DEFAULTS);

    expect(card.principalSignature).toBeNull();
    expect(card.oicSignature).toBeNull();
    expect(card.stampRows).toEqual(DEFAULT_STAMP_ROWS);
    expect(completeCard()).toMatchObject({
      principalSignature: null,
      oicSignature: null,
      stampRows: DEFAULT_STAMP_ROWS,
    });
  });
});

describe('the number the desk types', () => {
  it('accepts twelve digits and nothing else', () => {
    expect(isLrn('107949150106')).toBe(true);
    expect(isLrn(' 107949150106 ')).toBe(true);
  });

  it('refuses a short number, a long one, and one with a separator in it', () => {
    // A copied LRN usually keeps the spaces or the dashes it was written with. Printed as-is it is a
    // wrong number that looks right, which is worse than a box the operator sees is empty.
    expect(isLrn('')).toBe(false);
    expect(isLrn('10794915010')).toBe(false);
    expect(isLrn('1079491501061')).toBe(false);
    expect(isLrn('107-949-150-106')).toBe(false);
    expect(isLrn('10794915010A')).toBe(false);
  });

  it('explains the refusal in the sentence the box shows', () => {
    expect(LRN_MESSAGE).toContain('twelve digits');
  });

  it('sends an empty box as the absence the column holds', () => {
    // The row says "nobody keyed this" with `null`, the same way the framing columns say "nobody framed
    // it", and the digits travel trimmed because that is what the column ends up holding anyway.
    expect(lrnToStore('')).toBeNull();
    expect(lrnToStore('   ')).toBeNull();
    expect(lrnToStore('107949150106')).toBe('107949150106');
    expect(lrnToStore(' 107949150106 ')).toBe('107949150106');
  });

  it('measures the box against the row it would be saved onto', () => {
    // An empty box over a card that stores nothing is not a change, and a number that repeats the
    // plastic's own is not either; erasing a saved number is, because the student's virtual ID goes
    // back to printing the LRN line empty.
    expect(lrnIsDirty(null, '')).toBe(false);
    expect(lrnIsDirty(null, '  ')).toBe(false);
    expect(lrnIsDirty('107949150106', '107949150106')).toBe(false);
    expect(lrnIsDirty('107949150106', ' 107949150106 ')).toBe(false);
    expect(lrnIsDirty(null, '107949150106')).toBe(true);
    expect(lrnIsDirty('107949150106', '')).toBe(true);
    expect(lrnIsDirty('107949150106', '107949150107')).toBe(true);
  });
});

describe('an incomplete card', () => {
  it('accepts a card with everything the sheet prints', () => {
    expect(missingCardFields(completeCard())).toEqual([]);
    expect(incompleteCardNotice([])).toBeNull();
  });

  it('refuses a card missing a photograph or a signature', () => {
    const noPhoto = cardFaceData(
      record(),
      application(),
      { photo: null, signature: 'blob:s' },
      DESK,
    );
    expect(missingCardFields(noPhoto)).toEqual(['a photograph']);

    const neither = cardFaceData(record(), application(), { photo: null, signature: null }, DESK);
    expect(missingCardFields(neither)).toEqual(['a photograph', 'a signature']);
  });

  it('refuses a card whose readable fields are blank, including whitespace', () => {
    // The number is blank on both reads, because the card falls back to the record when the
    // snapshot has nothing to print.
    const blank = cardFaceData(
      record({ fullName: ' ', studentNumber: ' ' }),
      application({ fullName: '   ', studentNumber: '', grade: null, track: null }),
      COMPLETE_IMAGES,
      DESK,
    );
    expect(missingCardFields(blank)).toEqual([
      'the student name',
      'the student number',
      'the grade',
      'the tracks',
    ]);
  });

  it('refuses a card whose address line has nothing to print', () => {
    const blank = cardFaceData(record(), application({ address: '   ' }), COMPLETE_IMAGES, DESK);

    expect(missingCardFields(blank)).toEqual(['the student address']);
  });

  it('refuses a card before the desk has typed an LRN, and one typed wrong', () => {
    const untyped = cardFaceData(record(), application(), COMPLETE_IMAGES, EMPTY_DESK_FIELDS);
    expect(missingCardFields(untyped)).toEqual(['the LRN typed at the desk']);

    const mistyped = cardFaceData(record(), application(), COMPLETE_IMAGES, { lrn: '10794915010' });
    expect(missingCardFields(mistyped)).toEqual(['the LRN typed at the desk']);
  });

  it('still prints a card cut before the cluster or the section was asked for', () => {
    // The line goes on the sheet empty rather than shutting the printer. A card already in a
    // student's pocket is reprintable, and the desk cannot ask the past for an answer it never took.
    const legacy = cardFaceData(
      record(),
      application({ cluster: null, section: null }),
      COMPLETE_IMAGES,
      DESK,
    );

    expect(legacy.cluster).toBeNull();
    expect(legacy.section).toBeNull();
    expect(missingCardFields(legacy)).toEqual([]);
  });

  it('asks for what is on the sheet, not for what submission asked for', () => {
    // The address is on the front now, so it is asked for; the contact number never appears on the
    // card, and a reprint at the counter is not the moment to re-ask it.
    const withoutOfficeFields = cardFaceData(
      record(),
      application({ contactNumber: null }),
      COMPLETE_IMAGES,
      DESK,
    );
    expect(missingCardFields(withoutOfficeFields)).toEqual([]);
  });

  it('names every missing thing in the notice that explains the disabled button', () => {
    const notice = incompleteCardNotice(['a photograph', 'a signature']);
    expect(notice).toContain('a photograph');
    expect(notice).toContain('a signature');
    expect(notice).toContain('The card is not ready');
    expect(notice).toContain('the preview updates');
  });
});

describe('whether the lifecycle allows this print', () => {
  it('refuses before a card exists and says where cards are cut', () => {
    // Ruled on 2026-11-24, when the ID Requests worklist was removed: the desk cuts the card itself,
    // from the requests listed under Waiting to print, so the refusal sends the clerk downward on the
    // same screen instead of to a section that no longer exists.
    const gate = printGateFor(undefined);
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toContain('Waiting to print');
    expect(gate.label).toBe('Print');
  });

  it('allows exactly the statuses the shared vocabulary calls printable', () => {
    const allowed = ID_RECORD_STATUSES.filter((status) => printGateFor(record({ status })).allowed);
    expect(allowed).toEqual([...PRINTABLE_ID_RECORD_STATUSES]);
  });

  it('agrees with the queue statement of the print precondition', () => {
    for (const status of ID_RECORD_STATUSES) {
      const offered = cardActionsFor(status).some((action) => action.kind === 'print');
      expect(printGateFor(record({ status })).allowed).toBe(offered);
    }
  });

  it('calls the first pass a print and every later pass a reprint', () => {
    expect(printGateFor(record({ status: 'pending_print' })).label).toBe('Print');
    expect(printGateFor(record({ status: 'printed' })).label).toBe('Reprint');
    expect(printGateFor(record({ status: 'ready_for_release' })).label).toBe('Reprint');
  });

  it('gives a reason for every status it refuses, and none for every status it allows', () => {
    for (const status of ID_RECORD_STATUSES) {
      const gate = printGateFor(record({ status }));
      if (gate.allowed) {
        expect(gate.reason).toBeNull();
      } else {
        expect(gate.reason?.length).toBeGreaterThan(0);
      }
    }
  });

  it('refuses a closed card by name', () => {
    expect(printGateFor(record({ status: 'released' })).reason).toContain('replacement');
    expect(printGateFor(record({ status: 'replaced' })).reason).toContain('superseded');
    expect(printGateFor(record({ status: 'deactivated' })).reason).toContain('withdrawn');
  });
});

describe('what printing this card means', () => {
  it('separates a first card from a replacement', () => {
    expect(cardSituation(record({ issueType: 'new' }))).toBe(
      'This is the first card cut from the application. Nothing has been printed from it yet, so the first successful pass moves it to printed.',
    );
    expect(cardSituation(record({ issueType: 'replacement' }))).toBe(
      'This card replaced an earlier one. Nothing has been printed from it yet, so the first successful pass moves it to printed.',
    );
  });

  it('says something beyond the issue line for every status', () => {
    const prefix = 'This is the first card cut from the application. ';

    for (const status of ID_RECORD_STATUSES) {
      expect(cardSituation(record({ status })).length).toBeGreaterThan(prefix.length);
    }
  });

  it('describes a reprint as a reprint and a collection card as still waiting', () => {
    expect(cardSituation(record({ status: 'printed' }))).toContain('recorded as a reprint');
    expect(cardSituation(record({ status: 'printed' }))).toContain('moves nothing');
    expect(cardSituation(record({ status: 'ready_for_release' }))).toContain(
      'waiting at the counter',
    );
    expect(cardSituation(record({ status: 'ready_for_release' }))).toContain(
      'the card stays ready',
    );
    expect(cardSituation(record({ status: 'released' }))).toContain('nothing is printed from it');
  });

  it('promises a status change only to the card that has never been printed', () => {
    for (const status of ID_RECORD_STATUSES) {
      const situation = cardSituation(record({ status }));
      if (status === 'pending_print') continue;
      expect(situation).not.toContain('moves it to');
    }
  });
});

describe('the date as it prints on plastic', () => {
  it('names the month rather than following the browser locale', () => {
    expect(formatCardDate('2026-06-15T12:00:00')).toBe('15 June 2026');
    expect(formatCardDate('2026-01-01T00:30:00')).toBe('1 January 2026');
    expect(formatCardDate('2025-12-31T23:30:00')).toBe('31 December 2025');
  });

  it('prints nothing rather than "Invalid Date"', () => {
    expect(formatCardDate('')).toBe('');
    expect(formatCardDate('not a timestamp')).toBe('');
  });
});

describe('the institutional text', () => {
  it('returns the card to the desk it names', () => {
    expect(CARD_BRANDING.notice).toContain(CARD_BRANDING.desk);
  });

  it('prints the school as the school wrote it', () => {
    // These lines are on every card the office cuts, so a keystroke here is a misprinted institute
    // - which is why they are constants and why they are worth pinning down.
    expect(CARD_SCHOOL.name).toBe('The Ripple of Hope Skills and Technology Institute Inc.');
    expect(CARD_SCHOOL.abbreviation).toBe('RH-STI');
    expect(CARD_SCHOOL.idNumber).toBe('408869');
    expect(CARD_SCHOOL.address).toBe('Symar Bldg., Vinzons Ave., Daet Camarines Norte');
    expect(CARD_SCHOOL.motto).toBe('Your Hope Beyond Your Success');
  });

  it('keeps the school number out of the student fields', () => {
    expect(CARD_BRANDING.wordmark).toBe(CARD_SCHOOL.abbreviation);
    // The only digits the institution block carries are the school's own registration number.
    expect(CARD_SCHOOL.address + CARD_SCHOOL.motto + CARD_SCHOOL.name).not.toMatch(/\d/);
  });

  it('keeps the details the school has not supplied a gap rather than an invention', () => {
    expect(BRANDING_GAP).toContain('contact number');
    expect(BRANDING_GAP).toContain('notice');
    // Nothing printed on the card is a digit, so no telephone number the school never supplied can
    // reach a student's card.
    expect(/\d/.test(CARD_BRANDING.wordmark + CARD_BRANDING.system + CARD_BRANDING.notice)).toBe(
      false,
    );
  });
});

describe('whether the pictures can be painted', () => {
  it('treats an empty sheet as settled', () => {
    expect(imagesAreSettled([])).toBe(true);
  });

  it('waits for an image that has not finished decoding', () => {
    expect(imagesAreSettled([{ complete: false, naturalWidth: 0 }])).toBe(false);
  });

  it('accepts an image with dimensions, and one that reported itself complete', () => {
    expect(imagesAreSettled([{ complete: false, naturalWidth: 400 }])).toBe(true);
    expect(imagesAreSettled([{ complete: true, naturalWidth: 0 }])).toBe(true);
  });

  it('refuses the whole sheet for one unloaded picture', () => {
    expect(
      imagesAreSettled([
        { complete: true, naturalWidth: 220 },
        { complete: false, naturalWidth: 0 },
      ]),
    ).toBe(false);
  });

  it('counts a failed load as settled, because the readiness gate already refused the card', () => {
    // complete with no width is what a refused or dead blob looks like. Waiting on it would hang
    // the Print button instead of answering it.
    expect(imagesAreSettled([{ complete: true, naturalWidth: 0 }])).toBe(true);
  });
});

describe('waiting for the sheet before printing', () => {
  // Advancing the fake clock also moves the mocked `Date.now` that the ceiling reads, which is what
  // lets a three-second bound be tested without waiting three seconds.
  async function advance(milliseconds: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(milliseconds);
  }

  it('returns immediately when the pictures are already drawn', async () => {
    vi.useFakeTimers();
    try {
      const wait = vi.fn(async () => {});
      const images: ImageState[] = [{ complete: true, naturalWidth: 220 }];

      await expect(waitForImages(() => images, wait)).resolves.toBe(true);
      expect(wait).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prints once the last picture lands', async () => {
    vi.useFakeTimers();
    try {
      let polls = 0;
      const images: ImageState[] = [
        { complete: true, naturalWidth: 220 },
        { complete: false, naturalWidth: 0 },
      ];

      const result = await waitForImages(
        () => {
          if (polls === 3) images[1] = { complete: true, naturalWidth: 90 };
          return images;
        },
        (milliseconds) => {
          polls += 1;
          expect(milliseconds).toBe(IMAGE_SETTLE_POLL_MS);
          return advance(milliseconds);
        },
      );

      expect(result).toBe(true);
      expect(polls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after the ceiling, and that is a refusal rather than a print', async () => {
    vi.useFakeTimers();
    try {
      let polls = 0;
      const result = await waitForImages(
        () => [{ complete: false, naturalWidth: 0 }],
        (milliseconds) => {
          polls += 1;
          return advance(milliseconds);
        },
      );

      expect(result).toBe(false);
      // 3000ms at 50ms a poll: the wait is bounded, so a hung request costs the operator three
      // seconds and no card stock.
      expect(polls).toBe(IMAGE_SETTLE_CEILING_MS / IMAGE_SETTLE_POLL_MS);
      expect(polls).toBe(60);
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls at the one interval it declares', async () => {
    vi.useFakeTimers();
    try {
      const seen: number[] = [];
      await waitForImages(
        () => [{ complete: false, naturalWidth: 0 }],
        (milliseconds) => {
          seen.push(milliseconds);
          return advance(milliseconds);
        },
      );

      expect(new Set(seen)).toEqual(new Set([IMAGE_SETTLE_POLL_MS]));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('whether this browser can print at all', () => {
  it('accepts a print function and refuses an absent one', () => {
    expect(browserCanPrint(() => {})).toBe(true);
    expect(browserCanPrint(undefined)).toBe(false);
    expect(browserCanPrint(null)).toBe(false);
  });
});

describe('the stylesheet contract', () => {
  const css = readFileSync(new URL('../../index.css', import.meta.url), 'utf8');

  it('is written against the class tokens the components apply', () => {
    expect(css).toContain(`.${PRINT_SHEET_CLASS}`);
    expect(css).toContain(`.${CARD_FACE_CLASS}`);
    expect(css).toContain(`.${CARD_BREAK_CLASS}`);
    expect(css).toContain(`body.${PRINT_CONTEXT_CLASS}`);
  });

  it('declares the card-sized page under the feature name', () => {
    expect(css).toContain(`@page ${CARD_PAGE_NAME}`);
    expect(css).toContain(`size: ${PAGE_SIZE_CSS}`);
    expect(css).toContain(`page: ${CARD_PAGE_NAME};`);
    // An unnamed `@page { size: ... }` would change the paper of every other print from this app.
    expect(css).not.toMatch(/@page\s*\{/);
  });

  it('sizes each face to the card in millimetres', () => {
    expect(css).toContain(`width: ${CARD_WIDTH_MM}mm`);
    expect(css).toContain(`height: ${CARD_HEIGHT_MM}mm`);
  });

  it('keeps the card backgrounds through the printer default', () => {
    expect(css).toContain('print-color-adjust: exact');
    expect(css).toContain('-webkit-print-color-adjust: exact');
  });

  it('breaks between the faces but not after the last one', () => {
    expect(css).toMatch(/\.print-id-face-break\s*\{[^}]*break-after:\s*page/);
    expect(css).toMatch(/:last-child\s*\{[^}]*break-after:\s*auto/);
  });

  it('hides the application while printing a card, and the sheet while viewing one', () => {
    expect(css).toMatch(/body\.printing-id\s*>\s*#root\s*\{[^}]*display:\s*none\s*!important/);
    expect(css).toMatch(/@media\s+screen\s*\{[^}]*\.print-id-sheet\s*\{[^}]*display:\s*none/);
    // All of it is print-only, so no other screen is ever hidden from the operator.
    expect(css.indexOf(`.${PRINT_SHEET_CLASS}`)).toBeGreaterThan(css.indexOf('@media print'));
  });
});

describe('the printed face agrees with the page box', () => {
  const face = readFileSync(
    new URL('../../components/print-id/IdCardFace.tsx', import.meta.url),
    'utf8',
  );
  const sheet = readFileSync(
    new URL('../../components/print-id/PrintSheet.tsx', import.meta.url),
    'utf8',
  );
  /** The one component draws both sides, so the source of the face holds the markup of each. */
  const back = face.slice(face.indexOf('function CardBack'));

  it('draws the face at the card size it declares', () => {
    // The face measures itself from the two constants the budget was checked against, so a geometry
    // change cannot quietly leave the stylesheet and the arithmetic behind.
    expect(face).toContain('width: `${CARD_WIDTH_MM}mm`');
    expect(face).toContain('height: `${CARD_HEIGHT_MM}mm`');
    // No literal length of the old landscape card survives as a style value. The prose is allowed to
    // name the physical card; the markup that gets printed is not.
    expect(face).not.toContain(`'85.6mm'`);
    expect(face).not.toContain(`'54mm'`);
  });

  it('locks the front the school signed off on', () => {
    // 2026-11-22: the office approved this front and asked for it as the template for every card the
    // school prints - new applications and replacements alike, since both faces of both come from the
    // one `IdCardFace`. Writing the approved numbers down here is what makes the next tweak a decision
    // someone made rather than a line that moved during a refactor.
    expect(FRONT_SLOTS_MM).toEqual({
      school: 10.5,
      motto: 4.6,
      photo: 24,
      lrn: 4.5,
      name: 4.2,
      programme: 14.5,
      signature: 15.5,
    });
    expect(FRONT_GAP_MM).toBe(0.4);
    expect(FRONT_PADDING_MM).toBe(1.5);
    expect([PHOTO_WIDTH_MM, PHOTO_HEIGHT_MM]).toEqual([20, 24]);
    // What the signed-off front spends, and the room it leaves below the last band.
    expect(FRONT_DEMAND_MM).toBeCloseTo(77.8, 6);
    expect(FRONT_ROOM_MM - FRONT_DEMAND_MM).toBeCloseTo(2.4, 6);

    const name = /slot="name"[\s\S]*?<\/Band>/u.exec(face)?.[0] ?? '';
    expect(name).toContain(`fontSize: '9.5pt'`);
    expect(name).toContain(`textTransform: 'uppercase'`);
    expect(/slot="motto"[\s\S]*?<\/Band>/u.exec(face)?.[0] ?? '').toContain(`fontSize: '6.6pt'`);
    // The five detail lines take their size from one declaration, on the component that draws them
    // rather than on the band that prints them. Twice would mean one line had quietly gone its own way.
    expect(face.match(/fontSize: '6\.8pt'/gu) ?? []).toHaveLength(1);
    // The approved pair, lighter than navy and darker than cream. The contrast test next to this one
    // is what keeps the pair readable; this is what keeps it the yellow the school chose.
    expect([SCHOOL_BAND_GROUND, SCHOOL_BAND_INK]).toEqual(['#ffd400', 'var(--color-brand-700)']);
  });

  it('sizes every band of both faces from the budget, not from its own text', () => {
    // The height each band takes is the number the arithmetic was checked against. A band that
    // decides its own height is a band that can push the signature off the bottom of the card.
    expect(face).toContain(`from '../../features/print-id/print-layout'`);
    expect(face).toContain('FRONT_SLOTS_MM[slot]');
    expect(face).toContain('BACK_SLOTS_MM[slot]');
    expect(face).toContain('data-card-slot={slot}');
    for (const slot of Object.keys(FRONT_SLOTS_MM)) {
      expect(face).toContain(`slot="${slot}"`);
    }
    for (const slot of Object.keys(BACK_SLOTS_MM)) {
      expect(back).toContain(`slot="${slot}"`);
    }
  });

  it('locks the back the school supplied', () => {
    // 2026-11-22: the reference is the plastic the office already issues, described by the sheet that
    // came with it. Seven bands in that order, and the numbers are written down so the next tweak is
    // a decision someone made.
    expect(BACK_SLOTS_MM).toEqual({
      contact: 12.5,
      emergency: 3.8,
      emergencyContact: 7,
      important: 4.2,
      notice: 18,
      year: 17.5,
      signatory: 13.5,
    });
    expect([BACK_GAP_MM, BACK_PADDING_MM]).toEqual([0.4, 1.5]);
    // What the back spends, and the room below the signatory - the front leaves 2.4 mm, and a face
    // that spent more than it was given would clip its own Principal.
    expect(BACK_DEMAND_MM).toBeCloseTo(76.5, 6);
    expect(BACK_ROOM_MM - BACK_DEMAND_MM).toBeCloseTo(3.7, 6);
    // 2026-11-23: the office read that slack as the writing sitting too high on the plastic. One line
    // of this face's own body text starts the column lower, and the whole of it comes out of the air
    // below the Principal - not out of a band, every one of which is still the height the school's
    // card was measured at. A shift bigger than the slack would push the signatory off the edge.
    expect(BACK_TOP_INSET_MM).toBeCloseTo(2.5, 6);
    expect(BACK_ROOM_MM - BACK_DEMAND_MM - BACK_TOP_INSET_MM).toBeCloseTo(1.2, 6);
    expect(face).toContain('paddingTop: `${BACK_PADDING_MM + BACK_TOP_INSET_MM}mm`');
    // Across the card: the grid is the one thing on this face set by width rather than by height, and
    // since 2026-11-23 it is set to less than the width it was given. The band clips, and a collapsed
    // table draws the outside half of its own ruling beyond the box it was laid out in, so columns
    // that exactly filled the content width printed with all four of their outside lines cut. The air
    // the box now keeps on each side is what those lines are drawn into.
    expect(BACK_STAMP_ROW_MM + BACK_STAMP_INSET_MM * 2).toBe(BACK_CONTENT_WIDTH_MM);
    expect(back).toContain('<BackBand slot="year" style={STAMP_BAND}>');

    // The order the bands print in is the reference's order, and each is a band rather than a div so
    // the budget above is the arithmetic that holds.
    const slots = [...back.matchAll(/<BackBand slot="([^"]+)"/gu)].map((match) => match[1]);
    expect(slots).toEqual(Object.keys(BACK_SLOTS_MM));

    // The two lines the student answers on the form, then the emergency block read from the account.
    expect(back).toContain('<BackLine label="Address:" value={card.address} />');
    expect(back).toContain('<BackLine label="Contact No.:" value={card.contactNumber} />');
    expect(back).toContain('<BackLine label="Contact Person:" value={card.emergencyName} />');
    expect(back).toContain('<BackLine label="Contact No.:" value={card.emergencyNumber} />');
    // A wrapped address gets a rule under every line, which is what the reference card shows.
    expect(back).toContain(`textDecoration: 'underline'`);

    // The stamp grid prints what the card carries, and nothing in the student's record. The two years
    // the school issues with are the default a card with no typed grid falls back to.
    expect(BACK_STAMP_ROWS).toEqual(['Grade 11 - 2026-2027', 'Grade 12 - 2027-2028']);
    expect(DEFAULT_STAMP_ROWS).toEqual([
      { schoolYear: 'Grade 11 - 2026-2027', firstInitials: '', secondInitials: '' },
      { schoolYear: 'Grade 12 - 2027-2028', firstInitials: '', secondInitials: '' },
    ]);
    expect(back).toContain('card.stampRows.map(');
    expect(back).toContain('{row.schoolYear}');
    expect(back).not.toContain('card.grade');

    // The signatory is the Principal the desk named, over the ink the desk drew - and the card still
    // prints no picture of a signature on this face.
    expect(back).toContain('{card.principalName}');
    expect(back).toContain('{CARD_BACK.signatoryTitle}');
    expect(back).toContain('<PrincipalSignatureInk strokes={card.principalSignature} />');
    expect(back).toContain('signaturePathData(strokes)');
    expect(back).not.toContain('signatureUrl');
    // The ink is drawn in millimetres, so the pen it is drawn with is a millimetre and not a user
    // unit a resize would rescale. A `viewBox` that did not match the box would stretch the writing.
    expect(back).toContain('width={`${PRINCIPAL_SIGNATURE_INK_MM.width}mm`}');
    expect(back).toContain('height={`${PRINCIPAL_SIGNATURE_INK_MM.height}mm`}');
    expect(back).toContain('strokeWidth={penUnits}');
    expect(back).toMatch(/penUnits = PRINCIPAL_SIGNATURE_PEN_MM/u);
    expect(PRINCIPAL_SIGNATURE_INK_MM.width / PRINCIPAL_SIGNATURE_INK_MM.height).toBeCloseTo(
      60 / 11,
      6,
    );
  });

  it('signs inside every Initials box the office aims it at', () => {
    // The officer's space is one cell of the table, so its width is the 16 mm column less the ruling on
    // both sides of it, and its height follows from the pad's aspect - the stored points are fractions
    // of one 30 x 5.5 rectangle, and a box of its own would stretch the hand that drew them.
    // The Initials column is 16 mm and not 15.9 because the inset the grid moved inside was charged to
    // the year column: the ink has 0.4 mm of clearance to its rules, and that is all of it.
    expect(BACK_STAMP_COLUMNS_MM).toEqual({ schoolYear: 17.8, initials: 16 });
    expect(OIC_SIGNATURE_INK_MM.width).toBe(BACK_STAMP_COLUMNS_MM.initials - 0.2 * 2);
    expect(OIC_SIGNATURE_INK_MM.width).toBe(15.6);
    expect(OIC_SIGNATURE_INK_MM.height).toBe(2.86);
    expect(OIC_SIGNATURE_INK_MM.width / OIC_SIGNATURE_INK_MM.height).toBeCloseTo(60 / 11, 6);
    // The box is 0.52 of the pad, and a scale takes the stroke width with it: the pen has to be stated
    // in the viewBox's own units at the size that survives the shrink, or the mark the office signs is
    // a third of the width the card prints.
    expect(OIC_SIGNATURE_PEN_UNITS).toBeCloseTo(PRINCIPAL_SIGNATURE_PEN_MM / (15.6 / 30), 12);
    // The measure itself, because it is the number the owner moves: 0.6 mm less one point, and a point
    // is 25.4 / 72 = 0.3528 mm, so 0.6 - 0.3528 = 0.2472 -> 0.247 (2026-11-23). Both hands read it, so
    // one line is the whole thinning.
    expect(PRINCIPAL_SIGNATURE_PEN_MM).toBe(0.247);

    // Inside the grid, not over it: the ink is a cell's own child, so nothing measures it against the
    // band or the card, and the box it lands in is the box the office named.
    expect(back).toContain('{signed ? <OicSignatureInk strokes={ink} /> : row[column]}');
    expect(back).toContain('const signed = ink !== null && isChosenOicCell(card, index, column);');
    // Every box the office checked, not the row it sits in: a mark that matched only the row would print
    // in both Initials columns, which is the behaviour the office asked to replace.
    expect(back).toContain(
      'return card.oicCells.some((cell) => sameOicCell(cell, { row, column }));',
    );
    expect(back).toContain('data-card-oic-cell={signed ? ');
    expect(back).toContain('...(signed ? SIGNED_STAMP_CELL : null)');
    expect(back).toMatch(/const SIGNED_STAMP_CELL: CSSProperties = \{ padding: 0 \};/u);
    expect(back).toContain('<InkPath strokes={strokes} penUnits={OIC_SIGNATURE_PEN_UNITS} />');
    // The old absolutely-positioned layer is gone, and with it the containing block it needed.
    expect(back).not.toContain('OIC_INK_OVERLAY');
    expect(back).not.toContain('OIC_INK_PLACE_MM');
    expect(back).not.toMatch(/const STAMP_BAND: CSSProperties = \{\s*position: 'relative',/u);

    // The School Year column is never askable, so the only cells that can hold the mark are the pair of
    // Initials ones - and neither becomes a fourth column: three cells per row is still the table.
    expect(back).toContain('{OIC_SIGNABLE_COLUMNS.map((column) => {');
    expect(back).toContain('row[column]');
    expect(back.match(/<OicSignatureInk/gu)).toHaveLength(1);

    // Both hands print from the card's own geometry, and each carries a name a stylesheet, a screen
    // reader or the person checking paper cannot mix up.
    expect(back).toContain('aria-label="Signature of the Officer in Charge"');
    expect(back.match(/data-card-ink="/gu)).toHaveLength(2);
    // A school that has not signed gets the grid it always got, typed initials and all.
    expect(back).toContain('const ink = card.oicSignature;');
  });

  it('prints the back institution text from the constants', () => {
    // The warning, the validity sentence and the headings are identical on every card, so a copy of
    // them typed into the markup is a copy that can go out of date without anything noticing - and
    // this one would go out of date onto plastic.
    expect(back).toContain('{CARD_BACK.contactHeading}');
    expect(back).toContain('{CARD_BACK.emergencyHeading}');
    expect(back).toContain('{CARD_BACK.importantHeading}');
    expect(back).toContain('{CARD_BACK.notice}');
    expect(back).toContain('{CARD_BACK.validity}');
    expect(back).toContain('{CARD_BACK.schoolYearHeading}');
    expect(back).toContain('{CARD_BACK.initialsHeading}');
    // The school's name appears on this face only inside the notice the constant carries, never as
    // text typed here, and never with the reference sheet's typing errors.
    expect(back).not.toMatch(/TRANSFERRABLE|Sills|calid|initialed/);
    expect(CARD_BACK.notice).toContain('NON-TRANSFERABLE');
    expect(CARD_BACK.notice).toContain('Skills and Technology Institute');
    // The generic notice the back printed before the school supplied its own is gone from the face.
    expect(back).not.toContain('CARD_BRANDING');
  });

  it('applies the class tokens the print rules key on', () => {
    expect(face).toContain('CARD_FACE_CLASS');
    expect(face).toContain('CARD_BREAK_CLASS');
    expect(sheet).toContain('PRINT_SHEET_CLASS');
    expect(sheet).toContain('createPortal');
  });

  it('measures the card in millimetres and the type in points', () => {
    // A rem-based layout would print at whatever the grid happened to reach, not at 54mm x 85.6mm.
    expect(face).toMatch(/'[\d.]+mm'/);
    expect(face).toMatch(/'[\d.]+pt'/);
    expect(face).not.toMatch(/'[\d.]+rem'/);
  });

  it('shows what is missing instead of printing a blank square', () => {
    expect(face).toContain('Photograph missing');
    expect(face).toContain('Signature missing');
  });

  it('draws the signature at the ink size and frames it with the strip', () => {
    // Two boxes, deliberately: the strip is the space the desk sees and the card reserves, the ink is
    // the picture inside it. One size for both is the signature printed edge to edge.
    expect(face).toContain('width: `${SIGNATURE_BOX_MM.width}mm`');
    expect(face).toContain('height: `${SIGNATURE_BOX_MM.height}mm`');
    expect(face).toContain('width: `${SIGNATURE_INK_MM.width}mm`');
    expect(face).toContain('height: `${SIGNATURE_INK_MM.height}mm`');
  });

  it('prints the signature as the writing, not as a sheet of paper', () => {
    // The pad exports over white and an uploaded signature is a photograph of a page, so the picture
    // arrives with a background of its own. Multiplying it onto the card's own surface keeps the
    // strokes and drops the paper; the strip is painted the same surface, so even a printer that
    // ignores the blend shows no pale box on the front.
    expect(SIGNATURE_BLEND).toBe('multiply');
    expect(SIGNATURE_GROUND).toBe('var(--color-surface)');
    expect(face).toContain('background: SIGNATURE_GROUND');
    expect(face).toContain('mixBlendMode: SIGNATURE_BLEND');
    // Once, on the front. The Principal's signature on the back is the desk's own ink - strokes, drawn
    // straight onto the card - and a stroke has no paper background to knock out.
    expect(face.match(/mixBlendMode: SIGNATURE_BLEND/gu)).toHaveLength(1);
  });

  it('places every picture it prints with the shared transform', () => {
    // The numbers on the row mean one movement, decided in `card-framing.ts` and applied here, so
    // the preview the desk drags in and the sheet that goes to the printer cannot disagree about
    // where the face ended up. A re-derived geometry in this file is the defect this pins out.
    expect(face).toMatch(/import \{[^}]*cardFramingTransform[^}]*\} from '@rh-sti\/shared'/su);
    expect(face).toContain('transform: cardFramingTransform(framing)');
    expect(face).toContain("transformOrigin: 'center'");
    // No transform string is written here, because a second copy of the arithmetic is a second
    // answer to where the face sits - and this one would not be the one the row stores.
    expect(face).not.toMatch(/translate\(/);
    // Two pictures get placed, both on the front: the photograph and the signature. The back of the
    // school's reference card prints text and rules only, so a third here would be a picture that
    // ignores what the desk saved.
    expect(face.match(/framingStyle\(card\./gu)).toHaveLength(2);
    // And the face reads both framings off the data, not off a record it would have to re-fetch.
    expect(face).toContain('framingStyle(card.photoFraming)');
    expect(face).toContain('framingStyle(card.signatureFraming)');
  });

  it('names the two pictures it places, so the desk can point at one', () => {
    // The attribute is the whole seam between the screen and the face: the desk's pointer asks the
    // card which picture it landed on rather than guessing from a click position. The back carries no
    // attribute because it carries no upload to place - its signature is vector ink the desk draws in a
    // pad beside the card, and a pointer that landed on the card would frame nothing.
    expect(face.match(/data-card-picture="photo"/gu)).toHaveLength(1);
    expect(face.match(/data-card-picture="signature"/gu)).toHaveLength(1);
    expect(back.match(/data-card-picture/gu)).toBeNull();
  });

  it('prints the school block from the constants, not from text typed into the markup', () => {
    // The name, the school's own number and the motto are the same on every card, and a second copy
    // of them in the component is a copy that can go out of date without anything noticing.
    expect(face).toContain('{CARD_SCHOOL.name} ({CARD_SCHOOL.abbreviation})');
    expect(face).toContain('{CARD_SCHOOL.idNumberLabel} {CARD_SCHOOL.idNumber}');
    expect(face).toContain('{CARD_SCHOOL.address}');
    expect(face).toContain('{CARD_SCHOOL.motto}');
    // The school's own registration number is the only digit the institution block may print.
    expect(face).not.toMatch(/408869|Symar Bldg|Ripple of Hope|Hope Beyond/);
  });

  it('prints the seal the institute supplied, cropped to its own bounds', () => {
    // The artwork arrived as 979 x 1606 with the mark floating in a transparent field. Printed as it
    // came, the seal would fill two thirds of its box and the rest of the box would be the canvas it
    // landed on; the asset on disk is the crop, and a square crop is what lets an 8 mm box print an
    // 8 mm seal.
    const seal = readFileSync(new URL('../../assets/rh-sti-seal.png', import.meta.url));
    expect(seal.readUInt32BE(16)).toBe(seal.readUInt32BE(20));
    expect(seal.readUInt32BE(16)).toBeLessThan(979);
    // Colour type 6 is RGBA. The field around the ring carries no background of its own, so the band's
    // own colour prints through it instead of the seal arriving as a white square on a coloured strip.
    expect(seal[25]).toBe(6);
    // And the face draws that file, rather than the monogram that stood in for it until it came.
    expect(face).toContain("from '../../assets/rh-sti-seal.png'");
    expect(face).toContain('src={schoolSealUrl}');
  });

  it('lays the school artwork behind the front, not over it', () => {
    // The art arrives 979 x 1607 and the card is 54 x 85.6, so the two boxes disagree by three and a
    // half percent. `cover` resolves that by cropping the design; `fill` would resolve it by
    // stretching the picture, and `contain` would leave the card's own white edge showing.
    expect(face).toContain("from '../../assets/rh-sti-card-background.png'");
    expect(face).toContain('src={cardBackgroundUrl}');
    expect(face).toContain(`objectFit: 'cover'`);
    expect(face).not.toContain(`objectFit: 'fill'`);
    // An article of the face, so the print gate's image sweep sees it; a stylesheet background would
    // have been asked to print while it was still arriving.
    expect(face).not.toContain('backgroundImage');
    // The order the two are painted in is the whole of the request: art behind, text in front. A
    // positioned image paints above ordinary in-flow content, so the column has to be lifted.
    const background_layer = /const CARD_BACKGROUND[^}]+zIndex: (\d+)/u.exec(face)?.[1];
    const column_layer = /const FRONT_COLUMN[^}]+zIndex: (\d+)/u.exec(face)?.[1];
    expect(Number(column_layer)).toBeGreaterThan(Number(background_layer));
    // Only on the front. The school's reference back is plain paper with printed rules, and the art
    // is a front design.
    expect(face).toContain("face === 'front'");
    expect(back.match(/cardBackgroundUrl/gu)).toBeNull();
  });

  it('frames the student picture with a border of its own', () => {
    // The desk asked for a border on the picture, not on the card. The photo sits in `IMAGE_BOX`, whose
    // hairline frame it now replaces with the school's navy ink; the width is inside the box's own
    // budget because `IMAGE_BOX` is border-box, so the printed face keeps the millimetres the slot gave
    // it. Only the front photo gets this - the signature strip keeps the plain hairline box, and the
    // back frames no upload at all: the only ink on it is the Principal's, which the desk drew rather
    // than a picture somebody cropped.
    const box = /slot="photo"[\s\S]*?data-card-picture="photo"/u.exec(face)?.[0] ?? '';
    expect(box).toContain('border: `0.25mm solid ${SCHOOL_BAND_INK}`');
    // The whole-card frame the desk did not want is gone from the face entirely.
    expect(face).not.toContain('data-card-frame');
    expect(face).not.toContain('CARD_FRAME');
  });

  it('prints the institution block on the school yellow, in ink that survives it', () => {
    // The band's colour is the request; the ink is what the colour makes necessary. The pair is judged
    // by the same arithmetic a reader's eye follows, against the theme file the token is read from, so
    // neither half can be changed alone into a school name nobody can read at 6pt on plastic.
    const theme = readFileSync(new URL('../../index.css', import.meta.url), 'utf8');
    const token = /var\(--color-([a-z0-9-]+)\)/u.exec(SCHOOL_BAND_INK)?.[1];
    const ink = new RegExp(`--color-${token}: (#[0-9a-f]{6})`, 'u').exec(theme)?.[1];
    if (!token || !ink) throw new Error(`SCHOOL_BAND_INK does not name a colour in the theme`);
    expect(contrastRatio(SCHOOL_BAND_GROUND, ink)).toBeGreaterThanOrEqual(4.5);
    // And the old white type is the thing that would have failed on this ground.
    expect(contrastRatio(SCHOOL_BAND_GROUND, '#ffffff')).toBeLessThan(3);
    // The face reads both off the constants, so the pair cannot be split by editing one of them.
    expect(face).toContain('background: SCHOOL_BAND_GROUND');
    expect(face).toContain('color: SCHOOL_BAND_INK');
  });

  it('prints the student number as the first line of the details block, bold', () => {
    // The desk took the number out of its own box and set it at the head of the Grade / Section /
    // Tracks / Cluster block, so it reads with the student's other details rather than in a framed
    // band of its own. It is bold, at the same point size as the lines under it, and the boxed band
    // is gone.
    const programme = /slot="programme"[\s\S]*?<\/Band>/u.exec(face)?.[0] ?? '';
    const lines = [...programme.matchAll(/<DetailLine label="([^"]+)"([^>]*)\/>/gu)].map((m) => ({
      label: m[1] ?? '',
      rest: m[2] ?? '',
    }));
    expect(lines.map((line) => line.label)).toEqual([
      'Student No.',
      'Grade',
      'Section',
      'Tracks',
      'Cluster',
    ]);
    expect(lines[0]?.rest).toContain('bold');
    // The block reads the way the name above it does: centred across the card, not hung on the left.
    expect(programme).toContain(`textAlign: 'center'`);
    // No separate boxed band survives the move.
    expect(face).not.toContain('slot="studentNumber"');
    // Bold weight is applied to the value only through the DetailLine's own `bold` flag.
    expect(face).toMatch(/function DetailLine[\s\S]*?fontWeight: 700/u);
  });

  it('prints the picture the desk typed and the number the desk typed', () => {
    expect(face).toContain('LRN No.');
    expect(face).toContain('card.lrn');
    expect(face).toContain('<DetailLine label="Grade" value={card.grade} />');
    expect(face).toContain('<DetailLine label="Section" value={card.section} />');
    // The address left the front for its back, so the front prints neither the line nor its band -
    // and the back prints both, which is where the value goes now.
    const front = face.slice(0, face.indexOf('function CardBack'));
    expect(front).not.toContain('card.address');
    expect(front).not.toContain('slot="address"');
    expect(back).toContain('value={card.address}');
  });

  it('draws the student number as a code in the corner beside the signature', () => {
    // The code is a second copy of the number the card prints in text, so the face asks the encoder for
    // the symbol and draws exactly what comes back - and a card with no number shows an empty box
    // rather than a code of something nearby. It shares the front's last band rather than taking one,
    // which is what buys it the height to stay square, and the row's gap is the constant the
    // across-the-card arithmetic already added up.
    expect(face).toContain('studentNumberMatrix(card.studentNumber)');
    expect(face).toContain('d={qrPathData(qr)}');
    expect(face).toContain('viewBox={`0 0 ${qr.modules} ${qr.modules}`}');
    // The corner's size is spent on the panel, and the panel is the box the row is measured against.
    expect(face).toContain('width: `${QR_BOX_MM}mm`');
    expect(face).toContain('aria-label={`QR code of Student No.');
    expect(face).toContain('No number to encode');
    expect(face).toContain('gap: `${FRONT_ROW_GAP_MM}mm`');
    expect(face).not.toContain('slot="qr"');
  });

  it('prints the code on white, with the frame as the measured box', () => {
    // The panel is what the budget spends; the symbol is what the camera reads. Both are constants, so
    // neither is a number only this test knows, and the white is literal `#ffffff` for the same reason
    // the modules are literal black: it is the one pair of colours on the card a machine judges.
    expect(face).toContain("background: '#ffffff'");
    expect(face).toContain('padding: `${QR_QUIET_ZONE_MM}mm`');
    expect(face).toContain('width={`${QR_SYMBOL_MM}mm`}');
    expect(face).toContain('height={`${QR_SYMBOL_MM}mm`}');
    // The panel's own box is border-box, or the padding sits outside the 15 mm the row paid for.
    expect(face).toMatch(/const QR_PANEL: CSSProperties = \{[\s\S]*?boxSizing: 'border-box'/u);
  });

  it('prints the code as a vector, because a resampled picture is a code that will not scan', () => {
    // A PNG of a symbol is rescaled by the printer and the resampling rounds module edges into grey,
    // which a reader survives at a screen size and not at half a millimetre. `crispEdges` and a
    // viewBox in module units are the two things that keep one printed dot per module.
    expect(face).toContain('shapeRendering="crispEdges"');
    expect(face).toContain('fill="#000000"');
    expect(face).not.toMatch(/data:image\/(png|gif)|createDataURL/u);
  });

  it('prints the programme under the questions the form asks', () => {
    // The card is the document the school keeps, so a caption renamed on the form and not on the
    // face would print an answer under a question nobody asked - in the wrong order besides.
    const order = ['Grade', 'Section', 'Tracks', 'Cluster'].map((label) =>
      face.indexOf(`<DetailLine label="${label}"`),
    );

    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(face).not.toContain('Course / program');
  });

  it('labels both faces so one side can be printed alone', () => {
    expect(face).toContain('data-card-face={face}');
    expect(sheet).toContain('facesFor(target)');
  });
});

describe('status coverage', () => {
  it('answers for every status the vocabulary names', () => {
    for (const status of ID_RECORD_STATUSES as readonly IdRecordStatus[]) {
      expect(printGateFor(record({ status })).allowed).toBeTypeOf('boolean');
      expect(cardSituation(record({ status }))).toContain('card');
    }
  });
});
