import { describe, expect, it } from 'vitest';

import {
  DEFAULT_OIC_SIGNATURE_CELLS,
  EMPTY_CARD_BACK_DEFAULTS,
  MAX_SIGNATURE_STROKES,
  type CardBackDefaults,
  type CardStampRow,
  type OicSignatureCell,
  type PrincipalSignature,
  type SignaturePoint,
  type SignatureStroke,
} from '@rh-sti/shared';

import type { WireIdRecordQueueItem } from '../id-records/types';
import {
  appendStroke,
  cardBackIsDirty,
  cardBackRequestBody,
  dropLastStroke,
  EMPTY_STANDING_BACK_DRAFT,
  isDrawableStroke,
  principalNameToStore,
  signaturePathData,
  signatureToStore,
  signatureViewBox,
  STAMP_CELLS,
  stampRowWith,
  stampRowsToStore,
  standingBackIsDirty,
  standingBackRequestBody,
  standingDeskFrom,
  toggleOicCell,
  type StandingBackDraft,
  unitPointFromDrag,
} from './card-back-desk';
import {
  CARD_BACK,
  type CardFaceData,
  DEFAULT_STAMP_ROWS,
  PRINCIPAL_SIGNATURE_INK_MM,
} from './print-layout';

/**
 * What a drag on a pad becomes, and what a save has to carry.
 *
 * The screen can get these wrong in ways that only show up on paper: a point measured against the
 * wrong edge of the pad lands the signature a few millimetres off the rule; a stroke width written in
 * scaled user units prints a brush instead of a pen; a name typed and erased leaves a save button that
 * promises a change the row will not make. Every arithmetic answer the desk cannot decide by itself is
 * here, so the component can be a pointer listener and nothing more.
 */

const PAD = { left: 100, top: 50, width: 200, height: 110 };

function point(x: number, y: number): SignaturePoint {
  return { x, y };
}

const FIRST: SignatureStroke = [point(0, 0), point(0.5, 0.25)];
const SECOND: SignatureStroke = [point(0.5, 0.75), point(1, 1)];
const INK: PrincipalSignature = [FIRST, SECOND];

/** The whole of a `WireIdRecordQueueItem` this module reads: its stored back. */
function record(cardBack: WireIdRecordQueueItem['cardBack']): WireIdRecordQueueItem {
  return { cardBack } as WireIdRecordQueueItem;
}

const STANDING = record({
  principalName: null,
  principalSignature: null,
  stampRows: null,
});

describe('a point touched on the pad', () => {
  it('is a fraction of the pad that drew it', () => {
    // Halfway across a 200px pad and a quarter down a 110px one, whatever the pad's position on
    // the screen - which is why the origin is subtracted before the divide, not after.
    expect(unitPointFromDrag(PAD, { clientX: 200, clientY: 77.5 })).toEqual({ x: 0.5, y: 0.25 });
  });

  it('measures each axis against its own edge', () => {
    // The pad is 200px across and 110px down, so 55px travelled is the whole height halved where the
    // same 55px across would be a quarter of the width. One measure for both axes would put the ink
    // somewhere other than under the pen.
    const down = unitPointFromDrag(PAD, { clientX: 100, clientY: 105 });
    expect(down).toEqual({ x: 0, y: 0.5 });
  });

  it('keeps a finger that slid off the edge inside the column', () => {
    // A negative fraction is a value the route refuses and the CHECK rejects; a card whose save
    // failed after the desk signed it is the worst outcome at a printing counter.
    expect(unitPointFromDrag(PAD, { clientX: 0, clientY: 500 })).toEqual({ x: 0, y: 1 });
  });

  it('quantizes on the way in, so the preview and the card read the same numbers', () => {
    // A third of the way across cannot be held exactly. Four decimals is the storage rule, and the
    // service rounds a second time - rounding a rounded value is the identity, so neither side of the
    // seam can disagree about where the pen went.
    expect(unitPointFromDrag(PAD, { clientX: 100 + 200 / 3, clientY: 50 })).toEqual({
      x: 0.3333,
      y: 0,
    });
  });

  it('refuses a pad that has not been measured', () => {
    // Division by the width of a box that has no width is `Infinity`, and `Infinity` is not a unit.
    expect(
      unitPointFromDrag({ left: 0, top: 0, width: 0, height: 10 }, { clientX: 4, clientY: 4 }),
    ).toBeNull();
  });
});

describe('the ink as the geometry that draws it', () => {
  it('opens a box in millimetres, so the pen is in real units', () => {
    expect(signatureViewBox()).toBe(
      `0 0 ${PRINCIPAL_SIGNATURE_INK_MM.width} ${PRINCIPAL_SIGNATURE_INK_MM.height}`,
    );
    expect(signatureViewBox()).toBe('0 0 30 5.5');
  });

  it('maps a fraction of the pad onto the printed box', () => {
    // The multiply is the whole of the transformation, and it happens here rather than by scaling an
    // `<svg>` because a `stroke-width` in user units would be scaled by that same viewBox.
    expect(signaturePathData([[point(0, 0), point(0.5, 0.25)]])).toBe('M 0 0 L 15 1.375');
    expect(signaturePathData([SECOND])).toBe('M 15 4.125 L 30 5.5');
  });

  it('lifts the pen between strokes', () => {
    // One continuous path would print a line back across the card between the last flourish and the
    // next one - a signature with a stroke through it that nobody drew.
    expect(signaturePathData(INK)).toBe('M 0 0 L 15 1.375 M 15 4.125 L 30 5.5');
  });

  it('rounds to a micron, which is finer than the pad resolves', () => {
    // A stored quarter of the way across a 30mm box is 7.5mm and nothing needs rounding; a third, the
    // value the pad actually keeps, is 9.999mm. Anything the third decimal place could disagree about
    // is smaller than the pen stroke drawn over it.
    expect(signaturePathData([[point(0.25, 0), point(0.3333, 1)]])).toBe('M 7.5 0 L 9.999 5.5');
  });
});

describe('the strokes the pad keeps', () => {
  it('keeps a line and drops a tap', () => {
    // One point is a click, and a click is not handwriting. The route's CHECK wants two points at
    // least, so a pad that stored a tap would refuse its own save.
    expect(isDrawableStroke([point(0.5, 0.5)])).toBe(false);
    expect(isDrawableStroke(FIRST)).toBe(true);
  });

  it('stops taking ink once the card is full', () => {
    // Sixty strokes is the ceiling the route enforces. A pad that drew a sixty-first would be
    // offering an edit that cannot be saved, so the extra stroke is refused where the desk made it.
    const full: PrincipalSignature = Array.from({ length: MAX_SIGNATURE_STROKES }, () => FIRST);
    const at = appendStroke(full, SECOND);

    expect(at).toHaveLength(MAX_SIGNATURE_STROKES);
    expect(at).toBe(full);
  });

  it('undoes the last stroke and nothing else', () => {
    expect(dropLastStroke(INK)).toEqual([FIRST]);
    expect(dropLastStroke([])).toEqual([]);
  });
});

describe('the grid, one cell at a time', () => {
  it('replaces the cell it was told to and travels the rest unchanged', () => {
    // The grid saves as a whole, so a keystroke in an initials box must carry the school year beside
    // it untouched - and must not be able to overwrite it.
    const rows = stampRowWith(DEFAULT_STAMP_ROWS, 0, 'firstInitials', 'A.D.');

    expect(rows[0]).toEqual({
      schoolYear: 'Grade 11 - 2026-2027',
      firstInitials: 'A.D.',
      secondInitials: '',
    });
    expect(rows[1]).toEqual(DEFAULT_STAMP_ROWS[1]);
    expect(DEFAULT_STAMP_ROWS[0]).not.toHaveProperty('firstInitials', 'A.D.');
  });

  it('keys each edit by the cell, so the three columns keep their own answers', () => {
    const rows = stampRowWith(
      stampRowWith(DEFAULT_STAMP_ROWS, 1, 'secondInitials', 'R.S.'),
      1,
      'schoolYear',
      'Grade 12 - 2028-2029',
    );

    expect(rows[1]).toEqual({
      schoolYear: 'Grade 12 - 2028-2029',
      firstInitials: '',
      secondInitials: 'R.S.',
    });
    expect(STAMP_CELLS).toEqual(['schoolYear', 'firstInitials', 'secondInitials']);
  });
});

describe('what is worth storing', () => {
  it('stores nothing for a value equal to the school’s standing card', () => {
    // The rule the framing already follows: a card that says what every card says keeps no decision
    // of its own, so a later change to the school's default reaches it.
    expect(principalNameToStore('')).toBeNull();
    expect(principalNameToStore('   ')).toBeNull();
    expect(principalNameToStore(CARD_BACK.signatory)).toBeNull();
    expect(principalNameToStore(`  ${CARD_BACK.signatory}  `)).toBeNull();
  });

  it('stores the name the desk meant, trimmed', () => {
    expect(principalNameToStore('  Atty. Perla T. Villanueva ')).toBe('Atty. Perla T. Villanueva');
  });

  it('stores the grid only when a row was overtyped', () => {
    expect(stampRowsToStore(DEFAULT_STAMP_ROWS, EMPTY_CARD_BACK_DEFAULTS)).toBeNull();

    const typed: readonly CardStampRow[] = stampRowWith(
      DEFAULT_STAMP_ROWS,
      0,
      'schoolYear',
      'Grade 11 - 2027-2028',
    );
    expect(stampRowsToStore(typed, EMPTY_CARD_BACK_DEFAULTS)).toBe(typed);
  });

  it('stores the school’s own term as nothing on the card', () => {
    // The office types a school year once now, in the standing panel. A desk that re-typed it into one
    // card's box decided nothing about that card, and a row that stored it would keep last term's years
    // when the school names the next ones.
    const typed: readonly CardStampRow[] = stampRowWith(
      DEFAULT_STAMP_ROWS,
      0,
      'schoolYear',
      'Grade 11 - 2027-2028',
    );
    const school: CardBackDefaults = { ...EMPTY_CARD_BACK_DEFAULTS, stampRows: typed };

    expect(stampRowsToStore(typed, school)).toBeNull();
    expect(stampRowsToStore(DEFAULT_STAMP_ROWS, school)).toBe(DEFAULT_STAMP_ROWS);
  });

  it('stores an empty pad as no signature at all', () => {
    // `null` is what an unsigned rule looks like to the card; `[]` is a thing the card would have to
    // know how to draw, and the answer it needs is "print no ink".
    expect(signatureToStore([], EMPTY_CARD_BACK_DEFAULTS)).toBeNull();
    expect(signatureToStore(null, EMPTY_CARD_BACK_DEFAULTS)).toBeNull();
    expect(signatureToStore(INK, EMPTY_CARD_BACK_DEFAULTS)).toBe(INK);
  });

  it('stores the school’s own hand as nothing on the card', () => {
    // The whole of why the school can sign once: the card the desk edits *shows* the standing ink, so a
    // save built from what the panel displays would copy that hand onto the row - and every one of
    // those rows would still print the old Principal the year the school signs a new one.
    const school: CardBackDefaults = { ...EMPTY_CARD_BACK_DEFAULTS, principalSignature: INK };

    expect(signatureToStore(INK, school)).toBeNull();
    expect(
      signatureToStore(
        INK.map((stroke) => stroke.map((p) => ({ ...p }))),
        school,
      ),
    ).toBeNull();
    expect(signatureToStore([SECOND], school)).toEqual([SECOND]);
  });

  it('sends all three fields every time', () => {
    // A key left out and a key set to `null` are different answers here. The desk knows which it
    // means for each field, so it says all three and the card cannot end up with this save's name and
    // a save from three minutes ago's ink.
    const body = cardBackRequestBody(
      {
        principalName: CARD_BACK.signatory,
        principalSignature: null,
        stampRows: DEFAULT_STAMP_ROWS,
      } as CardFaceData,
      EMPTY_CARD_BACK_DEFAULTS,
    );

    expect(body).toEqual({ principalName: null, principalSignature: null, stampRows: null });
    expect(Object.keys(body).sort()).toEqual(['principalName', 'principalSignature', 'stampRows']);
  });
});

describe('whether there is anything this card does not already store', () => {
  const standing = {
    principalName: CARD_BACK.signatory,
    principalSignature: null,
    stampRows: DEFAULT_STAMP_ROWS,
  } as CardFaceData;

  it('says nothing to save for a card nobody has written on', () => {
    expect(cardBackIsDirty(STANDING, standing, EMPTY_CARD_BACK_DEFAULTS)).toBe(false);
  });

  it('says nothing to save for a name typed and erased', () => {
    // The card it would write is the card the office is looking at. A button that lies about having
    // saved something is worse at a printing counter than one that is disabled.
    expect(
      cardBackIsDirty(STANDING, { ...standing, principalName: '  ' }, EMPTY_CARD_BACK_DEFAULTS),
    ).toBe(false);
    expect(
      cardBackIsDirty(
        STANDING,
        { ...standing, principalName: ' Atty. X ' },
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(true);
  });

  it('sees a decision the row does not hold', () => {
    const signed = record({
      principalName: null,
      principalSignature: INK,
      stampRows: null,
    });
    // An unsigned card in front of a row that holds ink is a change: the desk cleared the pad.
    expect(cardBackIsDirty(signed, standing, EMPTY_CARD_BACK_DEFAULTS)).toBe(true);
    expect(
      cardBackIsDirty(signed, { ...standing, principalSignature: INK }, EMPTY_CARD_BACK_DEFAULTS),
    ).toBe(false);
  });

  it('settles the Save button when the same gesture is drawn twice', () => {
    // The stored ink is quantized and the pad quantized before it sends, so an identical signature
    // redrawn from the row's own numbers is not a change - or the button would never go back to sleep.
    const stored = record({
      principalName: null,
      principalSignature: INK,
      stampRows: null,
    });
    const redrawn: PrincipalSignature = INK.map((stroke) => stroke.map((p) => ({ ...p })));

    expect(
      cardBackIsDirty(
        stored,
        { ...standing, principalSignature: redrawn },
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(false);
  });

  it('treats an overtyped year as a decision and the standing two years as not', () => {
    expect(
      cardBackIsDirty(
        STANDING,
        {
          ...standing,
          stampRows: stampRowWith(DEFAULT_STAMP_ROWS, 0, 'secondInitials', 'J.P.'),
        },
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(true);

    const withRows = record({
      principalName: null,
      principalSignature: null,
      stampRows: DEFAULT_STAMP_ROWS,
    });
    // Standing rows and rows equal to the standing ones print the same card, so the second save would
    // be a write that changes nothing on a card that has already been handed over once.
    expect(cardBackIsDirty(withRows, standing, EMPTY_CARD_BACK_DEFAULTS)).toBe(false);
  });

  it('leaves a card that only inherits alone', () => {
    // The requirement the feature exists for, stated as a button: the school signed on a Monday, the
    // desk prints a hundred cards on a Tuesday, and not one of those cards is waiting to be saved or
    // ends up holding its own copy of the school's hand.
    const school: CardBackDefaults = {
      principalSignature: INK,
      oicSignature: [SECOND],
      stampRows: stampRowWith(DEFAULT_STAMP_ROWS, 0, 'schoolYear', 'Grade 11 - 2027-2028'),
      oicCells: null,
    };
    const inheriting: CardFaceData = {
      ...standing,
      principalSignature: INK,
      stampRows: school.stampRows!,
    };

    expect(cardBackIsDirty(STANDING, inheriting, school)).toBe(false);
    expect(cardBackRequestBody(inheriting, school)).toEqual({
      principalName: null,
      principalSignature: null,
      stampRows: null,
    });
  });
});

describe('the school’s own back', () => {
  const term: readonly CardStampRow[] = stampRowWith(
    DEFAULT_STAMP_ROWS,
    0,
    'schoolYear',
    'Grade 11 - 2027-2028',
  );
  /** Boxes the standing default does *not* pick: the second row, the column furthest from the year. */
  const OIC_CELLS: readonly OicSignatureCell[] = [{ row: 1, column: 'secondInitials' }];
  const signed: CardBackDefaults = {
    principalSignature: INK,
    oicSignature: [SECOND],
    stampRows: term,
    oicCells: OIC_CELLS,
  };

  it('shows an empty pad and the printed years for a school that stored nothing', () => {
    // The panel is boxes the office looks at, so it has no absences in it: an unsigned school is an
    // empty pad, which is what the save below turns back into `null`. A school that never chose a box
    // gets the one the paper has always been signed in.
    expect(standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, EMPTY_STANDING_BACK_DRAFT)).toEqual({
      principalSignature: [],
      oicSignature: [],
      stampRows: DEFAULT_STAMP_ROWS,
      oicCells: DEFAULT_OIC_SIGNATURE_CELLS,
    });
  });

  it('shows what the record holds, and only what the desk typed over it', () => {
    expect(standingDeskFrom(signed, {})).toEqual({
      principalSignature: INK,
      oicSignature: [SECOND],
      stampRows: term,
      oicCells: OIC_CELLS,
    });
    expect(standingDeskFrom(signed, { oicSignature: [] })).toEqual({
      principalSignature: INK,
      oicSignature: [],
      stampRows: term,
      oicCells: OIC_CELLS,
    });
  });

  it('follows the record under a desk that never touched a field', () => {
    // The standing ink is polled, so a colleague can sign in the middle of this office's edit. The one
    // hand this panel never saves over is the one it was not asked about.
    const colleague = { ...signed, principalSignature: [SECOND] };

    expect(standingDeskFrom(colleague, { oicSignature: INK })).toEqual({
      principalSignature: [SECOND],
      oicSignature: INK,
      stampRows: term,
      oicCells: OIC_CELLS,
    });
  });

  it('saves an empty pad and the printed years as no standing answer at all', () => {
    expect(
      standingBackRequestBody({
        principalSignature: [],
        oicSignature: [],
        stampRows: DEFAULT_STAMP_ROWS,
        oicCells: DEFAULT_OIC_SIGNATURE_CELLS,
      }),
    ).toEqual(EMPTY_CARD_BACK_DEFAULTS);
  });

  it('saves both hands, the box and the term the office named', () => {
    const justSigned: StandingBackDraft = {
      principalSignature: INK,
      oicSignature: [SECOND],
      stampRows: term,
      oicCells: OIC_CELLS,
    };

    expect(standingBackRequestBody(standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, justSigned))).toEqual(
      signed,
    );
  });

  it('saves the boxes the office chose and no box at all for the default one', () => {
    // The same standing-default rule as the ink: a school that leaves the mark in the first Initials
    // cell of the first row stores nothing, so the box it prints keeps following whatever the paper
    // was drawn with. Moving it, or adding a second one, is the answer that has to travel.
    const bothRows: readonly OicSignatureCell[] = [
      { row: 0, column: 'firstInitials' },
      { row: 1, column: 'secondInitials' },
    ];

    expect(
      standingBackRequestBody(standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, { oicCells: OIC_CELLS })),
    ).toEqual({ ...EMPTY_CARD_BACK_DEFAULTS, oicCells: OIC_CELLS });
    expect(
      standingBackRequestBody(standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, { oicCells: bothRows })),
    ).toEqual({ ...EMPTY_CARD_BACK_DEFAULTS, oicCells: bothRows });
    expect(
      standingBackRequestBody(
        standingDeskFrom(
          { ...EMPTY_CARD_BACK_DEFAULTS, oicCells: OIC_CELLS },
          {
            oicCells: DEFAULT_OIC_SIGNATURE_CELLS,
          },
        ),
      ),
    ).toEqual(EMPTY_CARD_BACK_DEFAULTS);
  });

  it('saves every box unchecked as nothing chosen, not as the school never having said', () => {
    // The difference the checkboxes make possible: `null` is the school never having answered, which
    // prints the paper's own first box, while `[]` is the office having unchecked all four, which keeps
    // the ink on file and prints it nowhere. Fold the second into the first and a term with no mark
    // becomes a term signed in the box the office just refused.
    expect(
      standingBackRequestBody(standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, { oicCells: [] })),
    ).toEqual({ ...EMPTY_CARD_BACK_DEFAULTS, oicCells: [] });
    expect(
      standingBackIsDirty(
        standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, { oicCells: [] }),
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(true);
  });

  it('says nothing to save for a school that has not signed', () => {
    expect(
      standingBackIsDirty(
        standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, EMPTY_STANDING_BACK_DRAFT),
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(false);
  });

  it('sees the first signature of a school that never had one', () => {
    // The one change the card-level check cannot make: a card has nothing to inherit from until the
    // school signs, and drawing over an empty standing pad is that something.
    expect(
      standingBackIsDirty(
        standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, { principalSignature: INK }),
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(true);
  });

  it('settles for an ink redrawn from the record and wakes for one cleared', () => {
    expect(standingBackIsDirty(standingDeskFrom(signed, {}), signed)).toBe(false);
    expect(
      standingBackIsDirty(
        standingDeskFrom(signed, { principalSignature: INK.map((s) => s.map((p) => ({ ...p }))) }),
        signed,
      ),
    ).toBe(false);
    // Taking the school's hand off is a storable answer, and the only place it can be stored: a card
    // that clears its own pad falls back to this record, so blanking the school has to happen here.
    expect(standingBackIsDirty(standingDeskFrom(signed, { principalSignature: [] }), signed)).toBe(
      true,
    );
    expect(
      standingBackIsDirty(standingDeskFrom(signed, { stampRows: DEFAULT_STAMP_ROWS }), signed),
    ).toBe(true);
  });

  it('wakes for boxes moved and settles for the ones the record already chose', () => {
    // The mark has nowhere else to be aimed from, so the boxes are a storable answer like the ink is.
    // The second case is the one that would otherwise nag: a school that never chose reads as the
    // default box, and the panel must not offer to save what the record already prints.
    expect(
      standingBackIsDirty(
        standingDeskFrom(signed, { oicCells: DEFAULT_OIC_SIGNATURE_CELLS }),
        signed,
      ),
    ).toBe(true);
    expect(standingBackIsDirty(standingDeskFrom(signed, {}), signed)).toBe(false);
    expect(
      standingBackIsDirty(
        standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, { oicCells: OIC_CELLS }),
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(true);
    expect(
      standingBackIsDirty(
        standingDeskFrom(EMPTY_CARD_BACK_DEFAULTS, { oicCells: DEFAULT_OIC_SIGNATURE_CELLS }),
        EMPTY_CARD_BACK_DEFAULTS,
      ),
    ).toBe(false);
    // A list is not a flag: one box on the paper and two on the desk is a change, and so is the box the
    // office takes back off, because each of them prints a card that reads differently.
    const twoBoxes: readonly OicSignatureCell[] = [
      { row: 1, column: 'firstInitials' },
      { row: 1, column: 'secondInitials' },
    ];

    expect(standingBackIsDirty(standingDeskFrom(signed, { oicCells: twoBoxes }), signed)).toBe(
      true,
    );
    expect(
      standingBackIsDirty(
        standingDeskFrom({ ...signed, oicCells: twoBoxes }, { oicCells: OIC_CELLS }),
        { ...signed, oicCells: twoBoxes },
      ),
    ).toBe(true);
  });

  it('toggles one box and keeps the list in the order the grid prints', () => {
    // The order the boxes were clicked cannot be the order they are stored in, or two offices reaching
    // the same set by different routes would leave the second one holding a Save button for a card that
    // already prints this one. Row first, then the column the paper reads left to right.
    expect(toggleOicCell([], { row: 1, column: 'secondInitials' })).toEqual([
      { row: 1, column: 'secondInitials' },
    ]);
    expect(
      toggleOicCell([{ row: 1, column: 'secondInitials' }], { row: 1, column: 'firstInitials' }),
    ).toEqual([
      { row: 1, column: 'firstInitials' },
      { row: 1, column: 'secondInitials' },
    ]);
    expect(
      toggleOicCell(
        [
          { row: 0, column: 'firstInitials' },
          { row: 1, column: 'firstInitials' },
          { row: 1, column: 'secondInitials' },
        ],
        { row: 1, column: 'firstInitials' },
      ),
    ).toEqual([
      { row: 0, column: 'firstInitials' },
      { row: 1, column: 'secondInitials' },
    ]);
    // Unchecking the last box leaves an empty list, which is the answer the save keeps apart from a
    // school that never chose (see the test above).
    expect(toggleOicCell(DEFAULT_OIC_SIGNATURE_CELLS, DEFAULT_OIC_SIGNATURE_CELLS[0]!)).toEqual([]);
  });
});
