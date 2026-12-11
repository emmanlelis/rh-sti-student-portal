import {
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MIN_MESSAGE,
  STUDENT_ACCOUNT_STATUSES,
} from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import {
  EMPTY_RESET_FORM,
  RESET_MISMATCH_MESSAGE,
  RESET_PASSWORD_HINT,
  canResetPassword,
  canSubmitReset,
  resetNotice,
  validateReset,
  type ResetForm,
} from './password-reset-model';

/**
 * The rules behind the two boxes an administrator fills in to reset a secret.
 *
 * These tests are the reason the rules live outside the page: a component can only be checked by
 * rendering it, and this suite has no renderer. What matters here is that the length promise is the
 * server's own rather than a paraphrase of it, and that the pair of boxes is what stands between a
 * mistyped secret and a student who cannot sign in with the password the office handed over.
 */

const GOOD = 'a completely new secret phrase';

function form(overrides: Partial<ResetForm> = {}): ResetForm {
  return { password: GOOD, confirmPassword: GOOD, ...overrides };
}

describe('which section offers a new secret', () => {
  it.each(STUDENT_ACCOUNT_STATUSES)('offers it for %s', (status) => {
    expect(canResetPassword(status)).toBe(status === 'verified');
  });

  it('withholds it from All accounts, where the rows are every verdict at once', () => {
    // The office that wants to hand back a secret clicks Verified first. This is the ruling the screen
    // was changed to, so it is worth pinning: a reset is not offered beside a Verify or a Restore
    // button, only in the list of students whose account already works.
    expect(canResetPassword('')).toBe(false);
  });
});

describe('the two boxes', () => {
  it('accepts a password the server would accept', () => {
    expect(validateReset(form())).toEqual({});
    expect(canSubmitReset(form())).toBe(true);
  });

  it('gives the password the length promise the server keeps', () => {
    const short = 'x'.repeat(PASSWORD_MIN_LENGTH - 1);

    expect(validateReset(form({ password: short, confirmPassword: short })).password).toBe(
      PASSWORD_MIN_MESSAGE,
    );
    // The hint on screen states the same number the message is built from, so the two cannot drift.
    expect(RESET_PASSWORD_HINT).toContain(String(PASSWORD_MIN_LENGTH));
    expect(
      validateReset(form({ password: 'x'.repeat(PASSWORD_MIN_LENGTH) })).password,
    ).toBeUndefined();
  });

  it('refuses a password the server would refuse', () => {
    const long = 'x'.repeat(201);

    expect(validateReset(form({ password: long, confirmPassword: long })).password).toBe(
      PASSWORD_MAX_MESSAGE,
    );
  });

  it('refuses a box that was left empty', () => {
    // A confirm box nobody typed in is not a mismatch, it is an unfinished form.
    expect(validateReset(form({ confirmPassword: '' }))).toEqual({});
    expect(canSubmitReset(form({ confirmPassword: '' }))).toBe(false);

    expect(validateReset({ password: '', confirmPassword: '' })).toEqual({
      password: PASSWORD_MIN_MESSAGE,
    });
    expect(canSubmitReset({ password: '', confirmPassword: '' })).toBe(false);
  });

  it('says the two disagree as soon as the second box has something in it', () => {
    // The same rule the sign-up screen keeps: the mismatch appears on the first letter that is not
    // the same, rather than waiting for a whole retyping that never comes.
    expect(validateReset({ password: GOOD, confirmPassword: 'a' })).toEqual({
      confirmPassword: RESET_MISMATCH_MESSAGE,
    });
    expect(canSubmitReset({ password: GOOD, confirmPassword: 'a' })).toBe(false);
  });

  it('refuses two boxes that disagree, and says which one', () => {
    expect(validateReset(form({ confirmPassword: 'a completely new secret phrasf' }))).toEqual({
      confirmPassword: RESET_MISMATCH_MESSAGE,
    });
  });

  it('keeps a space the administrator typed', () => {
    const spaced = '  a phrase with edges  ';

    expect(validateReset(form({ password: spaced, confirmPassword: spaced }))).toEqual({});
    expect(EMPTY_RESET_FORM).toEqual({ password: '', confirmPassword: '' });
  });
});

describe('what the screen says afterwards', () => {
  it('reports the student, the number and the sessions the server ended', () => {
    const notice = resetNotice('Juan Dela Cruz', '2026-00001', 3);

    expect(notice).toContain('Juan Dela Cruz');
    expect(notice).toContain('2026-00001');
    expect(notice).toContain('3 sessions were signed out.');
  });

  it('says one session in the singular', () => {
    expect(resetNotice('Maria Santos', '2026-00002', 1)).toContain('1 session was signed out.');
  });

  it('does not claim a sign-out that did not happen', () => {
    expect(resetNotice('Pedro Quimbo', '2026-00003', 0)).toContain('No session was open');
  });

  it('is honest about the tab that is still open', () => {
    // The one sentence a student could otherwise use to argue that the reset did nothing.
    expect(resetNotice('Juan Dela Cruz', '2026-00001', 2)).toContain(
      'until its access token expires',
    );
  });

  it('never repeats the secret it was given', () => {
    expect(resetNotice('Juan Dela Cruz', '2026-00001', 2)).not.toContain(GOOD);
  });
});
