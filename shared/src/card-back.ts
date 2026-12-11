/**
 * What the office puts on the back of a card that no student's record carries.
 *
 * The back prints three things the application form knows nothing about: whose name sits under the
 * signature rule, the signature above it, and the initials the registrar stamps into the school-year
 * grid as each year is paid for. None of them belongs to the student, so none of them is on
 * `id_applications` - but all three are decided for one card at one desk, and the school's own
 * instruction is that a card must not inherit another card's Principal. That makes them properties of
 * the `id_records` row, beside the framing columns, written by the same kind of PATCH and defaulting
 * to the same answer this file knew nothing about until now: the school's standing values.
 *
 * **The signature is ink, not a photograph.** The student's own signature arrives as an uploaded
 * image and the card scales that image around. The Principal signs at the desk, on a screen, once per
 * card they release - so the strokes themselves are stored, as a list of pen paths, and the card
 * draws them. Vector data survives being printed at 7 mm after being drawn at 200 pixels; an image
 * would survive it only as long as nobody resized the box.
 *
 * **The coordinates are fractions, not pixels.** Every point is measured from the pad's own box:
 * `{ x: 0, y: 0 }` is where its top-left corner was, `{ x: 1, y: 1 }` its bottom-right. A pad that
 * gets wider, narrower or taller - on a laptop at the counter or a tablet at a fair - stores exactly
 * the same numbers for the same stroke, and the card that replays them is not guessing what size the
 * screen was. The rounding is to four decimals, which is a hundredth of a millimetre at the width a
 * signature is printed.
 *
 * The bounds are restated as CHECK constraints by the migration that adds the columns, so that the
 * code that clamps and the database that refuses read one agreement - the same arrangement
 * `card-framing.ts` has with `id_records_photo_framing_whole`.
 */

/** One place the pen touched, as a fraction of the pad that drew it. */
export type SignaturePoint = {
  readonly x: number;
  readonly y: number;
};

/** One pen-down-to-pen-up movement. At least two points, or it drew nothing. */
export type SignatureStroke = readonly SignaturePoint[];

/** A whole signature: the strokes, in the order they were drawn. */
export type PrincipalSignature = readonly SignatureStroke[];

/** One row of the school-year grid, as the registrar filled it. */
export type CardStampRow = {
  readonly schoolYear: string;
  readonly firstInitials: string;
  readonly secondInitials: string;
};

/** The name under the signature rule is a person's name, not an essay; 40 covers a long one twice. */
export const MAX_PRINCIPAL_NAME_CHARACTERS = 40;

/** The grid has two rows on the school's own card. Four is room for a card that grows, not a form. */
export const MAX_STAMP_ROWS = 4;

/** A school year fits in its cell at the size the card prints it - `Grade 11 - 2026-2027` and room. */
export const MAX_STAMP_YEAR_CHARACTERS = 24;

/** Initials are two or three letters and a date stamp; eight is already a mistake the cell clips. */
export const MAX_STAMP_INITIALS_CHARACTERS = 8;

/**
 * The two columns of the school-year grid an Officer in Charge signs in.
 *
 * `schoolYear` is absent because it prints a year, and a signature over the year the registrar typed
 * is a card that cannot be read. The pair is spelled out here rather than derived from
 * {@link CardStampRow}'s keys so that adding a third column to the grid is a decision about where the
 * office signs, and not a side effect of widening a row.
 */
export const OIC_SIGNABLE_COLUMNS = ['firstInitials', 'secondInitials'] as const;

/** Which of the two Initials columns. */
export type OicSignableColumn = (typeof OIC_SIGNABLE_COLUMNS)[number];

/**
 * Which box of the grid the Officer in Charge's ink prints in.
 *
 * A row and a column, because the grid is stamped once per school year and the office decides which
 * of those boxes its hand fills. The row is an index into the standing grid rather than a year, so
 * the choice survives a term being re-typed: the box the office picked stays the box it signs in
 * when the year inside it changes.
 */
export type OicSignatureCell = {
  readonly row: number;
  readonly column: OicSignableColumn;
};

/**
 * The box the office signs in when it has not said which.
 *
 * The first Initials cell of the first row, which is where a hand lands on the school's own card and
 * the answer every database was already printing before this choice existed - so adding the option
 * moves no card until somebody picks a different box.
 */
export const DEFAULT_OIC_SIGNATURE_CELL: OicSignatureCell = { row: 0, column: 'firstInitials' };

/**
 * The boxes the office signs in when it has not said which.
 *
 * One box, and the one the paper has always been signed in - so a school that checked its Officer's
 * boxes before this existed keeps printing exactly the card it prints today.
 */
export const DEFAULT_OIC_SIGNATURE_CELLS: readonly OicSignatureCell[] = [
  DEFAULT_OIC_SIGNATURE_CELL,
];

/** The last row a cell may name: the grid's own ceiling, counted from zero. */
export const MAX_OIC_CELL_ROW = MAX_STAMP_ROWS - 1;

/**
 * How many boxes a school can check.
 *
 * Every Initials column of every row of the grid, which is everything the panel offers. A list
 * longer than that repeats a box, and a repeated box is the same mark drawn twice in the same place.
 */
export const MAX_OIC_CELLS = MAX_STAMP_ROWS * OIC_SIGNABLE_COLUMNS.length;

/** A signature is signed, not sketched. Past this many strokes the pad is being scribbled on. */
export const MAX_SIGNATURE_STROKES = 60;

/**
 * The finest coordinate a stored signature keeps.
 *
 * Four decimals is 0.0001 of the pad - a hundredth of a millimetre printed at the width the back
 * gives the Principal - and it is what keeps a flourish's worth of points inside the body the API
 * will accept. It is also why the same stroke round-trips: the desk sends what the pad holds, the
 * card draws what the desk sent.
 */
export const SIGNATURE_COORDINATE_PRECISION = 10_000;

/** One stroke's worth of points, which on a 600 px pad is more than a signature ever needs. */
export const MAX_SIGNATURE_POINTS_PER_STROKE = 300;

/**
 * Every point in the signature, added up.
 *
 * The per-stroke ceiling is about how a hand moves; this one is about what a row may hold, because
 * sixty strokes of three hundred points is a document nobody meant to sign and the column that keeps
 * it is on the same table as the card. {@link MAX_PRINCIPAL_SIGNATURE_BYTES} is the same rule as
 * written in SQL, and this ceiling is the number of points that stays inside it however the
 * coordinates happen to fall - so the desk is refused by the request shape, with a sentence, rather
 * than by a constraint violation on a card the office is holding.
 */
export const MAX_SIGNATURE_POINTS_TOTAL = 1_200;

/**
 * How many bytes the serialized signature may occupy, which is what the column's CHECK compares.
 *
 * `octet_length` is the only size a `jsonb` column can be bounded by without inventing a function,
 * and it is honest about the thing that actually costs something: a row of the card table that holds
 * a megabyte of coordinates is a card list that stops being quick to read.
 */
export const MAX_PRINCIPAL_SIGNATURE_BYTES = 32_768;

/**
 * The same rule for the grid, which is a handful of short strings rather than a drawing.
 *
 * Four rows of three cells at their longest spellings is a few hundred bytes; the ceiling exists so
 * that the column cannot be handed something else by a writer that forgot the shape, not so that the
 * office can run out of it.
 */
export const MAX_STAMP_ROWS_BYTES = 4_096;

/** Round a fraction to the precision a signature is stored at. */
export function quantizeUnit(value: number): number {
  return Math.round(value * SIGNATURE_COORDINATE_PRECISION) / SIGNATURE_COORDINATE_PRECISION;
}

function isUnit(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

/**
 * Whether a value is a signature the columns can hold.
 *
 * Shape and range only, and refused rather than repaired: this is a request body from a browser, and
 * a half-arrived stroke is a card with a line across it. An empty list is not a signature - a card
 * with nothing to draw stores `null`, which is also what "no Principal has signed this" means to the
 * renderer.
 */
export function isPrincipalSignature(value: unknown): value is PrincipalSignature {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SIGNATURE_STROKES) {
    return false;
  }

  let points = 0;

  return value.every((stroke) => {
    if (
      !Array.isArray(stroke) ||
      stroke.length < 2 ||
      stroke.length > MAX_SIGNATURE_POINTS_PER_STROKE
    ) {
      return false;
    }
    points += stroke.length;
    if (points > MAX_SIGNATURE_POINTS_TOTAL) return false;

    return stroke.every(
      (point) =>
        typeof point === 'object' &&
        point !== null &&
        isUnit((point as { x?: unknown }).x) &&
        isUnit((point as { y?: unknown }).y),
    );
  });
}

/** Whether a value is one grid row, with each cell inside the width its cell prints. */
export function isCardStampRow(value: unknown): value is CardStampRow {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;

  return (
    isBoundedText(row.schoolYear, MAX_STAMP_YEAR_CHARACTERS) &&
    isBoundedText(row.firstInitials, MAX_STAMP_INITIALS_CHARACTERS) &&
    isBoundedText(row.secondInitials, MAX_STAMP_INITIALS_CHARACTERS)
  );
}

/** Whether a value is the whole grid: at least one row, and none of them too wide for its cell. */
export function isCardStampRows(value: unknown): value is readonly CardStampRow[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_STAMP_ROWS &&
    value.every(isCardStampRow)
  );
}

/**
 * Whether a value names one box of the grid for the Officer in Charge to sign in.
 *
 * A row outside the grid is refused rather than clamped: `row: 7` on a two-row card is not a request
 * for the last box, it is a desk and a school that disagree about how many years the card carries,
 * and the honest answer to that is a sentence at the route. The column is refused for the same shape
 * of reason - `{ row: 0, column: 'schoolYear' }` would sign over a printed year.
 */
export function isOicSignatureCell(value: unknown): value is OicSignatureCell {
  if (typeof value !== 'object' || value === null) return false;
  const cell = value as Record<string, unknown>;

  return (
    typeof cell.row === 'number' &&
    Number.isInteger(cell.row) &&
    cell.row >= 0 &&
    cell.row <= MAX_OIC_CELL_ROW &&
    (OIC_SIGNABLE_COLUMNS as readonly string[]).includes(cell.column as string)
  );
}

/** One box against another - the same row and the same column, or it is a different box. */
export function sameOicCell(a: OicSignatureCell, b: OicSignatureCell): boolean {
  return a.row === b.row && a.column === b.column;
}

/**
 * Whether a value is the list of boxes the Officer's ink prints in.
 *
 * The same refusal of a box outside the grid, plus two of its own: no box twice, because the panel
 * cannot check one box twice but a hand-built request can, and nothing past the grid's own count of
 * boxes can be anything but a repeat. An empty list is a valid answer - it is the school saying the
 * mark prints nowhere - which is why the caller reads `[]` and `null` as two different things.
 */
export function isOicSignatureCells(value: unknown): value is readonly OicSignatureCell[] {
  if (!Array.isArray(value) || value.length > MAX_OIC_CELLS || !value.every(isOicSignatureCell)) {
    return false;
  }

  return value.every((cell, at) => value.findIndex((other) => sameOicCell(cell, other)) === at);
}

/**
 * What the school keeps on file, so that no card has to be signed at the desk.
 *
 * The per-card columns answer "what did the office decide about *this* card"; this answers "what does
 * a card decide nothing about". Three facts, and they are the three the office was asked to stop
 * repeating: the Principal's ink, the Officer in Charge's ink, and the school years a term begins.
 *
 * **The ink is the same document as a card's.** {@link PrincipalSignature} is a name about the box it
 * is printed into, not about the person holding the pen - strokes of points that are fractions of
 * whichever pad drew them - so the OIC's signature is the same shape, drawn on the same 30 x 5.5 mm
 * box, and replayed by the same path data. Two vocabularies for two people would be two ways for the
 * office's ink to print differently depending on whose name is under it.
 *
 * **`null` here means the school has no standing answer yet**, which is a different sentence from the
 * one `null` says on a card. On `id_records` it means "ask the school"; on this record it means "ask
 * nobody, this has never been stored", and it is where the card's own standing defaults stop falling
 * back. An office that has never opened this panel prints exactly the cards it printed before it
 * existed.
 */
export type CardBackDefaults = {
  readonly principalSignature: PrincipalSignature | null;
  readonly oicSignature: PrincipalSignature | null;
  readonly stampRows: readonly CardStampRow[] | null;
  /**
   * Which boxes of the grid {@link oicSignature} prints inside.
   *
   * A fourth field, and not a fourth fact the office answers: it says *where* one of the other three
   * goes, and now *in how many of them* - the same hand, in every box that is checked. `null` is
   * {@link DEFAULT_OIC_SIGNATURE_CELLS}, so a school that stored a signature before this field existed
   * keeps printing it where it already printed it. An empty list is not `null`: it is the office
   * having unchecked every box, which prints the ink nowhere while leaving the hand on file.
   */
  readonly oicCells: readonly OicSignatureCell[] | null;
};

/**
 * The standing record before anybody has filled it in, which is also the answer when the table has no
 * row at all.
 *
 * Three absences rather than three values, because the school's standing Principal, its standing two
 * years and its unsigned rule are what every card printed until this panel opened - and a card that
 * inherits nothing is the same card as a school that has stored nothing.
 */
export const EMPTY_CARD_BACK_DEFAULTS: CardBackDefaults = {
  principalSignature: null,
  oicSignature: null,
  stampRows: null,
  oicCells: null,
};
