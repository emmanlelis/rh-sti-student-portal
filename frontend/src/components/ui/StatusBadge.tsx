import type { ReactNode } from 'react';

const tones = {
  neutral: 'bg-slate-100 text-slate-700 ring-slate-300',
  info: 'bg-brand-50 text-brand-700 ring-brand-100',
  success: 'bg-emerald-50 text-success ring-emerald-200',
  warning: 'bg-amber-50 text-warning ring-amber-200',
  danger: 'bg-red-50 text-danger ring-red-200',
} as const;

export type StatusTone = keyof typeof tones;

type StatusBadgeProps = {
  tone: StatusTone;
  label: string;
  /** Screen-reader prefix so colour is never the only signal. */
  srPrefix?: string;
};

export function StatusBadge({ tone, label, srPrefix }: StatusBadgeProps): ReactNode {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold tracking-wide uppercase ring-1 ring-inset ${tones[tone]}`}
    >
      {srPrefix ? <span className="sr-only">{`${srPrefix}: `}</span> : null}
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}
