import { describe, expect, it } from 'vitest';

import { STUDENT_ACCOUNT_STATUSES } from '@rh-sti/shared';

import { accountStatusPollIntervalMs } from './use-account-status';

/**
 * How long a student's page keeps asking whether the office has decided.
 *
 * The screen that refuses Submit does it from a status read at sign-in, so the only thing that
 * turns the refusal into an acceptance is asking again. Asking forever is what the queues do
 * because a queue is never finished; an account that has been verified has, so this is the one
 * status that stops the clock - and the reason a student with nothing outstanding does not leave
 * a request on the API every twenty seconds for the rest of the afternoon.
 */

describe('asking again about the account verdict', () => {
  it('stops once the account is verified', () => {
    expect(accountStatusPollIntervalMs('verified')).toBe(false);
  });

  it('keeps asking for every status the gate refuses on', () => {
    expect(
      STUDENT_ACCOUNT_STATUSES.filter((status) => accountStatusPollIntervalMs(status) !== false),
    ).toEqual(['pending', 'rejected', 'disabled']);
  });

  it('asks at the same beat the review queue and the roster use', () => {
    expect(accountStatusPollIntervalMs('pending')).toBe(20_000);
    expect(accountStatusPollIntervalMs('rejected')).toBe(20_000);
    expect(accountStatusPollIntervalMs('disabled')).toBe(20_000);
  });

  it('asks when there is no answer yet, which is the first render', () => {
    expect(accountStatusPollIntervalMs(null)).toBe(20_000);
    expect(accountStatusPollIntervalMs(undefined)).toBe(20_000);
  });
});
