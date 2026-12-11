import type { ReactNode } from 'react';

import {
  MAX_STAMP_INITIALS_CHARACTERS,
  MAX_STAMP_YEAR_CHARACTERS,
  type CardStampRow,
} from '@rh-sti/shared';

import { type StampCell } from '../../features/print-id/card-back-desk';

/**
 * The school years, typed.
 *
 * One box per row of the printed grid, and only the year: the office ruled on 2026-11-23 that the
 * initials beside it are what the Officer in Charge's signature replaces, so the four boxes that used
 * to type them went and the two that name the term stayed. The printed grid is untouched by that - it
 * still draws three cells and their rules - and a row keeps printing whatever initials it already
 * holds, because the save still carries the whole grid.
 *
 * The rows are what travels, not the cell: {@link stampRowWith} hands back the whole grid for a
 * keystroke in one box, and the panel saves the whole grid with it.
 */

/** The one box shape the panel uses, so a school year looks like every other field on the desk. */
export const FIELD_CLASS =
  'rounded-md border border-hairline bg-surface px-2 py-1.5 text-sm text-ink';

/** What each column is for, in the words the desk needs beside the box rather than on the card. */
const CELL_LABELS: Record<StampCell, string> = {
  schoolYear: 'School Year',
  firstInitials: 'First initials',
  secondInitials: 'Second initials',
};

/** The cells this grid lets the office type, in the order the printed row shows them. */
const TYPED_CELLS: readonly StampCell[] = ['schoolYear'];

/** The cell's own ceiling, so the desk is stopped at the length the route refuses rather than by it. */
function cellLimit(cell: StampCell): number {
  if (cell === 'schoolYear') return MAX_STAMP_YEAR_CHARACTERS;
  return MAX_STAMP_INITIALS_CHARACTERS;
}

export function StampGridFields({
  /** The caption beside the first row, which names whose grid this is. */
  label,
  /** Keeps the panels' inputs addressable without colliding in the document. */
  idPrefix,
  rows,
  pending,
  onCellChange,
}: {
  readonly label: string;
  readonly idPrefix: string;
  readonly rows: readonly CardStampRow[];
  readonly pending: boolean;
  readonly onCellChange: (row: number, cell: StampCell, value: string) => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-2">
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2">
          <span className="w-28 text-sm font-medium text-ink">{index === 0 ? label : ''}</span>
          {TYPED_CELLS.map((cell) => (
            <label
              key={cell}
              className="flex items-center gap-1.5 text-xs text-ink-muted"
              htmlFor={`${idPrefix}-${index}-${cell}`}
            >
              <span className="sr-only">{CELL_LABELS[cell]}</span>
              <input
                id={`${idPrefix}-${index}-${cell}`}
                type="text"
                value={row[cell]}
                maxLength={cellLimit(cell)}
                placeholder={CELL_LABELS[cell]}
                onChange={(event) => onCellChange(index, cell, event.target.value)}
                disabled={pending}
                className={`${FIELD_CLASS} w-52`}
              />
            </label>
          ))}
        </div>
      ))}
    </div>
  );
}
