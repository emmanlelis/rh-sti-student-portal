import { describe, expect, it } from 'vitest';

import { directionTone, eventTone, formatTapAge, tapDetails, tapHeadline } from './feed-display';
import type { WireCampusEventItem } from './types';

/**
 * The monitor's four display decisions, tested as data.
 *
 * A wall screen nobody is standing at is where a wrong bucket of "3 h ago" or a refusal coloured the
 * same as an entrance goes unnoticed the longest, so the arithmetic below is written out rather than
 * described: every boundary of the age scale appears with the number either side of it.
 */

const NOW = Date.parse('2026-11-26T08:00:00.000Z');

function event(overrides: Partial<WireCampusEventItem> = {}): WireCampusEventItem {
  return {
    id: 'e-1',
    occurredAt: new Date(NOW - 30_000).toISOString(),
    direction: 'in',
    directionLabel: 'IN',
    outcome: 'accepted',
    refusal: null,
    refusalMessage: null,
    uidDisplay: '04:A2:1F:33',
    deviceName: 'Entrance',
    deviceLocation: 'Main door',
    holderKind: 'student',
    holderLabel: 'Student',
    holderName: 'Juan Dela Cruz',
    studentNumber: '2024-0142',
    host: null,
    purpose: null,
    hasPhotograph: true,
    photoStudentId: 's-1',
    ...overrides,
  };
}

describe('formatTapAge', () => {
  it('counts the first minute as now rather than as zero', () => {
    expect(formatTapAge(new Date(NOW).toISOString(), NOW)).toBe('just now');
    expect(formatTapAge(new Date(NOW - 59_000).toISOString(), NOW)).toBe('just now');
  });

  it('turns over at exactly a minute, an hour and a day', () => {
    expect(formatTapAge(new Date(NOW - 60_000).toISOString(), NOW)).toBe('1 min ago');
    expect(formatTapAge(new Date(NOW - 3_599_000).toISOString(), NOW)).toBe('59 min ago');
    expect(formatTapAge(new Date(NOW - 3_600_000).toISOString(), NOW)).toBe('1 h ago');
    expect(formatTapAge(new Date(NOW - 86_399_000).toISOString(), NOW)).toBe('23 h ago');
    expect(formatTapAge(new Date(NOW - 86_400_000).toISOString(), NOW)).toBe('1 d ago');
    expect(formatTapAge(new Date(NOW - 3 * 86_400_000).toISOString(), NOW)).toBe('3 d ago');
  });

  /**
   * The gate's clock is the server's and this one is the browser's, and the two are not promised to
   * each other. A reader that reported a tap four seconds into the office's future would otherwise
   * print "-4 s ago", which reads as a broken screen rather than as the four seconds it is.
   */
  it('calls a tap from a clock running ahead just now', () => {
    expect(formatTapAge(new Date(NOW + 4_000).toISOString(), NOW)).toBe('just now');
  });

  it('says so when there is no time to count from', () => {
    expect(formatTapAge('not a moment', NOW)).toBe('no time');
  });
});

describe('the colour of a door', () => {
  it('gives the two gates different ones', () => {
    expect(directionTone('in')).toBe('success');
    expect(directionTone('out')).toBe('info');
  });

  it('makes a refusal red at either door, and only a refusal', () => {
    expect(eventTone(event({ direction: 'in' }))).toBe('success');
    expect(eventTone(event({ direction: 'out' }))).toBe('info');
    expect(eventTone(event({ direction: 'in', outcome: 'rejected', refusal: 'card_lost' }))).toBe(
      'danger',
    );
    expect(
      eventTone(event({ direction: 'out', outcome: 'rejected', refusal: 'unknown_card' })),
    ).toBe('danger');
  });
});

describe('tapHeadline', () => {
  it('names the student, then the visitor, from the row the joins reached', () => {
    expect(tapHeadline(event())).toBe('Juan Dela Cruz');
    expect(
      tapHeadline(event({ holderKind: 'visitor', holderName: 'Tres Ocampo', studentNumber: null })),
    ).toBe('Tres Ocampo');
  });

  it('falls back to the plastic when nobody was named behind it', () => {
    expect(
      tapHeadline(
        event({
          outcome: 'rejected',
          refusal: 'unknown_card',
          holderKind: null,
          holderLabel: null,
          holderName: null,
          studentNumber: null,
          hasPhotograph: false,
          photoStudentId: null,
        }),
      ),
    ).toBe('Card 04:A2:1F:33');
  });

  it('treats a blank name as no name', () => {
    expect(tapHeadline(event({ holderName: '   ' }))).toBe('Card 04:A2:1F:33');
  });
});

describe('tapDetails', () => {
  it('leads a student with the number printed on their card', () => {
    expect(tapDetails(event())).toEqual(['2024-0142', 'Student']);
    expect(tapDetails(event({ studentNumber: null }))).toEqual(['No student number', 'Student']);
  });

  it('gives a visitor the two facts the front desk wrote with the pass', () => {
    expect(
      tapDetails(
        event({
          holderKind: 'visitor',
          holderLabel: 'Visitor',
          holderName: 'Tres Ocampo',
          studentNumber: null,
          host: 'Registrar',
          purpose: 'Transcript request',
          hasPhotograph: false,
          photoStudentId: null,
        }),
      ),
    ).toEqual(['Visitor', 'Host: Registrar', 'Purpose: Transcript request']);
  });

  it('drops the lines a booking left blank instead of printing the word null', () => {
    expect(
      tapDetails(
        event({
          holderKind: 'visitor',
          holderLabel: 'Visitor',
          host: null,
          purpose: null,
          studentNumber: null,
        }),
      ),
    ).toEqual(['Visitor']);
  });

  it('says nothing about a card nobody holds', () => {
    expect(
      tapDetails(event({ outcome: 'rejected', refusal: 'no_holder', holderKind: null })),
    ).toEqual([]);
  });
});
