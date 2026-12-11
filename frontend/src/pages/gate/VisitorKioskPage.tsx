import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import type { VisitorIdType } from '@rh-sti/shared';

import { ErrorPanel } from '../../components/ui/feedback';
import {
  hasErrors,
  newVisitorForm,
  visitorRequestBody,
  VISITOR_ID_TYPE_OPTIONS,
  type VisitorForm,
  type VisitorFormErrors,
} from '../../features/visitors/book-model';
import {
  heldIdLine,
  kioskConfirmationRows,
  KIOSK_HOLDING_NOTE,
  KIOSK_WINDOW_HOURS,
  kioskStepErrors,
  stepForIssue,
  type KioskStep,
} from '../../features/visitors/kiosk-model';
import type { WireVisitorPass } from '../../features/visitors/types';
import { useIssueVisitorPass } from '../../features/visitors/use-visitors';
import { ApiRequestError } from '../../lib/api';

/**
 * The check-in screen at the counter: a visitor answers about themselves, an officer lends the card.
 *
 * This is the visitor book's own write, opened to a queue. It exists because the person who knows a
 * visitor's name, who they are seeing and what document they left on the counter is the visitor, and the
 * person who knows which card is on the shelf is the officer - so the screen asks each of them in turn
 * and hands the booking to the same `POST /visitors` the office's book uses. There is no second write
 * path, no kiosk-only rule and no kiosk-only column: the book is the record, and a visit written here is
 * a row in it the moment the scanner answers.
 *
 * Three things follow from standing at a counter rather than inside the office:
 *
 * - **the guard stays.** The address wears no header, no rail and no sign-out, but it is reached only by
 *   a signed-in administrator's session, because the screen books a pass and takes custody of a
 *   document. A visitor cannot sign in to it, and a session that lapsed overnight is sent to sign in
 *   with this address in `next` - the same recovery the two gate kiosks use.
 * - **it reads nothing.** No list, no other visitor's name, no count of who is in the building. The
 *   screen's whole circle is the one visit being booked, so it cannot leak the others by being looked
 *   at.
 * - **it never ends a visit.** Return, revoke and the document hand-back belong to the book, where an
 *   officer sees the row. A departure pressed here would be a stranger signing away somebody else's
 *   pass.
 *
 * The confirmation carries the masked document the desk is holding, because a person who hands over a
 * passport is entitled to see the school write down which one - and the number itself stays behind the
 * mask, since the screen is facing outward.
 */
export function VisitorKioskPage(): ReactNode {
  const [step, setStep] = useState<KioskStep>('visitor');
  const [form, setForm] = useState<VisitorForm>(() => newVisitorForm(Date.now()));
  const [errors, setErrors] = useState<VisitorFormErrors>({});
  const [issued, setIssued] = useState<WireVisitorPass | null>(null);
  const issue = useIssueVisitorPass();

  useEffect(() => {
    document.title = 'Visitor check-in \u00b7 RH-STI';
  }, []);

  /** The step being left is the only thing checked, so a half-filled visit never reaches the book. */
  function advance(event: FormEvent): void {
    event.preventDefault();

    const problems = kioskStepErrors(step, form, Date.now());
    setErrors(problems);
    if (hasErrors(problems)) return;

    if (step === 'visitor') {
      setStep('staff');
      return;
    }

    issue.mutate(visitorRequestBody(form), {
      onSuccess: (result) => {
        setIssued(result.pass);
        setStep('confirmed');
      },
      // A refusal about a box the visitor answered goes back to that box rather than parking the
      // sentence on a screen that has nothing to fix.
      onError: (error) => {
        const details = error instanceof ApiRequestError ? error.details : [];
        const first = details[0];
        const blamed = first === undefined ? null : stepForIssue(first.path);
        if (blamed !== null) setStep(blamed);
      },
    });
  }

  /** The next person in the queue, with nothing carried over from the last one. */
  function nextVisitor(): void {
    issue.reset();
    setErrors({});
    setIssued(null);
    setForm(newVisitorForm(Date.now()));
    setStep('visitor');
  }

  return (
    <div className="min-h-dvh bg-page text-ink">
      <div className="mx-auto flex min-h-dvh w-full max-w-3xl flex-col gap-6 px-5 py-6 sm:px-8 sm:py-8">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-hairline pb-4">
          <div>
            <p className="text-xs uppercase tracking-widest text-ink-muted">
              RH-STI &middot; reception
            </p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight sm:text-3xl">
              {step === 'confirmed' ? 'You are checked in' : 'Visitor check-in'}
            </h1>
          </div>

          {step === 'confirmed' ? null : (
            <p className="text-sm text-ink-muted" role="status">
              {step === 'visitor'
                ? 'Step 1 of 2 \u00b7 about you'
                : 'Step 2 of 2 \u00b7 the officer'}
            </p>
          )}
        </header>

        {step === 'confirmed' && issued !== null ? (
          <Confirmation pass={issued} onNext={nextVisitor} />
        ) : (
          <form className="flex flex-col gap-5" onSubmit={advance} noValidate>
            {step === 'visitor' ? (
              <>
                <KioskField
                  id="kiosk-full-name"
                  label="Your name"
                  hint="As it appears on the document you are leaving."
                  value={form.fullName}
                  error={errors.fullName}
                  onChange={(value) => setForm({ ...form, fullName: value })}
                />
                <KioskField
                  id="kiosk-host"
                  label="Who are you here to see?"
                  hint="The staff member or the office."
                  value={form.host}
                  error={errors.host}
                  onChange={(value) => setForm({ ...form, host: value })}
                />
                <KioskField
                  id="kiosk-purpose"
                  label="Reason for the visit"
                  hint="A sentence is fine."
                  value={form.purpose}
                  error={errors.purpose}
                  onChange={(value) => setForm({ ...form, purpose: value })}
                />
                <KioskChoice
                  id="kiosk-id-type"
                  label="Document you are leaving with us"
                  placeholder="Choose the document"
                  hint="The school holds it while you are in the building."
                  value={form.presentedIdType}
                  error={errors.presentedIdType}
                  options={VISITOR_ID_TYPE_OPTIONS}
                  onChange={(value) =>
                    setForm({ ...form, presentedIdType: value as VisitorIdType | '' })
                  }
                />
                <KioskField
                  id="kiosk-id-number"
                  label="Number on that document"
                  placeholder="Copy it as printed"
                  hint="Only the last characters ever appear back on a screen."
                  value={form.presentedIdNumber}
                  error={errors.presentedIdNumber}
                  onChange={(value) => setForm({ ...form, presentedIdNumber: value })}
                />

                <p>
                  <button
                    type="submit"
                    className="w-full rounded-md border border-brand-600 bg-brand-600 px-5 py-3 text-lg font-semibold text-white transition-colors hover:bg-brand-700"
                  >
                    Continue
                  </button>
                </p>
              </>
            ) : (
              <>
                <p className="text-sm text-ink-muted">
                  The officer scans the card and books the hours. A pass is the school&rsquo;s
                  visitor stock on the shelf, and one card is on one visit at a time.
                </p>

                <KioskField
                  id="kiosk-uid"
                  label="Card UID"
                  placeholder="Scan or type it"
                  autoFocus
                  hint="The number on the plastic being lent out."
                  value={form.uid}
                  error={errors.uid}
                  onChange={(value) => setForm({ ...form, uid: value })}
                />
                <div className="grid gap-5 sm:grid-cols-2">
                  <KioskField
                    id="kiosk-from"
                    label="Valid from"
                    type="datetime-local"
                    hint={`Opens now, and the school books a visit for ${KIOSK_WINDOW_HOURS} hours.`}
                    value={form.validFrom}
                    error={errors.validFrom}
                    onChange={(value) => setForm({ ...form, validFrom: value })}
                  />
                  <KioskField
                    id="kiosk-until"
                    label="Valid until"
                    type="datetime-local"
                    hint="The first instant the gate no longer opens."
                    value={form.validUntil}
                    error={errors.validUntil}
                    onChange={(value) => setForm({ ...form, validUntil: value })}
                  />
                </div>

                {issue.isError ? <ErrorPanel error={issue.error} context="the booking" /> : null}

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setErrors({});
                      setStep('visitor');
                    }}
                    className="rounded-md border border-hairline bg-surface px-4 py-2.5 text-sm font-medium text-ink-muted transition-colors hover:bg-brand-50 hover:text-brand-700"
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={issue.isPending}
                    className="flex-1 rounded-md border border-brand-600 bg-brand-600 px-5 py-3 text-lg font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
                  >
                    {issue.isPending ? 'Booking\u2026' : 'Issue pass'}
                  </button>
                </div>
              </>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

/**
 * The full-screen answer, written from the row the booking returned.
 *
 * Every line is the server&rsquo;s: the name it stored, the card it named, the window it judged against
 * its own transaction, and the mask it sent back. The one sentence this screen owns is the promise about
 * the document, which is the kiosk&rsquo;s to make and the book&rsquo;s to keep.
 */
function Confirmation({
  pass,
  onNext,
}: {
  readonly pass: WireVisitorPass;
  readonly onNext: () => void;
}): ReactNode {
  const held = heldIdLine(pass);

  return (
    <div className="flex flex-1 flex-col justify-center gap-6 py-6">
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-6 shadow-xs sm:p-8">
        <p className="text-xs uppercase tracking-widest text-success">Pass issued</p>
        <p className="mt-2 text-3xl font-semibold tracking-tight text-ink">{pass.fullName}</p>

        <dl className="mt-5 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          {kioskConfirmationRows(pass).map((row) => (
            <div key={row.label}>
              <dt className="text-xs text-ink-muted">{row.label}</dt>
              <dd className="mt-0.5 text-ink">{row.value}</dd>
            </div>
          ))}
        </dl>

        {held !== null ? (
          <div className="mt-6 border-t border-emerald-200 pt-5">
            <p className="text-lg font-semibold text-ink">Holding: {held}</p>
            <p className="mt-1 text-sm text-warning">{KIOSK_HOLDING_NOTE}</p>
          </div>
        ) : null}
      </div>

      <p className="text-sm text-ink-muted">
        Show this card at the gate. Hand your ID back at the counter when you leave.
      </p>

      <button
        type="button"
        onClick={onNext}
        className="w-full rounded-md border border-brand-600 bg-brand-600 px-5 py-4 text-lg font-semibold text-white transition-colors hover:bg-brand-700"
      >
        Next visitor
      </button>
    </div>
  );
}

/** One box, at the size a hand reaches for on a counter. */
function KioskField({
  id,
  label,
  value,
  hint,
  error,
  type = 'text',
  placeholder,
  autoFocus,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  hint: string;
  error: string | undefined;
  type?: 'text' | 'datetime-local';
  placeholder?: string;
  autoFocus?: boolean;
  onChange: (value: string) => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-base font-medium text-ink">
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint`}
        className={`rounded-md border bg-surface px-4 py-3 text-lg text-ink placeholder:text-ink-muted ${
          error ? 'border-red-300' : 'border-hairline'
        }`}
      />
      <p id={`${id}-hint`} className="text-sm text-ink-muted">
        {error ? (
          <span role="alert" className="text-danger">
            {error}
          </span>
        ) : (
          hint
        )}
      </p>
    </div>
  );
}

/** The document, chosen from the eight the school has a word for, and never defaulted. */
function KioskChoice({
  id,
  label,
  value,
  hint,
  error,
  placeholder,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  hint: string;
  error: string | undefined;
  placeholder: string;
  options: readonly { readonly value: string; readonly label: string }[];
  onChange: (value: string) => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-base font-medium text-ink">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint`}
        className={`rounded-md border bg-surface px-4 py-3 text-lg text-ink ${
          error ? 'border-red-300' : 'border-hairline'
        }`}
      >
        <option value="">{placeholder}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <p id={`${id}-hint`} className="text-sm text-ink-muted">
        {error ? (
          <span role="alert" className="text-danger">
            {error}
          </span>
        ) : (
          hint
        )}
      </p>
    </div>
  );
}
