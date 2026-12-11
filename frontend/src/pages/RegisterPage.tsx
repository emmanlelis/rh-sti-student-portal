import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';

import { ApiRequestError } from '../lib/api';
import { homePathFor, useSession } from '../features/auth/session';
import { safeNextPath } from '../features/auth/next-path';
import {
  REGISTER_FIELDS,
  applyServerIssues,
  emptyRegisterValues,
  isRegisterComplete,
  normalizeRegister,
  validateRegister,
  type RegisterField,
  type RegisterValues,
} from '../features/auth/register-form-model';
import { ErrorPanel } from '../components/ui/feedback';

/**
 * Sign-up for students.
 *
 * The school's roster is what this form writes into, and it does not replace it: a student who
 * registers a number an administrator already created fills in the blanks on that record and
 * keeps whatever the school recorded. Nobody is asked which role they want either - an account
 * made here is a student account, and administrators are bootstrapped by script.
 *
 * A new account works immediately, with one limit: the ID office has not yet confirmed that the
 * person typing the number is the person it belongs to. That is what verification is for, and it
 * is checked when a card is issued, not here.
 */
export function RegisterPage(): ReactNode {
  const { status, user, signUp } = useSession();
  const [params] = useSearchParams();
  const [values, setValues] = useState<RegisterValues>(emptyRegisterValues);
  const [touched, setTouched] = useState<Partial<Record<RegisterField, boolean>>>({});
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const next = safeNextPath(params.get('next'));

  if (status === 'signedIn' && user) {
    return <Navigate to={next ?? homePathFor(user.role)} replace />;
  }

  const submitErrors = validateRegister(values);

  // The server's sentence wins wherever it names a box this form has, because only the database
  // knows whether an address or a student number is already taken.
  const issues = error instanceof ApiRequestError ? error.details : [];
  const { errors, unassigned } = applyServerIssues(submitErrors, issues);

  /**
   * Which problems are marked up.
   *
   * Every box on the page, all of them empty when it opens: a blank field the student has not
   * reached yet is not a mistake, so nothing is flagged until that box has been typed in or until
   * Create account has been pressed. A refusal from the API arrives with the press, so it is
   * already covered by the same rule and its sentence lands under the box it names.
   */
  const visibleErrors: Partial<Record<RegisterField, string>> = {};
  for (const field of Object.keys(errors) as RegisterField[]) {
    if (touched[field] || attempted) visibleErrors[field] = errors[field];
  }

  const failure = error instanceof ApiRequestError ? error : null;
  // The panel is for what no box can carry. A 422 whose every issue landed on a field says
  // nothing more than the fields already say; a 409 or a 500, which arrives with no field at
  // all, has only this panel to be heard through.
  const everyIssueOnAField =
    failure !== null && failure.details.length > 0 && unassigned.length === 0;
  const blockedByValidity = Object.keys(submitErrors).length > 0;

  function edit(field: RegisterField, value: string): void {
    setValues((current) => ({ ...current, [field]: value }));
    setTouched((current) => ({ ...current, [field]: true }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setAttempted(true);

    if (blockedByValidity || pending) return;

    setPending(true);
    setError(null);

    try {
      await signUp(normalizeRegister(values));
      // The session state now says signed in, which redirects this screen - nothing else to do.
    } catch (cause) {
      // Nothing is cleared, not even the passwords: this is the form where the student is writing
      // that secret for the first time, and a refusal that was about an address, or about nobody
      // being home, still expects them to press the button again with it.
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      <section className="rounded-lg border border-hairline bg-surface p-6 shadow-xs">
        <h1 className="text-xl font-semibold tracking-tight text-ink">Create a student account</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Use the details on your school records. If the registrar has already listed you, this form
          completes that entry instead of replacing it; if not, it creates one.
        </p>

        <form
          className="mt-5 flex flex-col gap-4"
          noValidate
          onSubmit={(event) => void handleSubmit(event)}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            {REGISTER_FIELDS.map((spec) => {
              const value = values[spec.field];
              const fieldError = visibleErrors[spec.field];

              return (
                <div
                  key={spec.field}
                  className={
                    spec.field === 'address'
                      ? 'flex flex-col gap-1 sm:col-span-2'
                      : 'flex flex-col gap-1'
                  }
                >
                  <label
                    htmlFor={`register-${spec.field}`}
                    className="text-sm font-medium text-ink"
                  >
                    {spec.label}
                    {spec.required ? null : (
                      <span className="ml-1 text-xs font-normal text-ink-muted">(optional)</span>
                    )}
                  </label>
                  <input
                    id={`register-${spec.field}`}
                    name={spec.field}
                    type={spec.type}
                    value={value}
                    autoComplete={spec.autoComplete}
                    placeholder={spec.placeholder}
                    aria-invalid={fieldError ? true : undefined}
                    aria-describedby={`hint-${spec.field}`}
                    onChange={(event) => edit(spec.field, event.target.value)}
                    className={`rounded-md border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted ${
                      fieldError ? 'border-red-300' : 'border-hairline'
                    }`}
                  />
                  <p id={`hint-${spec.field}`} className="text-xs text-ink-muted">
                    {fieldError ? (
                      <span role="alert" className="text-danger">
                        {fieldError}
                      </span>
                    ) : (
                      spec.hint
                    )}
                  </p>
                  {spec.limit ? (
                    <p
                      className={`text-xs ${value.length > spec.limit ? 'text-danger' : 'text-ink-muted'}`}
                    >
                      {value.length} / {spec.limit}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>

          {failure && !everyIssueOnAField ? <ErrorPanel error={failure} /> : null}

          {failure?.code === 'EMAIL_IN_USE' ? (
            <p className="text-xs text-ink-muted">
              An account already signs in with that address. If it is yours,{' '}
              <Link to="/login" className="font-medium text-brand-700 underline">
                sign in
              </Link>{' '}
              instead - the name on it can be put right with the registrar.
            </p>
          ) : null}

          {failure?.code === 'STUDENT_NUMBER_IN_USE' ? (
            <p className="text-xs text-ink-muted">
              That number already belongs to another account. Sign in if it is yours; otherwise the
              ID office has to sort out which record is correct before a second one exists.
            </p>
          ) : null}

          {failure?.code === 'TOO_MANY_REQUESTS' ? (
            <p className="text-xs text-ink-muted">
              Signing in and signing up share one limit per device. Wait a few minutes and try
              again.
            </p>
          ) : null}

          <button
            type="submit"
            disabled={pending || !isRegisterComplete(values)}
            className="rounded-md bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? 'Creating your account...' : 'Create account'}
          </button>
        </form>
      </section>

      <p className="text-xs text-ink-muted">
        Already registered?{' '}
        <Link to="/login" className="font-medium text-brand-700 underline">
          Sign in
        </Link>
        . The access token this form obtains is kept in memory only, so closing the tab signs you
        out of the API even if the browser still holds the session cookie.
      </p>
    </div>
  );
}
