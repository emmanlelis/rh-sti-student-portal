import {
  DEFAULT_CARD_FRAMING,
  DEFAULT_OIC_SIGNATURE_CELLS,
  EMPTY_CARD_BACK_DEFAULTS,
  LRN_MESSAGE,
  LRN_PATTERN,
  isLrn,
  type CardBackDefaults,
  type CardFraming,
  type CardStampRow,
  type IdRecordStatus,
  type OicSignatureCell,
  type PrincipalSignature,
} from '@rh-sti/shared';

import { cardActionsFor } from '../id-records/card-actions';
import type { WireApplicationDetail } from '../applications/types';
import type { WireIdRecordQueueItem } from '../id-records/types';

/**
 * The printed card, described as data rather than as markup.
 *
 * Everything the printer needs to get right is decided once, here, instead of being repeated in
 * the preview and again in the print sheet: the physical size of the card, which faces a print
 * command puts on paper, what an incomplete card is, and when the lifecycle says a card may not
 * be printed at all. The classes named here are the contract between this file and the print rules
 * in `src/index.css`; the contract test fails if either half is renamed.
 */

/**
 * CR80 / ISO ID-1, turned upright: 54 mm wide x 85.6 mm tall.
 *
 * The card stock is the same ID-1 rectangle it always was; what changed is which edge is the top.
 * The school's own card is portrait, and the front has to carry an institution block, a motto, a
 * portrait, an LRN, a name, four detail lines and a signature beside the code of that number - seven
 * bands of content that no landscape 54 mm of height can hold at a readable size.
 *
 * The figures are the supplier's rounded ones, as they were before: a 0.02 mm difference is smaller
 * than a dot at the resolutions schools print at, and a browser cannot honour it anyway.
 */
export const CARD_WIDTH_MM = 54;
export const CARD_HEIGHT_MM = 85.6;
/** The `@page` size in index.css. Both faces are one page each, at exactly the card's size. */
export const PAGE_SIZE_CSS = `${CARD_WIDTH_MM}mm ${CARD_HEIGHT_MM}mm`;

/**
 * How far the printed content stands off the cut edge.
 *
 * A card bleeds to the edge in theory; in practice a desktop printer cannot reach the last
 * millimetre of any sheet, and a card whose name is half-cut is worse than one whose border sits
 * a little in from the edge. The border is drawn at the edge and everything readable is kept
 * inside this margin.
 */
export const SAFE_MARGIN_MM = 2.4;

/**
 * The front's vertical budget, in millimetres, as data rather than as a pile of inline styles.
 *
 * The card is 85.6 mm tall and the front has seven bands. On screen, an element that does not fit is
 * clipped and nobody notices; on plastic, the signature or the QR square falls off the bottom edge
 * after the card stock has been spent. Writing each band's height down here makes the overflow a
 * number a test can check before anyone prints, and `IdCardFace` reads its own box sizes from it, so
 * the arithmetic and the markup cannot drift apart.
 *
 * The programme band is the tallest of the small ones because it prints five centred lines - the
 * student's own number, then the grade, the section, the track and the cluster the form asks for. At
 * the size that type is set (6.8pt on a leading of 1.2, so 2.88 mm a line) the fifth line needs the
 * 14.5 mm, and a band one line short clips the cluster away rather than shrinking the text. The
 * address is not among them: the school moved it to the back of the card, and the lines the front
 * keeps are centred under the name rather than set as a block of their own.
 *
 * The last band is taller than the signature inside it because two things share it: the strip on the
 * left and the code of the student number on the right. A code is square, so the only way to make it
 * readable is to give the row the height it needs - which is the height the code used to spend as its
 * own full-width band.
 *
 * The motto band is taller than the one line it prints, and the line sits at the bottom of that box.
 * The school moved the address off the front, and this is where part of the room it left is spent: the
 * extra millimetres open up as air between the yellow school band and the words under it, instead of
 * leaving the motto printed flush against the band it belongs beneath.
 */
export const FRONT_SLOTS_MM = {
  school: 10.5,
  motto: 4.6,
  photo: 24,
  lrn: 4.5,
  name: 4.2,
  programme: 14.5,
  signature: 15.5,
} as const;

/** The gap between two bands, and the padding inside the card's edge. Both are charged to the budget. */
export const FRONT_GAP_MM = 0.4;
export const FRONT_PADDING_MM = 1.5;

/** How far across the front's bands may run: the card less the padding on each side. */
export const FRONT_INNER_WIDTH_MM = CARD_WIDTH_MM - FRONT_PADDING_MM * 2;

/** The millimetres the front is allowed, after its gaps and its padding are paid for. */
export const FRONT_ROOM_MM =
  CARD_HEIGHT_MM - FRONT_PADDING_MM * 2 - FRONT_GAP_MM * (Object.keys(FRONT_SLOTS_MM).length - 1);

/** The millimetres the front's bands ask for. */
export const FRONT_DEMAND_MM = Object.values(FRONT_SLOTS_MM).reduce((total, mm) => total + mm, 0);

/**
 * The photograph's printed box.
 *
 * The height is the band it prints into, unchanged; the width is the school's own number, and it is
 * deliberately wider than the 3:4 portrait the desk frames. `object-fit: cover` fills the box by
 * growing the picture until it covers both edges, so a 3:4 portrait prints 20 mm across and loses
 * about 1.3 mm of crown and chin, while the square the student's form sends prints 24 mm tall and
 * loses 2 mm from each side rather than the 3 mm a 18 mm box took. Either way the desk sees it: the
 * preview beside the frame is this same box, and the framing is what pulls a head back into it.
 */
export const PHOTO_WIDTH_MM = 20;
export const PHOTO_HEIGHT_MM = FRONT_SLOTS_MM.photo;

/**
 * The signature strip.
 *
 * Two thirds of the front's width: it prints under its own caption on the left, and the corner it
 * leaves on the right is where the code of the student number sits.
 */
export const SIGNATURE_BOX_MM = { width: 34, height: 5 } as const;

/**
 * How large the signature itself may be printed, inside that strip.
 *
 * The pad exports the picture cropped to the strokes, so the ink has no margin of its own and
 * `object-fit: contain` in the strip enlarges it until it touches the frame. The strip is the right
 * size for the card; the handwriting is not supposed to fill it, or a signature prints as a banner
 * across the bottom of the front. This is the box the strokes are drawn into, and it is smaller than
 * the strip on both edges so the ground shows around the name.
 */
export const SIGNATURE_INK_MM = { width: 30, height: 3.6 } as const;

/**
 * The ground the signature strip is painted on, and how the picture is laid onto it.
 *
 * A signature arrives with a background of its own: the pad exports its strokes over a white
 * rectangle, and one the desk uploads is a photograph of a sheet of paper. Put either on the muted
 * ground a photograph gets and the card shows a pale box with handwriting in it. So the strip keeps
 * the card's own surface, and the picture is multiplied onto it - white on white stays white, and
 * the dark strokes survive as the writing.
 *
 * The two are chosen to cover each other. A printer that ignores the blend still shows no box,
 * because the ground is the same white the paper is; and a signature photographed on off-white paper
 * disappears under the blend even though its pixels are not exactly the card's.
 */
export const SIGNATURE_GROUND = 'var(--color-surface)';
export const SIGNATURE_BLEND = 'multiply' as const;

/**
 * The white panel the student number is printed as a code on.
 *
 * The size is the scanner's requirement, not the designer's, and the arithmetic runs from it: fewer
 * modules per side is a bigger, more readable code. It is a panel and not the code itself because the
 * school's artwork runs under this corner, and a camera finds a code by its edges - a dark square on
 * a busy background is a code that fails at the gate, in front of a line of students, with nothing on
 * the card to say why. The white is the fix, and it is charged to the same corner: the panel is
 * bounded on both axes, by the width below and by its own band.
 */
export const QR_BOX_MM = 15 as const;

/**
 * The white margin between the panel's edge and the first dark module - the code's quiet zone.
 *
 * The symbol's own specification asks for four modules of clear white, which at this size would be
 * most of the panel; what the corner can pay for is a little over one and a half. That is enough to
 * do the job the quiet zone is for here, which is to give the decoder an edge that is not the
 * artwork, and the level-M error correction behind it is what covers the rest.
 */
export const QR_QUIET_ZONE_MM = 1.5 as const;

/** The black square: the panel less the quiet zone on each of its four sides. */
export const QR_SYMBOL_MM = QR_BOX_MM - QR_QUIET_ZONE_MM * 2;

/**
 * The institution band: the school's yellow, with its navy ink.
 *
 * The band used to be navy ground and white type, and the reverse is not free - a yellow carries white
 * at barely one and a half to one, which is a school name nobody can read at 6pt on plastic. So the two
 * are bought together, and the pair is checked against the WCAG arithmetic in `print-layout.test.ts`
 * rather than against taste: this ground against the theme's own brand-700 is about eight to one.
 *
 * The school's seal is mostly light - two thirds of its pixels sit above a fifth of the way up its
 * brightness scale - which is why the band had better stay lighter than navy and darker than cream.
 */
export const SCHOOL_BAND_GROUND = '#ffd400' as const;
export const SCHOOL_BAND_INK = 'var(--color-brand-700)' as const;

/** What the two boxes in the front's last band stand apart by. */
export const FRONT_ROW_GAP_MM = 1.5;

/**
 * The back's vertical budget, written down the same way the front's is.
 *
 * The school's reference for this face is its own card: the student's own two lines, an emergency
 * block, a printed warning, a validity sentence, a stamp grid the office marks twice a year, and the
 * signatory under a bare rule. Seven bands, in that order, and each takes its height from here rather
 * than from how much room its text happens to want - the same reason the front has one. On screen a
 * band that overruns simply pushes the next one down; on plastic the signatory falls off the bottom
 * edge.
 *
 * `contact` and `emergency` are the two bands that can be handed more than one line of text, because
 * they are the two that carry values nobody has counted: the form allows 300 characters of address,
 * and the reference card's own address runs to two lines. Both clip below what they are given, which
 * is the front's rule applied to a face that has to hold a street.
 *
 * `signatory` is the band the office writes at the desk: the Principal's name, their signature and the
 * rule under both. The band was 13.5 mm when it printed the school's standing name over blank white,
 * and it is 13.5 mm now that the white can carry ink, because the signature is drawn into the space
 * that was already there rather than bought from the grid above it. Nothing the student supplied is
 * printed here - the signature on this band is the school's, and the student's own is on the front.
 */
export const BACK_SLOTS_MM = {
  contact: 12.5,
  emergency: 3.8,
  emergencyContact: 7,
  important: 4.2,
  notice: 18,
  year: 17.5,
  signatory: 13.5,
} as const;

/** The back's gap and padding, set at the front's numbers so the two faces cut and bleed alike. */
export const BACK_GAP_MM = 0.4;
export const BACK_PADDING_MM = 1.5;

/** The millimetres the back is allowed, after its gaps and its padding are paid for. */
export const BACK_ROOM_MM =
  CARD_HEIGHT_MM - BACK_PADDING_MM * 2 - BACK_GAP_MM * (Object.keys(BACK_SLOTS_MM).length - 1);

/** The millimetres the back's bands ask for. */
export const BACK_DEMAND_MM = Object.values(BACK_SLOTS_MM).reduce((total, mm) => total + mm, 0);

/**
 * How far below the top padding the back's writing starts.
 *
 * The bands ask for 76.5 mm and the face gives them 80.2, so 3.7 mm of unused paper has always sat
 * under the Principal while the first heading printed 1.5 mm from the cut edge. The office read that
 * as the block sitting too high on the card, which is what it is: one line of the back's own body
 * text - 5 pt at the notice's 1.45 leading is 2.56 mm - moves the whole column down and leaves
 * 1.2 mm of the air below it.
 *
 * It is paid for out of that slack rather than out of a band, because every band is the height the
 * school's card was measured at. Nothing above it moves: the face has no top band, and the gap
 * between the bands stays {@link BACK_GAP_MM}.
 */
export const BACK_TOP_INSET_MM = 2.5;

/**
 * The stamp grid's two years, as the school's own card prints them.
 *
 * Deliberately not derived from the student's grade: the reference card prints both years on every
 * card and the office stamps the box that has been paid for, which is why one card stays valid as a
 * student moves from Grade 11 to Grade 12 without anyone reprinting the plastic. Generating the rows
 * from `card.grade` would print a single box on a card meant to be stamped twice.
 *
 * They are the *default*, and since 2026-11-22 the desk may overtype them for one card - a cohort that
 * starts in the spring prints other years - so nothing may read this constant to decide what a
 * particular card shows. {@link DEFAULT_STAMP_ROWS} is the row-shaped form of it, and
 * `card.stampRows` is the answer for a card.
 */
export const BACK_STAMP_ROWS: readonly string[] = ['Grade 11 - 2026-2027', 'Grade 12 - 2027-2028'];

/**
 * The grid a card prints when nobody has typed one.
 *
 * Both years, no initials: the school's card goes out with the years already on it and the boxes empty,
 * and the registrar's stamp is what fills them a term later. So an unstored grid is not a missing
 * value - it is this one, and the desk's Clear button goes back to it rather than to an empty table.
 */
export const DEFAULT_STAMP_ROWS: readonly CardStampRow[] = BACK_STAMP_ROWS.map((schoolYear) => ({
  schoolYear,
  firstInitials: '',
  secondInitials: '',
}));

/**
 * The stamp grid's columns.
 *
 * The vertical budget catches a card that overflows down the page; a table set across the card
 * overflows the card while every band still fits inside it, and nothing in that arithmetic notices.
 * So the three columns are added up against the width the back's own padding leaves, in the same
 * way the front's bottom row is - and they leave {@link BACK_STAMP_INSET_MM} of it to spare on each
 * side, which is what the box's own outside ruling costs.
 */
export const BACK_STAMP_COLUMNS_MM = { schoolYear: 17.8, initials: 16 } as const;

/**
 * How far inside its band the grid's outer rule prints.
 *
 * The band clips what it is given, and a collapsed table draws the outside half of its own border
 * beyond the box it was laid out in. At one time the three columns added up to exactly the width the
 * back's padding leaves, which put all four of the box's outer lines on the clip and printed them
 * half a hair thick - the office saw a table whose outline was cut. The year column gives up 1.2 mm
 * of its 19 so that the box sits inside the band on both sides, and the same air above and below it.
 *
 * The Initials columns are the ones that do not move: the Officer in Charge's mark is 15.6 mm of ink
 * inside a 16 mm box, and the 0.4 mm it leaves to the rules is the whole of its clearance.
 */
export const BACK_STAMP_INSET_MM = 0.6;

/** What the grid spends across, and the width it was measured against. */
export const BACK_STAMP_ROW_MM =
  BACK_STAMP_COLUMNS_MM.schoolYear + BACK_STAMP_COLUMNS_MM.initials * 2;
export const BACK_CONTENT_WIDTH_MM = CARD_WIDTH_MM - BACK_PADDING_MM * 2;

/**
 * The text the back prints, as the school's own reference wrote it.
 *
 * Taken from the reference card and its layout sheet, with the sheet's typing errors corrected - it
 * reads `TRANSFERRABLE`, `Sills` and `calid`, and the card it describes reads otherwise. The signatory
 * is `Villasanta` on both, and the title under the rule is the Principal's.
 *
 * This is the institution's wording rather than the student's data, so it lives with the other text
 * that is identical on every card and is not typed into the markup twice.
 */
export const CARD_BACK = {
  contactHeading: 'Student Contact Information',
  emergencyHeading: 'Emergency Contact Information',
  importantHeading: 'Important',
  notice:
    'This card is NON-TRANSFERABLE. Loss of this card should be reported immediately to The Ripple of Hope Skills and Technology Institute Inc., Daet, Camarines Norte.',
  validity: 'This card will be valid only for the last semester initiated.',
  schoolYearHeading: 'School Year',
  initialsHeading: 'Initials',
  signatory: 'Angelita D. Villasanta',
  signatoryTitle: 'Principal',
} as const;

/**
 * The box the Principal's signature is drawn into on the printed card.
 *
 * Narrower than the rule under it on purpose: ink that runs past the line reads as a mistake, and the
 * reference's own signing leaves the ends inside. The height is the white the band had above the name
 * before the office could sign, so nothing else on this face moves to make room.
 *
 * The two numbers also fix the shape of the pad the desk signs on. Every stored point is a fraction of
 * that pad, so the pad has to be the same 60:11 rectangle as this box or the signature prints
 * stretched - the one way a card can disagree with the screen that no clamp catches.
 */
export const PRINCIPAL_SIGNATURE_INK_MM = { width: 30, height: 5.5 } as const;

/**
 * How thick the Principal's pen is, in millimetres.
 *
 * The owner asked for a point off it on 2026-11-23: 0.6 mm less 1 pt, and a point is 25.4 / 72 =
 * 0.3528 mm, so 0.6 - 0.3528 = 0.2472, kept at three decimals because the SVG takes millimetres and the
 * fourth one is smaller than a printer's dot. It is one number for both hands - the Officer's pen is
 * derived from it below - and it is the same stroke the pad draws with, which is the only reason what
 * the office signs is what the card prints.
 */
export const PRINCIPAL_SIGNATURE_PEN_MM = 0.247;

/** The rule every cell of the stamp grid is drawn with, on every side. */
const STAMP_RULE_MM = 0.2;

/**
 * The box the Officer in Charge's signature is drawn into on the printed card: one Initials cell.
 *
 * The pad that drew the strokes is the Principal's 30 x 5.5 mm and the ink stays stored as fractions of
 * it - one vocabulary for two hands - so the cell is what the box is fitted *to*, not what it is drawn
 * at. Two numbers, not one: the width is the column inside its rules and the height is whatever that
 * width makes of the pad's aspect, because a signature stretched into a taller box is the same
 * signature written by a wider pen, and nobody asked for either.
 */
export const OIC_SIGNATURE_INK_MM = {
  width: BACK_STAMP_COLUMNS_MM.initials - STAMP_RULE_MM * 2,
  height:
    ((BACK_STAMP_COLUMNS_MM.initials - STAMP_RULE_MM * 2) * PRINCIPAL_SIGNATURE_INK_MM.height) /
    PRINCIPAL_SIGNATURE_INK_MM.width,
} as const;

/** How much a millimetre of the pad becomes inside that cell. */
const OIC_SIGNATURE_SCALE = OIC_SIGNATURE_INK_MM.width / PRINCIPAL_SIGNATURE_INK_MM.width;

/**
 * The Officer's pen, in the viewBox's units rather than in millimetres.
 *
 * `signaturePathData` measures the points into the Principal's 30 mm box and the `<svg>` then shrinks
 * the whole thing by {@link OIC_SIGNATURE_SCALE}, stroke included. A width written as the Principal's
 * 0.247 would therefore print at 0.129 - a third of a point, and the office would notice it on the
 * plastic and nowhere else. Divided back out, the two hands leave the same mark on the card.
 */
export const OIC_SIGNATURE_PEN_UNITS = PRINCIPAL_SIGNATURE_PEN_MM / OIC_SIGNATURE_SCALE;

/**
 * What the front's last band asks for across.
 *
 * The band budget catches a card that overflows down the page; two boxes set side by side overflow
 * the card while every band still fits inside it, and nothing in the vertical arithmetic notices. So
 * the pair is added up too: strip, gap, code, against the width the padding leaves.
 */
export const FRONT_BOTTOM_ROW_MM = SIGNATURE_BOX_MM.width + FRONT_ROW_GAP_MM + QR_BOX_MM;

/** The class tokens the print rules in `src/index.css` are written against. */
export const PRINT_SHEET_CLASS = 'print-id-sheet';
export const CARD_FACE_CLASS = 'print-id-face';
export const CARD_BREAK_CLASS = 'print-id-face-break';
/**
 * Put on `<body>` while the Print ID screen is open, and only there.
 *
 * The print rules hide the application to leave the card alone on the page, and this is what keeps
 * that from happening on every other screen: an administrator who presses Ctrl+P on a review is not
 * printing a card, and should not get one.
 */
export const PRINT_CONTEXT_CLASS = 'printing-id';
/** The named page the two faces are printed on, so the card-sized box does not leak to other screens. */
export const CARD_PAGE_NAME = 'rh-sti-id-card';

export type PrintFace = 'front' | 'back';
export const PRINT_FACES: readonly PrintFace[] = ['front', 'back'];

/**
 * What one click can put on paper.
 *
 * `both` writes two pages and leaves the duplexing to the printer driver, which is the honest
 * split: a browser cannot ask a printer to flip the sheet, only hand it two pages and hope the
 * driver is a duplex one. `front` and `back` exist because the desk reprints one side after a
 * jam all the time, and because a single-sided printer at a counter is not a fault in this screen.
 */
export type PrintTarget = 'both' | 'front' | 'back';

export const PRINT_TARGETS: readonly {
  readonly value: PrintTarget;
  readonly label: string;
  readonly hint: string;
}[] = [
  {
    value: 'both',
    label: 'Print both sides',
    hint: 'Two pages. Choose duplex in the printer dialogue if the printer supports it.',
  },
  {
    value: 'front',
    label: 'Print front only',
    hint: 'One page: the side the student is identified by.',
  },
  { value: 'back', label: 'Print back only', hint: 'One page: the reverse side.' },
];

export function facesFor(target: PrintTarget): readonly PrintFace[] {
  if (target === 'both') return PRINT_FACES;
  return [target];
}

/**
 * What one card needs that the record read did not necessarily bring.
 *
 * The LRN is a DepEd number the school keeps on paper: the office types it at the desk and it prints.
 * Since 2026-11-24 the number a desk typed is also saved on the card row, but it still reaches the face
 * as its own argument rather than folded into the record - the box holds what is being typed *now*, which
 * may be an unsaved correction and may belong to a card with no row yet.
 */
export type DeskTypedFields = {
  readonly lrn: string;
};

/** The shape the desk's one typed box is in when nobody has touched it. */
export const EMPTY_DESK_FIELDS: DeskTypedFields = { lrn: '' };

/**
 * A Learner Reference Number, as the school types it: twelve digits and nothing else.
 *
 * The rule itself moved to the shared contract on 2026-11-24, the day the number stopped living only
 * on the plastic and got a column of its own: the desk checks it while typing and the database refuses
 * it again on the way in, so one of them cannot drift. Re-exported so the desk's imports, and the tests
 * that read this module's exports, say the same thing they said before.
 */
export { LRN_MESSAGE, LRN_PATTERN, isLrn };

/**
 * The box's contents, as the card row would hold them.
 *
 * An empty box is not a number with spaces around it: it is the office having keyed nothing, and the
 * row's answer to that is `null` - the same absence the column carries for every card cut before the
 * number got a home. Trimming here rather than leaving it to the server's schema is what keeps the
 * dirty test honest, since the column ends up holding the trimmed digits either way.
 */
export function lrnToStore(typed: string): string | null {
  const trimmed = typed.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Is there a number on this desk that the card does not already store?
 *
 * Measured against the row rather than against the last keystroke, because the row is what the
 * student's virtual ID prints. An empty box and a `null` column are the same card here, so a desk that
 * saved a number and deleted it again is offered a Save for the erasure - which is a real change -
 * while a desk that typed the number already on the plastic is not.
 */
export function lrnIsDirty(stored: string | null, typed: string): boolean {
  return lrnToStore(typed) !== stored;
}

/**
 * What the card shows, once, from the two reads the screen already has.
 *
 * `validFrom` and `validUntil` are absent because the record does not carry them to the client at
 * all: nothing in the approved rules says when a card expires, so `IdRecordView` leaves the two
 * columns out and this type refuses to invent an expiry date for a printed face.
 */
export type CardFaceData = {
  readonly fullName: string;
  readonly studentNumber: string;
  readonly grade: string | null;
  /**
   * The class within the grade, typed by the student on their application.
   *
   * Nothing in the roster carries it, so a card previewed from the roster alone prints this line
   * blank. It is not asked for by `missingCardFields`, for the reason the cluster is not.
   */
  readonly section: string | null;
  readonly track: string | null;
  /**
   * The cluster printed under the track.
   *
   * Nothing in the roster carries it and a card cut before it existed has none, so it is a programme
   * line that may print blank; `missingCardFields` leaves it out for that reason.
   */
  readonly cluster: string | null;
  /**
   * Where the student lives, as the application answered it.
   *
   * The school moved the address off the front and onto the back, which is where it prints. It is
   * still asked for by `missingCardFields`, for the reason it has always been asked for: the value
   * is going to end up on plastic.
   */
  readonly address: string | null;
  /**
   * The student's own number, as the application answered it.
   *
   * Printed on the back beside the address, in the school's own reference order. Nothing in the
   * roster carries it and a card cut before the form asked has none, so it is a line that may print
   * blank, and `missingCardFields` leaves it out for that reason.
   */
  readonly contactNumber: string | null;
  /**
   * Whom the school should ring if the student cannot be reached, and the number to ring.
   *
   * These are the account's live values rather than a copy the submit wrote down, which is the rule
   * `emergency-contact.ts` sets for anything that reads them: an old request points at the number
   * the student last corrected, not the one that was true when the form was filled. A card cut
   * before anybody was named prints both lines blank, so neither is asked for by `missingCardFields`.
   */
  readonly emergencyName: string | null;
  readonly emergencyNumber: string | null;
  /** The desk's typing, verbatim: an empty string means nobody has typed one yet. */
  readonly lrn: string;
  readonly idNumber: string;
  readonly issuedAt: string;
  readonly photoUrl: string | null;
  readonly signatureUrl: string | null;
  /**
   * Where each picture sits in its box, already resolved.
   *
   * Two numbers per box rather than the API's nullable pair, because the renderer has no third
   * answer available: a card nobody framed prints the student's crop, and that is the identity
   * transform. The distinction between "unframed" and "framed and left alone" is the desk's to keep
   * in the save body, not the face's to act on.
   */
  readonly photoFraming: CardFraming;
  readonly signatureFraming: CardFraming;
  /**
   * What the office wrote on the back of this card, already resolved to what prints.
   *
   * All three are non-null here even though all three are nullable on the row, for the same reason the
   * framings are: the renderer has no third answer. A card nobody signed prints the school's standing
   * name, its standing two years and its standing ink - and those are values, not gaps. The difference
   * between "standing" and "typed the same words" is the desk's to keep in its save body, not the face's.
   */
  readonly principalName: string;
  /** The Principal's strokes: the card's own, the school's standing hand, or nothing if both are blank. */
  readonly principalSignature: PrincipalSignature | null;
  readonly stampRows: readonly CardStampRow[];
  /**
   * The Officer in Charge's strokes, and the one back-side field that is never the card's own.
   *
   * There is no OIC column on `id_records`, on purpose: the officer signs a term, not a student, and a
   * per-card override would ask the desk to redraw the same hand on every card in the queue. So this is
   * the school's standing ink passed straight through, and a card cannot disagree with it.
   */
  readonly oicSignature: PrincipalSignature | null;
  /**
   * Which Initials cells that ink is drawn into.
   *
   * Not nullable here for the reason the two framings are not: the renderer has to answer the question
   * either way, and the school's silence has an answer - the first row, the column beside the year. A
   * card cannot disagree with it any more than it can disagree with the Officer's hand; both are the
   * standing record passed straight through, and this one says *where*. The list can be empty, which is
   * the school having unchecked every box: the same ink, printed nowhere.
   */
  readonly oicCells: readonly OicSignatureCell[];
};

/**
 * What the desk has typed or drawn, before it is saved.
 *
 * The same three-way rule as {@link CardFramingDraft}, and for the same reason: `undefined` says
 * nothing about the field, so the face shows what the row stores, while `null` is an answer - the desk
 * pressed Clear - and the face has to show the school's standing card rather than the ink still on the
 * row. A preview that could not tell those apart would show one card and save another.
 */
export type CardBackDraft = {
  readonly principalName?: string | null;
  readonly principalSignature?: PrincipalSignature | null;
  readonly stampRows?: readonly CardStampRow[] | null;
};

/** The name a card prints: the row's, the desk's answer, or the school's standing Principal. */
function principalNameToShow(draft: string | null | undefined, stored: string | null): string {
  const answer = draft === undefined ? stored : draft;
  // A box emptied back to nothing, and a Clear pressed, are both the desk saying "the school's
  // Principal" - not a request to print a rule with no name under it. They are also exactly what the
  // save body sends, which is `null`, so the preview and the paper agree.
  if (answer === null || answer.trim().length === 0) return CARD_BACK.signatory;
  return answer;
}

/**
 * The grid a card prints.
 *
 * The card's own answer first, then the school's standing term, then the two years the card stock was
 * designed around. The middle step is the whole point of the standing record: a new term is typed once
 * for every card the office prints that year, and a card that never overrode it follows along.
 */
function stampRowsToShow(
  draft: readonly CardStampRow[] | null | undefined,
  stored: readonly CardStampRow[] | null,
  standing: CardBackDefaults,
): readonly CardStampRow[] {
  const answer = draft === undefined ? stored : draft;
  return answer ?? standing.stampRows ?? DEFAULT_STAMP_ROWS;
}

/**
 * The ink a card prints.
 *
 * `null` on a card used to mean "unsigned", and printed a bare rule. Since the school can sign once
 * for every card, it means "whatever the school's standing hand is" - the same answer a blank name box
 * has always given. A card that must print without ink is what an empty standing record is for; the
 * desk cannot force the paper blank under a signed school, and no card needs it to.
 */
function signatureToShow(
  draft: PrincipalSignature | null | undefined,
  stored: PrincipalSignature | null,
  standing: CardBackDefaults,
): PrincipalSignature | null {
  const answer = draft === undefined ? stored : draft;
  return answer ?? standing.principalSignature;
}

/**
 * What the desk is dragging, before it is saved.
 *
 * `undefined` says nothing about a box - the face falls back to what the card stores. `null` is an
 * answer: the desk pressed Reset on that picture, and the preview has to show the student's own crop
 * rather than the framing still on the row. The two are different states of the same box, and a
 * preview that could not tell them apart would show one card and save another.
 */
export type CardFramingDraft = {
  readonly photo?: CardFraming | null;
  readonly signature?: CardFraming | null;
};

function framingToShow(
  draft: CardFraming | null | undefined,
  stored: CardFraming | null,
): CardFraming {
  if (draft !== undefined) return draft ?? DEFAULT_CARD_FRAMING;
  return stored ?? DEFAULT_CARD_FRAMING;
}

/**
 * The boxes the Officer's mark prints in, on the grid this card actually has.
 *
 * The choice is the school's and the grid can be a card's own, so a card that overtyped a shorter term
 * than the school's could name a row it no longer prints. No mark is allowed to vanish over that: a row
 * the paper does not have moves that hand up to the first row, keeping the column the office chose. Two
 * boxes can land in the same place by that route, and the render reads this list as a question asked of
 * each cell, so a box named twice is the same mark drawn once.
 */
export function oicCellsToShow(
  cells: readonly OicSignatureCell[],
  rowCount: number,
): readonly OicSignatureCell[] {
  return cells.map((cell) => (cell.row < rowCount ? cell : { row: 0, column: cell.column }));
}

/**
 * The part of a card row the two faces read.
 *
 * The desk holds a queue item; a student holds their own card row plus the name their read carries.
 * Both answer these six, and nothing else about a card is printed - the application numbers and the
 * account status are the office's column, not the plastic's.
 */
export type CardFaceRecordSource = Pick<
  WireIdRecordQueueItem,
  'fullName' | 'studentNumber' | 'idNumber' | 'createdAt' | 'framing' | 'cardBack'
>;

export function cardFaceData(
  record: CardFaceRecordSource,
  application: WireApplicationDetail | undefined,
  imageUrls: { readonly photo: string | null; readonly signature: string | null },
  typed: DeskTypedFields,
  draft: CardFramingDraft = {},
  backDraft: CardBackDraft = {},
  /**
   * What the school's own back says, read once for the whole queue rather than once per card.
   *
   * It is a parameter and not an import-level constant because it is data the office edits, and a card
   * rendered with a stale copy would preview one hand and print another. Absent, it is an unsigned
   * school with no standing term - which is exactly the card this file drew before the desk could sign.
   */
  standing: CardBackDefaults = EMPTY_CARD_BACK_DEFAULTS,
): CardFaceData {
  const information = application?.information;
  const stampRows = stampRowsToShow(backDraft.stampRows, record.cardBack.stampRows, standing);

  return {
    // The card's own name is the one the application snapshotted at the desk, not the roster's,
    // so a corrected roster row cannot silently disagree with what is already printed.
    fullName: information?.fullName ?? record.fullName,
    studentNumber: information?.studentNumber || record.studentNumber,
    grade: information?.grade ?? null,
    section: information?.section ?? null,
    track: information?.track ?? null,
    cluster: information?.cluster ?? null,
    address: information?.address ?? null,
    contactNumber: information?.contactNumber ?? null,
    emergencyName: application?.emergencyContact?.name ?? null,
    emergencyNumber: application?.emergencyContact?.number ?? null,
    lrn: typed.lrn,
    idNumber: record.idNumber,
    issuedAt: record.createdAt,
    photoUrl: imageUrls.photo,
    signatureUrl: imageUrls.signature,
    photoFraming: framingToShow(draft.photo, record.framing.photo),
    signatureFraming: framingToShow(draft.signature, record.framing.signature),
    principalName: principalNameToShow(backDraft.principalName, record.cardBack.principalName),
    principalSignature: signatureToShow(
      backDraft.principalSignature,
      record.cardBack.principalSignature,
      standing,
    ),
    stampRows,
    oicSignature: standing.oicSignature,
    oicCells: oicCellsToShow(standing.oicCells ?? DEFAULT_OIC_SIGNATURE_CELLS, stampRows.length),
  };
}

/**
 * The fields a printed card cannot be without.
 *
 * The rule is the one this file has always had - what must be present is what will physically be on
 * the sheet - and the sheet grew. The LRN is asked for because the front prints the box it fills. The
 * address is asked for although the front no longer prints it, because the back is going to and a
 * request missing an answer the card will carry is caught at the desk rather than on plastic. The
 * cluster and the section stay out, because a card cut before either was asked for has nothing to
 * print and a reprint of plastic already in a student's pocket must not fail over a question added
 * afterwards.
 *
 * The LRN is refused when it is absent *and* when it is malformed. A box holding `10794915010` is
 * closer to a wrong number than to an empty one, and both print just as badly.
 */
export function missingCardFields(card: CardFaceData): readonly string[] {
  const missing: string[] = [];

  if (card.fullName.trim().length === 0) missing.push('the student name');
  if (card.studentNumber.trim().length === 0) missing.push('the student number');
  if (!card.grade) missing.push('the grade');
  if (!card.track) missing.push('the tracks');
  if (!card.address || card.address.trim().length === 0) missing.push('the student address');
  if (!isLrn(card.lrn)) missing.push('the LRN typed at the desk');
  if (!card.photoUrl) missing.push('a photograph');
  if (!card.signatureUrl) missing.push('a signature');

  return missing;
}

/** The sentence that explains a disabled Print button, or null when nothing is missing. */
export function incompleteCardNotice(missing: readonly string[]): string | null {
  if (missing.length === 0) return null;
  const list = missing.join(', ');
  return `The card is not ready: this sheet needs ${list}. Add what is missing and the preview updates.`;
}

/**
 * Whether the lifecycle allows this card to be printed here, in the desk's words.
 *
 * The answer comes from `cardActionsFor`, which is the existing statement of the backend's
 * preconditions, so this screen cannot offer a print the print route would refuse. Nothing here
 * moves a card: a print attempt is the only write, and marking ready, releasing or cutting a card
 * stays where those decisions live.
 */
export function printGateFor(record: WireIdRecordQueueItem | undefined): {
  readonly allowed: boolean;
  readonly label: string;
  readonly reason: string | null;
} {
  if (!record) {
    return {
      allowed: false,
      label: 'Print',
      reason:
        'No card has been cut for this student yet. The Waiting to print section of this desk cuts one from an approved request, and the print is the decision after it.',
    };
  }

  const printable = cardActionsFor(record.status).some((action) => action.kind === 'print');

  if (!printable) {
    return {
      allowed: false,
      label: 'Print',
      reason: refusalFor(record.status),
    };
  }

  // The same distinction the queue makes: the first pass takes the card out of `pending_print`,
  // and every pass after it is a reprint that moves nothing.
  return {
    allowed: true,
    label: record.status === 'pending_print' ? 'Print' : 'Reprint',
    reason: null,
  };
}

function refusalFor(status: IdRecordStatus): string {
  switch (status) {
    case 'released':
      return 'This card has been handed to the student. A released card is not printed from here; a lost one goes through a replacement request.';
    case 'replaced':
      return 'A replacement card superseded this one. Print the card that replaced it, from the same student.';
    case 'deactivated':
      return 'This card was withdrawn from circulation. Nothing more is printed from a deactivated card.';
    default:
      return `A card that is ${status} is closed to printing. Its history stays on the shelf or register that holds it.`;
  }
}

/**
 * Are the sheet's pictures drawable yet?
 *
 * `window.print()` paints what the page holds at that instant, and a face whose bytes have not
 * decoded prints as blank paper in the middle of a student's card. An image that failed is
 * *ready* in this sense - it will print as nothing, and the readiness gate has already refused the
 * card for that reason - so waiting on it would hang the print instead of answering it.
 */
export function imagesAreSettled(
  images: readonly { readonly complete: boolean; readonly naturalWidth: number }[],
): boolean {
  return images.every((image) => image.complete || image.naturalWidth > 0);
}
/**
 * How long to wait for the sheet before printing anyway.
 *
 * A bounded wait, because the alternative is a Print button that does nothing at all while one
 * request hangs; three seconds covers a photograph over a school network, and past that the
 * operator gets the browser dialogue and the missing image is the preview's problem to have shown.
 */
export const IMAGE_SETTLE_CEILING_MS = 3_000;
export const IMAGE_SETTLE_POLL_MS = 50;

export type ImageState = { readonly complete: boolean; readonly naturalWidth: number };

/**
 * Wait until every picture on the sheet can be painted, or until the ceiling runs out.
 *
 * The reader is a function rather than an element, and the pause is passed in, because the one
 * promise this feature must keep - never call `print()` on a half-loaded face - is worth testing
 * without a browser. The caller reads the sheet's own `<img>` elements; this decides only whether
 * it is safe to go on.
 *
 * `false` is a timeout, and the screen treats it as a refusal: the dialogue is not opened. Card
 * stock costs money, a face that prints with a blank square in the middle of it is not salvageable,
 * and one more press of the same button is a cheaper answer than a reprint.
 */
export async function waitForImages(
  readImages: () => readonly ImageState[],
  wait: (milliseconds: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + IMAGE_SETTLE_CEILING_MS;

  for (;;) {
    if (imagesAreSettled(readImages())) return true;
    if (Date.now() >= deadline) return false;
    await wait(IMAGE_SETTLE_POLL_MS);
  }
}

/**
 * What printing *this* card means, in the desk's words.
 *
 * The lifecycle distinction the phase asks for is stated here rather than inferred from a badge: a
 * first print, a reprint, a reprint of a card that is already waiting at the counter, a card that
 * replaced another, and a card that is closed to printing are five different things to the person at
 * the machine, and only one of the five moves the card.
 */
const SITUATION_BY_STATUS: Record<IdRecordStatus, string> = {
  pending_print:
    'Nothing has been printed from it yet, so the first successful pass moves it to printed.',
  printed: 'It has been printed before, so this pass is recorded as a reprint and moves nothing.',
  ready_for_release:
    'It is printed and waiting at the counter for collection. A reprint here is recorded; the card stays ready.',
  released: 'It has been handed to the student, so nothing is printed from it here.',
  replaced: 'A later card superseded it, so nothing is printed from it here.',
  deactivated: 'It was withdrawn from circulation, so nothing is printed from it here.',
};

export function cardSituation(record: WireIdRecordQueueItem): string {
  const issue =
    record.issueType === 'replacement'
      ? 'This card replaced an earlier one.'
      : 'This is the first card cut from the application.';

  return `${issue} ${SITUATION_BY_STATUS[record.status]}`;
}

/** Does this browser offer a print dialogue at all? */
export function browserCanPrint(print: unknown): print is () => void {
  return typeof print === 'function';
}

/**
 * The institution printed at the top of every front, in the school's own words.
 *
 * These lines are the same on every card, so they are constants rather than data a record has to
 * supply: the card would print the wrong address for one student if a per-row field could be
 * mistyped. The names come from the school's actual card, and the abbreviation is the one the
 * wordmark in `CARD_BRANDING` uses, so the two halves of the brand cannot drift apart.
 */
export const CARD_SCHOOL = {
  name: 'The Ripple of Hope Skills and Technology Institute Inc.',
  abbreviation: 'RH-STI',
  /** The number the school itself is registered under - not a student's, and never one. */
  idNumber: '408869',
  idNumberLabel: 'School ID Number',
  address: 'Symar Bldg., Vinzons Ave., Daet Camarines Norte',
  motto: 'Your Hope Beyond Your Success',
} as const;

/**
 * The institutional text printed on the card.
 *
 * `CARD_SCHOOL` carries the identity lines the school supplied; what is left here is the system's
 * own wording. A card is a document that leaves the office, so the back prints the notice that is
 * true of every ID desk rather than a contact number invented here.
 */
export const CARD_BRANDING = {
  wordmark: 'RH-STI',
  system: 'Student ID Processing System',
  desk: 'Student ID desk',
  notice: 'Property of the school. If found, return it to the Student ID desk.',
} as const;

/**
 * What the school has not supplied, stated on the screen rather than only in a comment.
 *
 * The address and the signatory are no longer part of this: both arrived with the reference card and
 * its layout sheet, and the back prints them. What is still missing is a number or an address of
 * electronic mail the card could direct a finder to, so the notice names the office and stops there.
 */
export const BRANDING_GAP =
  'The school has no contact number or email on file, so the notice the back prints names the institute and its town but gives a finder no way to reach the office. Add the school-approved details when they are supplied.';

/**
 * The issue date as the card prints it.
 *
 * Named months rather than `toLocaleDateString`, because the string that ends up on plastic must
 * not change with the browser's locale settings, and an unparseable timestamp prints as nothing
 * rather than as "Invalid Date".
 */
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function formatCardDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getDate()} ${MONTH_NAMES[date.getMonth()]} ${date.getFullYear()}`;
}
