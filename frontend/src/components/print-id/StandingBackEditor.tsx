import type { ReactNode } from 'react';

import {
  OIC_SIGNABLE_COLUMNS,
  type OicSignatureCell,
  type PrincipalSignature,
} from '@rh-sti/shared';

import {
  type StampCell,
  type StandingBackDesk,
  toggleOicCell,
} from '../../features/print-id/card-back-desk';
import { ErrorPanel } from '../ui/feedback';
import { PrincipalSignaturePad } from './PrincipalSignaturePad';
import { StampGridFields } from './StampGridFields';

/**
 * What the school keeps on file, so that no card has to be signed at the desk.
 *
 * The panel above it, per card, answers "what does the office want on *this* card". This one answers
 * the question underneath it for every card at once: whose hand goes in which box of the school-year
 * grid, and which years the grid prints. It is what the school asked for when signing a hundred cards
 * one at a time stopped being a plan - and it is deliberately not a template the office applies to
 * cards, because a template copied onto a row is a row that keeps last year’s Principal after the
 * school signs a new one. The cards store nothing and read this instead, so one save here moves every
 * card that was never overruled.
 *
 * The Principal's standing hand is signed above, not here. The owner ruled on 2026-11-23 that one pad
 * for that signature is enough, and the per-card panel is the one that kept it; a card with no ink of
 * its own still prints whatever hand the school stored, and nothing on this screen writes it.
 *
 * One thing about the ink is worth saying out loud at a printing counter. The Officer in Charge signs
 * *inside the boxes it checks* - the school’s initials are its signature, so the mark takes every box it
 * is chosen into and the typed initials in those boxes step aside; every other box keeps its text and
 * every rule of the table stays where the school’s own card puts it. And the ink here is the same
 * strokes the card prints - stored as points, drawn by the card’s own geometry, no photograph of a
 * signature anywhere.
 */

export function StandingBackEditor({
  desk,
  hasOicInk,
  dirty,
  pending,
  error,
  onOicInkChange,
  onOicCellsChange,
  onCellChange,
  onSave,
}: {
  readonly desk: StandingBackDesk;
  readonly hasOicInk: boolean;
  readonly dirty: boolean;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onOicInkChange: (ink: PrincipalSignature) => void;
  readonly onOicCellsChange: (cells: readonly OicSignatureCell[]) => void;
  readonly onCellChange: (row: number, cell: StampCell, value: string) => void;
  readonly onSave: () => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface-muted p-3">
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold text-ink">Sign once for every card</p>
        <p className="text-xs text-ink-muted">
          Whatever is stored here is what a card prints when the office has written nothing on that
          card - the Principal&rsquo;s signature, the Officer in Charge&rsquo;s signature and the
          boxes of the school-year grid they print in, and the school years the grid shows. Saving
          here changes the queue, not a card: the hundred cards printed tomorrow carry this ink
          without anybody signing them, and the one card someone signed by hand keeps its own
          signature instead.
        </p>
      </div>

      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium text-ink">Signature of the Officer in Charge</p>
        <PrincipalSignaturePad
          id="standing-oic-signature"
          whose="the Officer in Charge’s"
          initialInk={desk.oicSignature}
          hasStoredInk={hasOicInk}
          disabled={pending}
          onApply={onOicInkChange}
        />
        <fieldset className="flex flex-wrap gap-x-4 gap-y-1" disabled={pending}>
          <legend className="text-xs font-medium text-ink">Sign in which boxes</legend>
          {desk.stampRows.map((row, rowIndex) =>
            OIC_SIGNABLE_COLUMNS.map((column) => {
              const value = `${rowIndex}:${column}`;
              const cell = { row: rowIndex, column };
              const checked = desk.oicCells.some(
                (other) => other.row === cell.row && other.column === cell.column,
              );

              return (
                <label
                  key={value}
                  className="flex items-center gap-1 text-xs text-ink-muted"
                  htmlFor={`standing-oic-cell-${value}`}
                >
                  <input
                    id={`standing-oic-cell-${value}`}
                    type="checkbox"
                    value={value}
                    checked={checked}
                    disabled={pending}
                    onChange={() => onOicCellsChange(toggleOicCell(desk.oicCells, cell))}
                  />
                  {`Row ${rowIndex + 1} · ${column === 'firstInitials' ? 'first' : 'second'} Initials`}
                </label>
              );
            }),
          )}
        </fieldset>
      </div>

      <div className="flex flex-col gap-2">
        <StampGridFields
          label="School years"
          idPrefix="standing-stamp"
          rows={desk.stampRows}
          pending={pending}
          onCellChange={onCellChange}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={onSave}
          disabled={!dirty || pending}
          className="rounded-md border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-muted disabled:text-ink-muted"
        >
          {pending ? 'Saving for the school…' : dirty ? 'Save for every card' : 'Nothing to save'}
        </button>

        <p className="max-w-md text-xs text-ink-muted">
          {dirty
            ? 'The card on screen is not what the school has on file yet.'
            : 'Every unsigned card prints exactly what is stored here.'}
        </p>
      </div>

      {error ? <ErrorPanel error={error} context="the school’s standing card back" /> : null}
    </div>
  );
}
