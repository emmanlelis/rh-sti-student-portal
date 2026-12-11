/**
 * The campus entry/exit vocabulary, shared by the gate that reports a tap and the screen that shows it.
 *
 * A reader at the gate can state two things honestly: the plastic it saw, and the moment it saw it.
 * Everything else on an event is decided here at the desk, on the school's records - which direction
 * the door runs, who holds the card, and whether this tap is a new passage or the same student
 * standing at the reader with the card still against it. That is why this module exists as its own
 * file rather than as a few constants inside the campus service: the ESP32 and the monitoring screen
 * both read these words, and a vocabulary the two invent separately is two vocabularies.
 *
 * The rule the shapes below encode, from the owner's brief of 2026-11-26: **direction is a property of
 * the door, not of the tap.** A reader sends only a UID; the backend answers with the direction its
 * registered device carries. So `CampusDirection` never appears in a request body anywhere in this
 * system, and `CAMPUS_REFUSALS` has no `bad_direction` member because there is nothing for a reader
 * to get wrong.
 */

/** Fixed at registration: the entrance device runs `in`, the exit device runs `out`. */
export const CAMPUS_DIRECTIONS = ['in', 'out'] as const;
export type CampusDirection = (typeof CAMPUS_DIRECTIONS)[number];

/** Who the school was able to name behind the plastic, if anyone. */
export const CAMPUS_HOLDER_KINDS = ['student', 'visitor'] as const;
export type CampusHolderKind = (typeof CAMPUS_HOLDER_KINDS)[number];

/** Whether the gate let the person through. A rejection is an event too - see `CAMPUS_REFUSALS`. */
export const CAMPUS_OUTCOMES = ['accepted', 'rejected'] as const;
export type CampusOutcome = (typeof CAMPUS_OUTCOMES)[number];

/**
 * Why a tap did not open, in the handful of words the office can act on.
 *
 * These are the answers a monitoring screen prints beside a red panel, so each one names the record
 * the office has to go and look at rather than the exception the code threw: `unknown_card` sends
 * them to the RFID register ("this plastic was never issued here"), `card_inactive` and `card_lost`
 * send them to a named card's status, `no_holder` sends them to the assignment ledger, and
 * `pass_expired` and `pass_closed` send them to the visitor book.
 *
 * The last two are separate words because the office's next move is separate: an expired pass means a
 * visit that overran its booking and the desk waits for the person to come out, while a closed pass
 * means the desk already ended it - returned to the drawer or revoked by name - and the tap is somebody
 * holding plastic the school took back.
 *
 * `duplicate` is in this list because the reader is answered in the same language as every other
 * refusal, and nowhere else: a held card is the same passage counted twice, so the tap is answered and
 * thrown away rather than written as an event. The ceiling on how long "twice" lasts is per device, on
 * `campus_devices.dedupe_seconds`.
 */
export const CAMPUS_REFUSALS = [
  'unknown_card',
  'card_inactive',
  'card_lost',
  'no_holder',
  'pass_expired',
  'pass_closed',
  'duplicate',
] as const;
export type CampusRefusal = (typeof CAMPUS_REFUSALS)[number];

/**
 * How long a tap counts as the same passage, when a device says nothing about itself.
 *
 * 60 seconds is a deliberate over-estimate for a school gate: a card held against a reader for three
 * seconds, a student who taps and cannot get the turnstile to move and taps again, and a reader whose
 * UART glitches and reports one pass as two are all the same event, and a monitoring feed of them is
 * a feed nobody reads. The cost of the generous number is the student who walks in and back out
 * within a minute; their second tap is answered `duplicate` and their real passage is already on the
 * screen, which is the lesser loss - and it is why the ceiling lives on the device row rather than in
 * one constant, so the desk can shorten it for a door that needs it.
 */
export const DEFAULT_CAMPUS_DEDUPE_SECONDS = 60;

/** The bounds `campus_devices_dedupe_bounds` enforces, and the contract test compares against. */
export const MIN_CAMPUS_DEDUPE_SECONDS = 1;
export const MAX_CAMPUS_DEDUPE_SECONDS = 3600;

export function isCampusDedupeWindow(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= MIN_CAMPUS_DEDUPE_SECONDS &&
    value <= MAX_CAMPUS_DEDUPE_SECONDS
  );
}

/** The word on the screen: two capital letters, because it is read from across a corridor. */
export function campusDirectionLabel(direction: CampusDirection): string {
  return direction === 'in' ? 'IN' : 'OUT';
}

export function campusHolderLabel(kind: CampusHolderKind): string {
  return kind === 'student' ? 'Student' : 'Visitor';
}

/**
 * What the gate says about a tap it would not open for, and what the monitor prints beside it.
 *
 * The same sentence serves both, which is the point: the ESP32 has no screen worth writing for, so
 * the answer it is given is the answer a person at the door reads off the monitor, and a second
 * wording for the device would be a second thing to keep true. Each one names the card or the record,
 * never the student - a rejection at a gate may be read by whoever is standing there.
 */
export function describeCampusRefusal(refusal: CampusRefusal): string {
  switch (refusal) {
    case 'unknown_card':
      return 'This card is not in the register.';
    case 'card_inactive':
      return 'This card is not in use.';
    case 'card_lost':
      return 'This card is reported lost.';
    case 'no_holder':
      return 'No one holds this card.';
    case 'pass_expired':
      return 'This visitor pass has expired.';
    case 'pass_closed':
      return 'This visitor pass is no longer valid.';
    case 'duplicate':
      return 'Already recorded just now.';
  }
}

/** The refusal a card's own status earns, or null when the status is the one that walks through. */
export function campusRefusalForStockStatus(status: string): CampusRefusal | null {
  if (status === 'assigned') return null;
  if (status === 'lost') return 'card_lost';
  // in_stock, disabled, retired, voided and a visitor's pass: registered plastic that is not a
  // credential in a student's hands. The pass is not `unknown_card` - the register does know it - and
  // not `no_holder`, which is the refusal for plastic whose holder record went missing.
  return 'card_inactive';
}

/**
 * Whether the gate's reader is still talking to the school, in the four words the monitor prints.
 *
 * A beat is not a passage: none of these words says anything about a person walking through a door, and
 * `campus_events` carries no row for them. The four are deliberately not two ("up" and "down") because
 * the office's next move differs three ways - `online` needs nothing, `stale` means the beat is late and
 * the desk keeps watching, `offline` means nobody has heard from that door for a long time and someone
 * walks over to it - and a fourth word exists because a reader that has never beaten once is a different
 * fact from a reader that went quiet: the first is a board that has not been flashed or cannot reach the
 * API, the second is a board that used to work.
 *
 * The rule that keeps `never` honest lives in the caller, not here: the silence must come from the
 * absence of a heartbeat record. Deriving it from "no events today" would call a quiet-but-live gate
 * broken, and a door nobody tapped this hour has no event to find.
 */
export const CAMPUS_DEVICE_STATUSES = ['online', 'stale', 'offline', 'never'] as const;
export type CampusDeviceStatus = (typeof CAMPUS_DEVICE_STATUSES)[number];

/**
 * How often a reader is meant to say it is there.
 *
 * Thirty seconds is short against the window the beat is judged inside (three beats' worth, below) and
 * long against the one thing a beat must not cost: time the reader is not spending on a card. It is the
 * firmware's interval and the screen's expectation, written once, because a board that beats faster than
 * the monitor believes is a board that looks stale while it is working.
 */
export const CAMPUS_HEARTBEAT_INTERVAL_SECONDS = 30;

/**
 * How old a beat may be and still read as working: three intervals, so one beat lost to a Wi-Fi blip
 * or a router that re-keyed leaves the door online rather than amber.
 */
export const CAMPUS_HEARTBEAT_ONLINE_WINDOW_SECONDS = 90;

/**
 * How long past the online window a door stays `stale` rather than `offline`: twenty minutes.
 *
 * The width is the point. A reader that drops its Wi-Fi and re-associates, a backend restarted for a
 * deploy, a class hour with no taps and a board that simply has nothing to say are all quiet without
 * being dead, and a monitoring wall that shows red for each of them trains the office to ignore red.
 * Twenty minutes is long enough that a door still amber is a door somebody should walk over to.
 */
export const CAMPUS_HEARTBEAT_STALE_WINDOW_SECONDS = 1_200;

/**
 * Where a reader stands against its last beat, judged entirely from the two moments it is handed.
 *
 * The function reads no clock of its own, which is what lets the API, the screen and a test all ask the
 * same question and get the same answer: the backend judges against the transaction's timestamp so the
 * word on the feed cannot move between the query and the render, and a test passes an explicit reference
 * instant rather than sleeping until a threshold happens to pass.
 *
 * `seenAtMs` is the server's own record of when a heartbeat arrived - never a campus event's
 * `occurred_at`, never the last tap, and never the reader's clock, which is the one clock in the system
 * nobody can set. Null is the only evidence for `never`.
 *
 * A beat stamped after the reference instant is a disagreement between two clocks rather than a dead
 * reader. Each window below is an age measured forward from that instant, so a beat that has not aged at
 * all - a negative age - falls inside the first one and can only ever read `online`, the same word a
 * beat that arrived this instant gets. Nothing a board's clock does can put a working gate in red.
 */
export function classifyCampusDevice(nowMs: number, seenAtMs: number | null): CampusDeviceStatus {
  if (seenAtMs === null) return 'never';

  const ageMs = nowMs - seenAtMs;
  if (ageMs <= CAMPUS_HEARTBEAT_ONLINE_WINDOW_SECONDS * 1_000) return 'online';
  if (ageMs <= CAMPUS_HEARTBEAT_STALE_WINDOW_SECONDS * 1_000) return 'stale';

  return 'offline';
}

/**
 * The word on the chip, which is read at a glance from across the office.
 *
 * One word and capitals-off, because the strip sits beside the door names it belongs to, and the longer
 * truth about each state lives in {@link campusDeviceStatusHint} rather than in the chip.
 */
const CAMPUS_DEVICE_STATUS_LABELS: Record<CampusDeviceStatus, string> = {
  online: 'Online',
  stale: 'Stale',
  offline: 'Offline',
  never: 'Never',
};

/**
 * The sentence behind the word - what a desk is told when it asks why a door looks the way it does.
 *
 * `never` is the case this exists for. "Never" alone reads like a verdict on the hardware, and for a
 * reader flashed before beats were built - or one that has never had a network path it can reach - the
 * truthful sentence is that the school has heard nothing, which is a fact about the register rather than
 * a fault. The other three name the windows the classifier compares against instead of repeating their
 * seconds, so a threshold retimed in one place is not a number left standing in a sentence elsewhere.
 */
const CAMPUS_DEVICE_STATUS_HINTS: Record<CampusDeviceStatus, string> = {
  online: 'The last beat arrived inside the online window.',
  stale: 'The last beat is past the online window but inside the stale window.',
  offline: 'The last beat is older than the stale window.',
  never: 'This reader has not sent a heartbeat yet.',
};

export function campusDeviceStatusLabel(status: CampusDeviceStatus): string {
  return CAMPUS_DEVICE_STATUS_LABELS[status];
}

export function campusDeviceStatusHint(status: CampusDeviceStatus): string {
  return CAMPUS_DEVICE_STATUS_HINTS[status];
}

/**
 * The colour a status wears, spelled with the five words the badge component defines.
 *
 * Shared restates this list rather than importing it because the dependency runs the other way - the
 * front end builds on shared, not the reverse - and a status whose colour lives only in a component is a
 * colour no contract test can see. The union is the badge's whole vocabulary, so a value here stays
 * assignable to `StatusTone` wherever the strip renders it.
 */
export type CampusDeviceStatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/**
 * Green for a door that is answering, amber for one that is late, red for one that has gone quiet,
 * grey for one nobody has ever heard from. `never` is not red on purpose: a board that has not been
 * flashed, or one that predates beats, is unbuilt rather than broken, and the only red on this strip
 * should be worth walking over to.
 */
const CAMPUS_DEVICE_STATUS_TONES: Record<CampusDeviceStatus, CampusDeviceStatusTone> = {
  online: 'success',
  stale: 'warning',
  offline: 'danger',
  never: 'neutral',
};

export function campusDeviceStatusTone(status: CampusDeviceStatus): CampusDeviceStatusTone {
  return CAMPUS_DEVICE_STATUS_TONES[status];
}

/**
 * Where a pass in the visitor book stands, and what the desk may still do to it.
 *
 * The gate opens for one of these words. `returned` and `revoked` both end a pass and are kept apart
 * because the office's follow-up differs: a returned pass means the plastic is back in the drawer and
 * ready for the next visitor, while a revoked one means it walked out in somebody's pocket and the
 * register has a card to retire. Neither is ever written by a tap - only by a person at the desk - so
 * the pair sits beside the refusal list rather than inside it.
 */
export const VISITOR_PASS_STATUSES = ['active', 'returned', 'revoked'] as const;
export type VisitorPassStatus = (typeof VISITOR_PASS_STATUSES)[number];

export function visitorPassStatusLabel(status: VisitorPassStatus): string {
  if (status === 'returned') return 'Returned';
  return status === 'revoked' ? 'Revoked' : 'On site';
}

/**
 * Where the clock stands against a booked window, in the three words the gate decides with.
 *
 * A window is a fact about time, `status` is a fact about the desk, and a pass needs both to be
 * explained: an `active` pass can be running, not yet started, or overran. The SQL read classifies
 * with `transaction_timestamp()` at the gate (where the answer and the event row must agree on one
 * moment); the book's list classifies with the same function over the row's own clock column.
 */
export const VISITOR_WINDOW_STATES = ['current', 'lapsed', 'future'] as const;
export type VisitorWindowState = (typeof VISITOR_WINDOW_STATES)[number];

/**
 * Which side of the window the moment falls on, with the gate's half-open rule: `valid_from` is
 * inclusive, `valid_until` is the first instant that no longer opens.
 */
export function classifyVisitorWindow(
  nowMs: number,
  window: { fromMs: number; untilMs: number },
): VisitorWindowState {
  if (window.untilMs <= nowMs) return 'lapsed';
  if (nowMs < window.fromMs) return 'future';
  return 'current';
}

/**
 * The word the office reads beside a visit, which is the state *and* the window together.
 *
 * `visitorPassStatusLabel` alone would call a pass that overran its booking "On site", and the desk
 * would send a security look at an empty corridor: the four words here are the four answers the book
 * can honestly give about a person in the building. An open pass whose window lapsed keeps the state
 * `active` in the table - the desk ended nothing - and gets the word "Expired" on the screen.
 */
export function visitorPassDisplayLabel(
  status: VisitorPassStatus,
  window: VisitorWindowState,
): string {
  if (status !== 'active') return visitorPassStatusLabel(status);
  if (window === 'future') return 'Upcoming';
  return window === 'lapsed' ? 'Expired' : 'On site';
}

/**
 * The word beside a window on its own, which is what the book's filter box asks about.
 *
 * `visitorPassDisplayLabel` answers "is this person in the building" and so needs the desk's state too;
 * this answers only "where is the clock against the booking", which is the question a filter answers.
 * Two of the three words are the ones the row badges already print for a running booking - `Upcoming`
 * and `Expired` - so a desk can read the box and the list in one vocabulary. `current` becomes
 * "Current" rather than "On site" on purpose: a *returned* visit inside its window is still a current
 * window, and calling that row "On site" in a filter would claim the person is in the building.
 */
export function visitorWindowStateLabel(window: VisitorWindowState): string {
  if (window === 'future') return 'Upcoming';
  return window === 'lapsed' ? 'Expired' : 'Current';
}

/**
 * The document a visitor hands over the counter, in the eight words the desk chooses from.
 *
 * A fixed list rather than free text because "Presented ID" is the record of what the school is
 * *holding*, and a person writing "id", "ID card" and "government id" into the same box makes the
 * custody list unreadable. The list is Philippine-document first, and `other` is the escape hatch:
 * a visitor's ID kept in a drawer under a blank box is worse than one kept under a word that is not
 * quite right. `school_id` is included because a parent from the neighbouring school is a real
 * visitor, and a school that will not accept its own ID as proof is refusing its own parents.
 */
export const VISITOR_ID_TYPES = [
  'passport',
  'drivers_license',
  'sss_id',
  'umid',
  'postal_id',
  'voters_id',
  'school_id',
  'other',
] as const;
export type VisitorIdType = (typeof VISITOR_ID_TYPES)[number];

const VISITOR_ID_TYPE_LABELS: Record<VisitorIdType, string> = {
  passport: 'Passport',
  drivers_license: "Driver's License",
  sss_id: 'SSS ID',
  umid: 'UMID',
  postal_id: 'Postal ID',
  voters_id: "Voter's ID",
  school_id: 'School ID',
  other: 'Other',
};

export function visitorIdTypeLabel(type: VisitorIdType): string {
  return VISITOR_ID_TYPE_LABELS[type];
}

/**
 * The three boxes the desk fills in, at the ceilings the school's own paper forms carry.
 *
 * `visitors` declares these columns without a length CHECK, so the request schema is the only rule
 * and one number has to serve both the form and the API. `purpose` is the longest because it is the
 * one field a receptionist writes a sentence into rather than a word.
 *
 * `presentedIdNumber` is 40 because it is copied rather than composed: a Philippine passport runs to
 * eight alphanumeric characters and a foreign one longer, but the box also has to hold what is
 * printed on a card the desk has never seen, with whatever spaces and dashes the visitor reads off it.
 */
export const VISITOR_TEXT_LIMITS = {
  fullName: 120,
  host: 120,
  purpose: 240,
  presentedIdNumber: 40,
} as const;
export type VisitorTextField = keyof typeof VISITOR_TEXT_LIMITS;

export function visitorLimitMessage(field: VisitorTextField): string {
  return `Keep this to ${VISITOR_TEXT_LIMITS[field]} characters or fewer.`;
}

/** How many bullets a masked number is drawn with - a fixed width, so the mask is not a hint. */
const ID_MASK_WIDTH = 8;

/** How many trailing characters the mask keeps, enough for the desk to tell two cards apart. */
const ID_MASK_VISIBLE = 4;

/**
 * The number as the book shows it: the last four characters, and nothing before them.
 *
 * A visitor's ID number is a live credential - enough to apply for a duplicate, and in the case of an
 * SSS or UMID number enough to open a loan - and the visitor book is a screen several people stand in
 * front of, in a lobby, with the register open on the counter. So the row carries enough to identify
 * the document and not enough to misuse it.
 *
 * The width is fixed rather than one bullet per hidden character because a variable mask reports the
 * length of the number, which is itself a fact about the document. And a number of four characters or
 * fewer comes back as bullets alone: keeping "the last four" of a four-character number would show
 * the number, which is the thing not to show.
 *
 * Null in, null out - an old row has no ID information and the mask is not in the business of
 * inventing a placeholder that a screen might render as though it were one.
 */
export function maskVisitorIdNumber(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value.length <= ID_MASK_VISIBLE) return '•'.repeat(ID_MASK_WIDTH);

  return '•'.repeat(ID_MASK_WIDTH) + value.slice(-ID_MASK_VISIBLE);
}

/**
 * The number as the book searches for it: letters and digits, in capitals, and nothing else.
 *
 * A receptionist copies a document number off the plastic, and the same passport reads `1234567A`,
 * `1234 567A` and `1234-567A` depending on who types it. Folding both the stored value and the query
 * to alphanumerics is what lets one search box find all three spellings, and it is the same fold the
 * register applies to a UID before it compares two of them.
 *
 * The fold is for *equality*, never for prefix: an ID number is a live credential, and a search box
 * that matched the first four digits of one would let a person at the counter walk the custody drawer
 * a character at a time. Partial looking belongs to the names on a visit, which is what `search` is
 * for; a number is asked for whole.
 */
export function normalizeVisitorIdNumber(value: string): string {
  return value.replace(/[^A-Za-z0-9]/gu, '').toUpperCase();
}

/** The desk's one-click default: a visit booked for the working day it starts in. */
export const DEFAULT_VISITOR_PASS_HOURS = 8;

/** How far ahead the book may be kept. A pass for next term is a new booking, not this one. */
export const MAX_VISITOR_PASS_DAYS = 30;

/** How far behind a pass may be written, for a visitor the desk logged after they were already in. */
export const VISITOR_PASS_BACKDATE_HOURS = 24;

export const VISITOR_WINDOW_MESSAGES = {
  ordered: 'A pass must end after it starts.',
  tooFarAhead: `A pass cannot start more than ${MAX_VISITOR_PASS_DAYS} days from today.`,
  tooOld: `A pass cannot begin more than ${VISITOR_PASS_BACKDATE_HOURS} hours in the past.`,
} as const;

/**
 * Whether a booked window is one the school will honour, or the sentence that says why it is not.
 *
 * The clock arrives as an argument rather than `Date.now()`: the API judges a booking against the
 * transaction it is written in and the form judges it while the desk is still typing, and a rule that
 * read its own clock could not be shared between the two. Order is checked first because it is the
 * mistake a person makes by transposing two boxes, and the length rules only matter once there is a
 * window at all.
 */
export function visitorPassWindowProblem(input: {
  fromMs: number;
  untilMs: number;
  nowMs: number;
}): string | null {
  const { fromMs, untilMs, nowMs } = input;

  if (!(untilMs > fromMs)) return VISITOR_WINDOW_MESSAGES.ordered;
  if (fromMs < nowMs - VISITOR_PASS_BACKDATE_HOURS * 3_600_000)
    return VISITOR_WINDOW_MESSAGES.tooOld;
  if (untilMs > nowMs + MAX_VISITOR_PASS_DAYS * 86_400_000) {
    return VISITOR_WINDOW_MESSAGES.tooFarAhead;
  }

  return null;
}

/** The window the form opens with, so the common case is a name typed rather than four boxes filled. */
export function defaultVisitorPassWindow(nowMs: number): { fromMs: number; untilMs: number } {
  return { fromMs: nowMs, untilMs: nowMs + DEFAULT_VISITOR_PASS_HOURS * 3_600_000 };
}
