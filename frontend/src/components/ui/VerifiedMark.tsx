import type { ReactNode } from 'react';

/**
 * The one fact a name carries about an account: the office has said yes to this student.
 *
 * A mark rather than the word "Verified", because the word has to be read and the shape is recognised.
 * It sits beside whatever identifies the student on that screen - the name, or the student number on
 * the student's own page, where the name is not repeated - and nowhere else, which is also why it has
 * no colour-only meaning: `pending` and `rejected` keep their badges, since a second icon would have
 * to be guessed at while a check can be read as itself.
 *
 * `role="img"` with a label is what makes it say "Verified" to a screen reader and to nobody else -
 * the drawing is decoration, the sentence is the content, and the `title` is for the administrator who
 * hover-checks what a green tick on their own screen was supposed to mean.
 */
export function VerifiedMark({ label = 'Verified' }: { readonly label?: string } = {}): ReactNode {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex size-4 shrink-0 translate-y-0.5 items-center justify-center rounded-full bg-emerald-100 text-success"
    >
      <svg
        aria-hidden
        viewBox="0 0 16 16"
        className="size-3"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3 8.5 6.5 12 13 4.5" />
      </svg>
    </span>
  );
}
