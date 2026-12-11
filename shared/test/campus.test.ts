import { describe, expect, it } from 'vitest';

import {
  CAMPUS_DEVICE_STATUSES,
  CAMPUS_DIRECTIONS,
  CAMPUS_HEARTBEAT_INTERVAL_SECONDS,
  CAMPUS_HEARTBEAT_ONLINE_WINDOW_SECONDS,
  CAMPUS_HEARTBEAT_STALE_WINDOW_SECONDS,
  CAMPUS_HOLDER_KINDS,
  CAMPUS_OUTCOMES,
  CAMPUS_REFUSALS,
  DEFAULT_CAMPUS_DEDUPE_SECONDS,
  DEFAULT_VISITOR_PASS_HOURS,
  MAX_CAMPUS_DEDUPE_SECONDS,
  MAX_VISITOR_PASS_DAYS,
  MIN_CAMPUS_DEDUPE_SECONDS,
  VISITOR_ID_TYPES,
  VISITOR_PASS_BACKDATE_HOURS,
  VISITOR_PASS_STATUSES,
  VISITOR_TEXT_LIMITS,
  VISITOR_WINDOW_MESSAGES,
  VISITOR_WINDOW_STATES,
  campusDeviceStatusHint,
  campusDeviceStatusLabel,
  campusDeviceStatusTone,
  campusDirectionLabel,
  campusHolderLabel,
  campusRefusalForStockStatus,
  classifyCampusDevice,
  classifyVisitorWindow,
  defaultVisitorPassWindow,
  describeCampusRefusal,
  isCampusDedupeWindow,
  maskVisitorIdNumber,
  normalizeVisitorIdNumber,
  visitorIdTypeLabel,
  visitorLimitMessage,
  visitorPassDisplayLabel,
  visitorPassStatusLabel,
  visitorPassWindowProblem,
  visitorWindowStateLabel,
} from '../src/campus.js';
import { RFID_CARD_STOCK_STATUSES } from '../src/statuses.js';

/**
 * The gate and the monitoring screen read these words, so the cases here are about the two of them
 * agreeing: every direction has a label, every refusal has a sentence, and every stock status the
 * register can hold has exactly one answer.
 */
describe('campusDirectionLabel', () => {
  it('spells each direction the way a screen across a corridor needs it', () => {
    expect(campusDirectionLabel('in')).toBe('IN');
    expect(campusDirectionLabel('out')).toBe('OUT');
  });

  it('covers every direction in the vocabulary, so a third door cannot render blank', () => {
    const labels = CAMPUS_DIRECTIONS.map(campusDirectionLabel);
    expect(new Set(labels).size).toBe(CAMPUS_DIRECTIONS.length);
    expect(labels.every((label) => /^[A-Z]+$/.test(label))).toBe(true);
  });
});

describe('campusHolderLabel', () => {
  it.each([
    ['student', 'Student'],
    ['visitor', 'Visitor'],
  ] as const)('maps %s to %s', (kind, expected) => {
    expect(campusHolderLabel(kind)).toBe(expected);
  });

  it('is exhaustive over the holder kinds', () => {
    expect(CAMPUS_HOLDER_KINDS).toHaveLength(2);
  });
});

describe('describeCampusRefusal', () => {
  it.each([
    ['unknown_card', 'This card is not in the register.'],
    ['card_inactive', 'This card is not in use.'],
    ['card_lost', 'This card is reported lost.'],
    ['no_holder', 'No one holds this card.'],
    ['pass_expired', 'This visitor pass has expired.'],
    ['pass_closed', 'This visitor pass is no longer valid.'],
    ['duplicate', 'Already recorded just now.'],
  ] as const)('says %s as %s', (refusal, expected) => {
    expect(describeCampusRefusal(refusal)).toBe(expected);
  });

  it('keeps the three visitor words apart, since each sends the desk to a different record', () => {
    // `pass_expired` is a booking that overran and the desk waits; `pass_closed` is plastic the desk
    // already took back. A single sentence for both would make a returned card look like a visitor
    // who forgot to leave, which is the one mistake the front office cannot recover from a log.
    expect(describeCampusRefusal('pass_expired')).not.toBe(describeCampusRefusal('pass_closed'));
    expect(CAMPUS_REFUSALS.indexOf('pass_closed')).toBe(
      CAMPUS_REFUSALS.indexOf('pass_expired') + 1,
    );
  });

  it('gives every refusal a sentence, so adding one without wording it fails here', () => {
    for (const refusal of CAMPUS_REFUSALS) {
      const sentence = describeCampusRefusal(refusal);
      expect(sentence.length).toBeGreaterThan(0);
      // The gate shows this to whoever is standing at the door, so it names the plastic and never a
      // person, and it never leaks that the card belongs to someone the school does not recognise.
      expect(sentence).not.toMatch(/student|visitor who|assigned to/iu);
    }
  });

  it('keeps the refusal list and the outcome list disjoint in meaning', () => {
    expect(CAMPUS_OUTCOMES).toEqual(['accepted', 'rejected']);
    expect(CAMPUS_OUTCOMES as readonly string[]).not.toContain('duplicate');
  });
});

describe('isCampusDedupeWindow', () => {
  it.each([MIN_CAMPUS_DEDUPE_SECONDS, DEFAULT_CAMPUS_DEDUPE_SECONDS, MAX_CAMPUS_DEDUPE_SECONDS])(
    'accepts %i seconds',
    (value) => {
      expect(isCampusDedupeWindow(value)).toBe(true);
    },
  );

  it.each([0, -1, MIN_CAMPUS_DEDUPE_SECONDS - 1, MAX_CAMPUS_DEDUPE_SECONDS + 1, 3601])(
    'refuses %i seconds',
    (value) => {
      expect(isCampusDedupeWindow(value)).toBe(false);
    },
  );

  it.each([0.5, 60.4, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses %p, which is not a whole number of seconds',
    (value) => {
      expect(isCampusDedupeWindow(value)).toBe(false);
    },
  );

  it('places the default inside the bounds a device row may hold', () => {
    expect(DEFAULT_CAMPUS_DEDUPE_SECONDS).toBeGreaterThan(MIN_CAMPUS_DEDUPE_SECONDS);
    expect(DEFAULT_CAMPUS_DEDUPE_SECONDS).toBeLessThan(MAX_CAMPUS_DEDUPE_SECONDS);
  });
});

describe('campusRefusalForStockStatus', () => {
  it("opens for the one status that means a card is in someone's hands", () => {
    expect(campusRefusalForStockStatus('assigned')).toBeNull();
  });

  it('names a lost card as lost rather than inactive', () => {
    // The office's next move differs: "not in use" is a register question, "reported lost" is a
    // question about a replacement request someone already filed.
    expect(campusRefusalForStockStatus('lost')).toBe('card_lost');
  });

  it.each(RFID_CARD_STOCK_STATUSES.filter((status) => status !== 'assigned' && status !== 'lost'))(
    'refuses a card on the student path that is in %s',
    (status) => {
      // `visitor_pass` belongs here too: the register knows the plastic, so it is not `unknown_card`,
      // and a pass is not a student's credential, so the student resolution path stops at it.
      expect(campusRefusalForStockStatus(status)).toBe('card_inactive');
    },
  );

  it('refuses a status the register has never heard of as inactive', () => {
    expect(campusRefusalForStockStatus('shredded')).toBe('card_inactive');
  });

  it('answers every registered stock status with either nothing or a refusal the API defines', () => {
    for (const status of RFID_CARD_STOCK_STATUSES) {
      const refusal = campusRefusalForStockStatus(status);
      if (refusal !== null) expect(CAMPUS_REFUSALS).toContain(refusal);
    }
  });
});

describe('classifyCampusDevice', () => {
  const nowMs = Date.UTC(2026, 11, 10, 8, 0, 0);

  /** A beat that arrived `seconds` before the reference instant, so every case is a number rather than a sleep. */
  function beatAgo(seconds: number): number {
    return nowMs - seconds * 1_000;
  }

  it('calls a reader with no heartbeat ever recorded never, which is not the word offline', () => {
    // The distinction the office acts on: `offline` is a door that used to answer and stopped, `never`
    // is a board that has not beaten once - flashed before beats, or without a path to the API.
    expect(classifyCampusDevice(nowMs, null)).toBe('never');
  });

  it.each([0, 1, 45, CAMPUS_HEARTBEAT_ONLINE_WINDOW_SECONDS])(
    'reads a beat %i seconds old as online',
    (seconds) => {
      expect(classifyCampusDevice(nowMs, beatAgo(seconds))).toBe('online');
    },
  );

  it.each([CAMPUS_HEARTBEAT_ONLINE_WINDOW_SECONDS + 1, 600, CAMPUS_HEARTBEAT_STALE_WINDOW_SECONDS])(
    'reads a beat %i seconds old as stale',
    (seconds) => {
      expect(classifyCampusDevice(nowMs, beatAgo(seconds))).toBe('stale');
    },
  );

  it.each([CAMPUS_HEARTBEAT_STALE_WINDOW_SECONDS + 1, 3_600, 86_400])(
    'reads a beat %i seconds old as offline',
    (seconds) => {
      expect(classifyCampusDevice(nowMs, beatAgo(seconds))).toBe('offline');
    },
  );

  it('holds each window open on its last instant and shuts it on the first one past', () => {
    // Both thresholds are inclusive on the quiet side, which is the half-open rule the gate already
    // uses for a visit: the boundary second belongs to the older, kinder word.
    expect(classifyCampusDevice(nowMs, beatAgo(89))).toBe('online');
    expect(classifyCampusDevice(nowMs, beatAgo(90))).toBe('online');
    expect(classifyCampusDevice(nowMs, beatAgo(91))).toBe('stale');
    expect(classifyCampusDevice(nowMs, beatAgo(1_199))).toBe('stale');
    expect(classifyCampusDevice(nowMs, beatAgo(1_200))).toBe('stale');
    expect(classifyCampusDevice(nowMs, beatAgo(1_201))).toBe('offline');
  });

  it.each([-1, -30, -86_400])(
    'reads a beat %i seconds in the future as online rather than as a door that has gone quiet',
    (seconds) => {
      // A reader whose clock runs ahead of the server stamps a beat the reference has not aged yet.
      // The age is clamped, so the freshest evidence a device can offer is never an alarm.
      expect(classifyCampusDevice(nowMs, beatAgo(seconds))).toBe('online');
    },
  );

  it('judges from the reference instant it is handed and no clock of its own', () => {
    const seenAtMs = beatAgo(120);

    expect(classifyCampusDevice(nowMs, seenAtMs)).toBe('stale');
    // Same beat, and the only thing that moves is the moment it is read against: a reference an hour
    // before it is a beat that has not aged, a reference an hour after it is a door gone quiet.
    expect(classifyCampusDevice(beatAgo(60), seenAtMs)).toBe('online');
    expect(classifyCampusDevice(nowMs + 3_600_000, seenAtMs)).toBe('offline');
    expect(classifyCampusDevice(nowMs, seenAtMs)).toBe(classifyCampusDevice(nowMs, seenAtMs));
  });

  it('reaches each of the four words once, so the strip can never render a state it has no colour for', () => {
    const seen = [null, beatAgo(10), beatAgo(600), beatAgo(86_400)];

    expect(seen.map((ms) => classifyCampusDevice(nowMs, ms))).toEqual([
      'never',
      'online',
      'stale',
      'offline',
    ]);
    expect([...CAMPUS_DEVICE_STATUSES].sort()).toEqual(
      ['never', 'offline', 'online', 'stale'].sort(),
    );
  });

  it('spaces the windows around the interval the beat travels on', () => {
    // Three beats of grace, so one lost post is not a red panel, and the stale ceiling sits far past
    // the interval so a quiet-but-live gate reads amber rather than broken.
    expect(CAMPUS_HEARTBEAT_ONLINE_WINDOW_SECONDS).toBe(CAMPUS_HEARTBEAT_INTERVAL_SECONDS * 3);
    expect(CAMPUS_HEARTBEAT_STALE_WINDOW_SECONDS).toBeGreaterThan(
      CAMPUS_HEARTBEAT_ONLINE_WINDOW_SECONDS,
    );
    expect(CAMPUS_HEARTBEAT_STALE_WINDOW_SECONDS / 60).toBe(20);
  });
});

describe('campusDeviceStatusLabel', () => {
  it.each([
    ['online', 'Online'],
    ['stale', 'Stale'],
    ['offline', 'Offline'],
    ['never', 'Never'],
  ] as const)('maps %s to %s', (status, expected) => {
    expect(campusDeviceStatusLabel(status)).toBe(expected);
  });

  it('is exhaustive, so a fifth state cannot render as a blank chip', () => {
    const labels = CAMPUS_DEVICE_STATUSES.map(campusDeviceStatusLabel);

    expect(new Set(labels).size).toBe(CAMPUS_DEVICE_STATUSES.length);
    expect(labels.every((label) => /^[A-Z][a-z]+$/.test(label))).toBe(true);
  });
});

describe('campusDeviceStatusHint', () => {
  it('puts the silence in the register rather than in the hardware', () => {
    // The brief's one wording rule for `never`: a door nobody has heard from is a book that has no
    // line in it, not a board that is broken - and the desk that reads "broken" goes looking for a fault.
    expect(campusDeviceStatusHint('never')).toMatch(/heartbeat/i);
    expect(campusDeviceStatusHint('never')).not.toMatch(/broken|faulty|failed|dead|unplug/iu);
  });

  it('says something different about each state, since one sentence for two of them is one question left open', () => {
    const hints = CAMPUS_DEVICE_STATUSES.map(campusDeviceStatusHint);

    expect(new Set(hints).size).toBe(CAMPUS_DEVICE_STATUSES.length);
    expect(hints.every((hint) => hint.endsWith('.'))).toBe(true);
  });
});

describe('campusDeviceStatusTone', () => {
  it.each([
    ['online', 'success'],
    ['stale', 'warning'],
    ['offline', 'danger'],
    ['never', 'neutral'],
  ] as const)('wears %s as %s', (status, expected) => {
    expect(campusDeviceStatusTone(status)).toBe(expected);
  });

  it('spends red on the one state that sends someone to the gate', () => {
    expect(CAMPUS_DEVICE_STATUSES.filter((s) => campusDeviceStatusTone(s) === 'danger')).toEqual([
      'offline',
    ]);
  });

  it('colors a working door and a silent door apart, so the strip is readable without the words', () => {
    const tones = CAMPUS_DEVICE_STATUSES.map(campusDeviceStatusTone);

    expect(new Set(tones).size).toBe(CAMPUS_DEVICE_STATUSES.length);
    expect(campusDeviceStatusTone('never')).not.toBe(campusDeviceStatusTone('offline'));
  });
});

describe('visitorPassStatusLabel', () => {
  it('names the open state by where the person is rather than by the word in the column', () => {
    // The desk reads this as an answer to "is she still in the building", which is what an
    // `active` row means, and `active` alone would sit beside `inactive`-looking card statuses
    // and invite the two vocabularies to be read as one.
    expect(visitorPassStatusLabel('active')).toBe('On site');
  });

  it.each([
    ['returned', 'Returned'],
    ['revoked', 'Revoked'],
  ] as const)('maps %s to %s', (status, expected) => {
    expect(visitorPassStatusLabel(status)).toBe(expected);
  });

  it('is exhaustive, so a fourth state cannot render as a blank chip', () => {
    const labels = VISITOR_PASS_STATUSES.map(visitorPassStatusLabel);
    expect(new Set(labels).size).toBe(VISITOR_PASS_STATUSES.length);
    expect(VISITOR_PASS_STATUSES).toContain('active');
  });
});

describe('classifyVisitorWindow', () => {
  const fromMs = Date.UTC(2026, 10, 30, 8, 0);
  const untilMs = Date.UTC(2026, 10, 30, 18, 0);

  it('opens on the first instant of the booking, because valid_from is inclusive', () => {
    expect(classifyVisitorWindow(fromMs, { fromMs, untilMs })).toBe('current');
  });

  it('closes on the first instant past the booking, because valid_until is exclusive', () => {
    // The minute the desk writes 18:00 as the end of a visit, the visitor is Expired rather than
    // Current. An inclusive `until` here would disagree with the gate, which refuses the tap at the
    // same instant, and the book would list as present someone the reader turns away.
    expect(classifyVisitorWindow(untilMs, { fromMs, untilMs })).toBe('lapsed');
  });

  it.each([[fromMs + 1], [Date.UTC(2026, 10, 30, 13, 0)], [untilMs - 1]])(
    'reads %s inside the booking as current',
    (now) => {
      expect(classifyVisitorWindow(now, { fromMs, untilMs })).toBe('current');
    },
  );

  it.each([[fromMs - 1], [Date.UTC(2026, 10, 29, 8, 0)]])(
    'reads %s before the booking as future',
    (now) => {
      expect(classifyVisitorWindow(now, { fromMs, untilMs })).toBe('future');
    },
  );

  it.each([[untilMs + 1], [Date.UTC(2026, 11, 1, 8, 0)]])(
    'reads %s after the booking as lapsed',
    (now) => {
      expect(classifyVisitorWindow(now, { fromMs, untilMs })).toBe('lapsed');
    },
  );

  it('answers a zero-length booking as lapsed rather than current', () => {
    // A window the desk cannot honour is not a window somebody is inside. The gate already refuses
    // it; the book has to say the same thing, or a filter for `current` rows lists a visit that
    // never could have started.
    expect(classifyVisitorWindow(fromMs, { fromMs, untilMs: fromMs })).toBe('lapsed');
  });
});

describe('visitorWindowStateLabel', () => {
  it.each([
    ['current', 'Current'],
    ['future', 'Upcoming'],
    ['lapsed', 'Expired'],
  ] as const)('names the %s window %s', (window, expected) => {
    expect(visitorWindowStateLabel(window)).toBe(expected);
  });

  it('keeps the two words the badges already print for an open visit', () => {
    // The filter box and the row are read together, so a desk that picks `Expired` finds the rows
    // labelled Expired. A fourth word in either place would make the box describe a list it is not
    // showing.
    expect(visitorWindowStateLabel('future')).toBe(visitorPassDisplayLabel('active', 'future'));
    expect(visitorWindowStateLabel('lapsed')).toBe(visitorPassDisplayLabel('active', 'lapsed'));
  });

  it('calls a current window Current rather than On site', () => {
    // `current` is only the clock. A returned visit whose booking has not run out is still a current
    // window, and the custody list must not use that row to claim somebody is in the building.
    expect(visitorWindowStateLabel('current')).toBe('Current');
    expect(visitorWindowStateLabel('current')).not.toBe(visitorPassStatusLabel('active'));
    expect(visitorPassDisplayLabel('returned', 'current')).toBe('Returned');
  });

  it('is exhaustive, so a fourth window cannot render as a blank option', () => {
    const labels = VISITOR_WINDOW_STATES.map(visitorWindowStateLabel);
    expect(new Set(labels).size).toBe(VISITOR_WINDOW_STATES.length);
    expect(labels.every((label) => label.length > 0)).toBe(true);
    expect(VISITOR_WINDOW_STATES).toContain('current');
  });
});

describe('visitorIdTypeLabel', () => {
  it('names the two documents a lobby sees most often the way their own cards spell them', () => {
    expect(visitorIdTypeLabel('passport')).toBe('Passport');
    expect(visitorIdTypeLabel('drivers_license')).toBe("Driver's License");
  });

  it('carries an escape hatch, because a visitor holding an unlisted document is refused otherwise', () => {
    expect(VISITOR_ID_TYPES).toContain('other');
  });

  it('is exhaustive, so a ninth document cannot render as a blank chip', () => {
    const labels = VISITOR_ID_TYPES.map(visitorIdTypeLabel);
    expect(new Set(labels).size).toBe(VISITOR_ID_TYPES.length);
    expect(labels.every((label) => label.length > 0)).toBe(true);
  });
});

describe('visitorLimitMessage', () => {
  it.each(['fullName', 'host', 'purpose', 'presentedIdNumber'] as const)(
    'states the %s ceiling in its own sentence',
    (field) => {
      expect(visitorLimitMessage(field)).toBe(
        `Keep this to ${VISITOR_TEXT_LIMITS[field]} characters or fewer.`,
      );
    },
  );

  it('gives the sentence the longest room, because it is the one box a person writes into', () => {
    expect(VISITOR_TEXT_LIMITS.purpose).toBeGreaterThan(VISITOR_TEXT_LIMITS.fullName);
    expect(VISITOR_TEXT_LIMITS.purpose).toBeGreaterThan(VISITOR_TEXT_LIMITS.host);
  });

  it('lists a ceiling for every box the book carries, and no more', () => {
    expect(Object.keys(VISITOR_TEXT_LIMITS).sort()).toEqual([
      'fullName',
      'host',
      'presentedIdNumber',
      'purpose',
    ]);
  });

  it('cuts the ID number short of the prose fields, because it is copied rather than written', () => {
    expect(VISITOR_TEXT_LIMITS.presentedIdNumber).toBeLessThan(VISITOR_TEXT_LIMITS.fullName);
  });
});

describe('maskVisitorIdNumber', () => {
  it('keeps the tail the desk uses to tell two cards apart and hides everything before it', () => {
    expect(maskVisitorIdNumber('PS1234567')).toBe('••••••••4567');
  });

  it('never lets a character of the hidden part through', () => {
    expect(maskVisitorIdNumber('PS-2026-0001234567')).not.toContain('2026');
  });

  it('draws one fixed width, so the mask does not report how long the number is', () => {
    const five = maskVisitorIdNumber('12345');
    const forty = maskVisitorIdNumber('PS-2026-0001234567890123456789012');

    expect(five).toMatch(/^•{8}/u);
    expect(forty).toMatch(/^•{8}/u);
    expect(five).toHaveLength(12);
    expect(forty).toHaveLength(12);
  });

  it('shows nothing of a number too short to spare four characters from', () => {
    // The boundary the other way: "the last four" of a four-character number is the number, and the
    // ruling is that the book does not show the number.
    expect(maskVisitorIdNumber('1234')).toBe('••••••••');
    expect(maskVisitorIdNumber('42')).toBe('••••••••');
  });

  it('leaves an absent number absent, because a legacy row has no ID to mask', () => {
    expect(maskVisitorIdNumber(null)).toBeNull();
    expect(maskVisitorIdNumber(undefined)).toBeNull();
  });
});

describe('normalizeVisitorIdNumber', () => {
  it('folds the ways a desk retypes one passport onto the value the book holds', () => {
    for (const typed of ['1234 567A', '1234-567a', '1234.567A', ' 1234/567A ', '1234  567 a']) {
      expect(normalizeVisitorIdNumber(typed), `a desk typing "${typed}"`).toBe('1234567A');
    }
  });

  it('answers to itself, so the search folds once and folds the same either side', () => {
    const once = normalizeVisitorIdNumber('PB-0123456');

    expect(once).toBe('PB0123456');
    expect(normalizeVisitorIdNumber(once)).toBe(once);
  });

  it('refuses to shrink a whole number down to a fragment', () => {
    // The custody search compares this value for equality, so a query has to carry all of it. Were
    // the fold lossy at the ends, a screen that shows four characters of a masked number would
    // become a way of walking the drawer a digit at a time.
    expect(normalizeVisitorIdNumber('1234')).not.toBe(normalizeVisitorIdNumber('1234 567A'));
    expect(normalizeVisitorIdNumber('567A')).not.toBe(normalizeVisitorIdNumber('1234 567A'));
  });

  it('folds a number made of punctuation alone to nothing, which is what the desk is refused', () => {
    expect(normalizeVisitorIdNumber('--- --/')).toBe('');
    expect(normalizeVisitorIdNumber('1234 567A')).not.toBe('');
  });
});

describe('visitorPassWindowProblem', () => {
  const NOW = Date.UTC(2026, 10, 27, 8, 0, 0);
  const HOUR = 3_600_000;
  const DAY = 86_400_000;

  function problem(fromMs: number, untilMs: number): string | null {
    return visitorPassWindowProblem({ fromMs, untilMs, nowMs: NOW });
  }

  it('accepts a visit booked for the rest of the working day', () => {
    expect(problem(NOW, NOW + 4 * HOUR)).toBeNull();
  });

  it.each([
    ['a window that ends the instant it starts', NOW, NOW],
    ['a window that ends before it starts', NOW, NOW - HOUR],
  ])('refuses %s', (_case, fromMs, untilMs) => {
    expect(problem(fromMs, untilMs)).toBe(VISITOR_WINDOW_MESSAGES.ordered);
  });

  it('lets a pass be written back to yesterday, and no further', () => {
    // The boundary is inclusive on the allowed side: `now - 24h` is a visit the desk is catching up
    // on, and one more millisecond is a book kept for a day that has already been closed.
    expect(problem(NOW - VISITOR_PASS_BACKDATE_HOURS * HOUR, NOW + HOUR)).toBeNull();
    expect(problem(NOW - VISITOR_PASS_BACKDATE_HOURS * HOUR - 1, NOW + HOUR)).toBe(
      VISITOR_WINDOW_MESSAGES.tooOld,
    );
  });

  it('refuses a booking that starts beyond the horizon the book is kept for', () => {
    // A pass for next term is a booking nobody can honour yet rather than a long visit, and it is the
    // one rule here a desk can trip by accident - the date box defaults to whatever was typed last.
    expect(
      problem(NOW + MAX_VISITOR_PASS_DAYS * DAY, NOW + MAX_VISITOR_PASS_DAYS * DAY + HOUR),
    ).toBe(VISITOR_WINDOW_MESSAGES.tooFarAhead);
  });

  it('judges the horizon on the end of the window it was handed', () => {
    // The ceiling is on how far out the book reaches, not on how long one row may run: a visit that
    // opens today and closes in 29 days is a whole booking, and one that opens tomorrow and closes
    // six weeks out is a date nobody can honour yet.
    expect(problem(NOW, NOW + (MAX_VISITOR_PASS_DAYS - 1) * DAY)).toBeNull();
    expect(problem(NOW + DAY, NOW + (MAX_VISITOR_PASS_DAYS + 1) * DAY)).toBe(
      VISITOR_WINDOW_MESSAGES.tooFarAhead,
    );
  });

  it('checks the window is a window before it checks when it is', () => {
    expect(problem(NOW + MAX_VISITOR_PASS_DAYS * DAY + DAY, NOW)).toBe(
      VISITOR_WINDOW_MESSAGES.ordered,
    );
    expect(problem(NOW - VISITOR_PASS_BACKDATE_HOURS * HOUR - DAY, NOW - DAY)).toBe(
      VISITOR_WINDOW_MESSAGES.tooOld,
    );
  });

  it('has no opinion about a visit that is already over', () => {
    // The desk is allowed to log a visitor who came and went this morning, and the gate is the thing
    // that refuses their card now - `valid_until` in the past is a closed window, not a bad booking.
    expect(problem(NOW - 5 * HOUR, NOW - HOUR)).toBeNull();
  });
});

describe('defaultVisitorPassWindow', () => {
  const NOW = Date.UTC(2026, 10, 27, 8, 0, 0);

  it('opens the moment the desk starts the form', () => {
    expect(defaultVisitorPassWindow(NOW).fromMs).toBe(NOW);
  });

  it('runs for the working day the visit begins in', () => {
    const { fromMs, untilMs } = defaultVisitorPassWindow(NOW);
    expect(untilMs - fromMs).toBe(DEFAULT_VISITOR_PASS_HOURS * 3_600_000);
  });

  it('produces a window its own rule accepts', () => {
    const { fromMs, untilMs } = defaultVisitorPassWindow(NOW);
    expect(visitorPassWindowProblem({ fromMs, untilMs, nowMs: NOW })).toBeNull();
  });
});
