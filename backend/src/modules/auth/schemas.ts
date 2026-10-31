import { z } from 'zod';
import { emailSchema, studentNumberSchema } from '@rh-sti/shared';

/**
 * Every accepted shape for the auth endpoints.
 *
 * Length limits are not decoration: the password is handed to argon2 and the name
 * fields reach a `text` column, so an unbounded string is an unbounded cost. 200
 * characters is far past any real password and well inside what a user can paste.
 */

export const PASSWORD_MIN_LENGTH = 10;

const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters.`)
  .max(200, 'That password is too long.');

const nameField = (label: string) =>
  z.string().trim().min(1, `${label} is required.`).max(80, `${label} is too long.`);

const middleNameField = z
  .string()
  .trim()
  .max(80, 'Middle name is too long.')
  .optional()
  .transform((value) => (value ? value : null));

/**
 * Both password-confirming schemas enforce the match server-side rather than trusting
 * the form, and neither trims: a leading space the user typed is part of their password.
 */
export const registerStudentSchema = z
  .object({
    studentNumber: studentNumberSchema,
    firstName: nameField('First name'),
    middleName: middleNameField,
    lastName: nameField('Last name'),
    email: emailSchema,
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((values) => values.password === values.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
  });

export type RegisterStudentForm = z.infer<typeof registerStudentSchema>;

export const loginSchema = z.object({
  email: emailSchema,
  // Login does not re-check the composition rules: a password set elsewhere still has
  // to be verifiable, and rejecting on shape would publish the policy to attackers.
  password: z.string().min(1, 'Enter your password.').max(512, 'That password is too long.'),
});

export type LoginForm = z.infer<typeof loginSchema>;

export const changePasswordSchema = z
  .object({
    currentPassword: z
      .string()
      .min(1, 'Enter your current password.')
      .max(512, 'That password is too long.'),
    newPassword: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((values) => values.newPassword === values.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
  });

export type ChangePasswordForm = z.infer<typeof changePasswordSchema>;
