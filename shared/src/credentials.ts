import { z } from 'zod';

/**
 * The password rule, in one place because two programs have to give the same answer.
 *
 * The API refuses a registration or a password change that breaks it, and a browser form that
 * guesses would tell the student their password was fine until the request came back refused.
 * `backend/src/modules/auth/schemas.ts` imports this rather than keeping its own copy, and the
 * sign-up screen checks the same numbers and shows the same sentences, so the rule cannot drift
 * from the server's.
 *
 * Length is the only axis on purpose. There is no "one symbol, one digit, one uppercase" rule:
 * a long passphrase is easier to remember and harder to guess than `P@ssw0rd1`, and printing an
 * alphabet on a sign-in screen publishes the shape of every weak account in the system.
 */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

/** Named so a sign-up screen shows the sentence the API will answer with, not a paraphrase of it. */
export const PASSWORD_MIN_MESSAGE = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
export const PASSWORD_MAX_MESSAGE = 'That password is too long.';

/** Not trimmed: a space the user typed inside their password is part of their password. */
export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, PASSWORD_MIN_MESSAGE)
  .max(PASSWORD_MAX_LENGTH, PASSWORD_MAX_MESSAGE);
