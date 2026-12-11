import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';

import {
  GATE_LOG_PAGE_BREAK_CLASS,
  GATE_LOG_PAGE_CLASS,
  GATE_LOG_SHEET_CLASS,
  GATE_LOG_TABLE_CLASS,
  type GateLogPage,
} from '../../features/campus/gate-log';
import { CARD_SCHOOL } from '../../features/print-id/print-layout';
import { formatDateTime } from '../../lib/status-presentation';

/**
 * The pages the printer gets when somebody asks for a gate log.
 *
 * Two screens hand rows to this component - the office's search and a learner's own log - and print the
 * same document, because a school that keeps two gate-log layouts keeps two stories about the same tap.
 * The only thing the caller decides is the foot line: the office states the search it typed, a student
 * states the days they bounded the ledger by.
 *
 * The same mechanism the card desk uses: the sheet is portalled into `document.body`, outside the
 * application, and the print rule in `src/index.css` hides everything that is not it while a printable
 * log is on the screen. That is what keeps the rail, the tab bar and the search boxes off a document a
 * registrar signs.
 *
 * One sheet per subject, in the order {@link buildLogPages} put them, and the sheet does no grouping or
 * sorting of its own - the document's honesty is decided in the model, and markup that re-derived the
 * order would be a second opinion nobody asked for.
 *
 * It is mounted whenever there are rows, not only while the print dialogue is open. A sheet built at the
 * moment of printing is a sheet the browser has not laid out yet, and `window.print()` captures the page
 * as it stands, so the first print of a log would come out as the previous one.
 */
export function GateLogSheet({
  pages,
  foot,
  truncated,
  ranAt,
  printedBy,
  stampRef,
}: {
  readonly pages: readonly GateLogPage[];
  /** What the sheet says about how it came to exist - the office's search, or the learner's dates. */
  readonly foot: string;
  readonly truncated: boolean;
  /** When the search answered, in milliseconds - the sheet prints it as the document's own date. */
  readonly ranAt: number;
  readonly printedBy: string;
  /** The print line, stamped in place by the panel so the time is the print's and not the render's. */
  readonly stampRef: RefObject<HTMLSpanElement | null>;
}): ReactNode {
  return createPortal(
    // A second copy of a list the office can already see, made for paper rather than for them.
    <div className={GATE_LOG_SHEET_CLASS} aria-hidden>
      {pages.map((page, index) => (
        <section
          key={page.key}
          className={`${GATE_LOG_PAGE_CLASS}${index < pages.length - 1 ? ` ${GATE_LOG_PAGE_BREAK_CLASS}` : ''}`}
        >
          <header className="border-b-2 border-brand-700 pb-1">
            <p className="text-[9pt] font-semibold uppercase tracking-wide text-brand-700">
              {CARD_SCHOOL.name}
            </p>
            <h2 className="text-[15pt] font-bold text-ink">Campus gate log</h2>
          </header>

          <SubjectBlock page={page} />

          <PassageTable page={page} />

          <p className="mt-2 text-[9.5pt]">
            {page.facts.map((fact) => (
              <span key={fact.label} className="mr-4">
                <span className="font-semibold">{`${fact.label}: `}</span>
                {fact.value}
              </span>
            ))}
          </p>

          <footer className="mt-3 border-t border-hairline pt-1 text-[8.5pt] text-ink-muted">
            <p>{`${foot}${truncated ? ' - the oldest passages fall outside this sheet' : ''}`}</p>
            <p>{`Log answered ${formatDateTime(new Date(ranAt).toISOString())} · ${page.rows.length} ${
              page.rows.length === 1 ? 'passage' : 'passages'
            } on this sheet`}</p>
            <p>
              <span ref={stampRef}>{`Printed by ${printedBy}`}</span>
            </p>
          </footer>
        </section>
      ))}
    </div>,
    document.body,
  );
}

/**
 * Who the sheet is about, once, at the top.
 *
 * The class line and the card list are separate rows because a person whose card was replaced has two
 * numbers here and one name above them; folding the cards into the identity lines would read as though
 * the school has two records.
 */
function SubjectBlock({ page }: { page: GateLogPage }): ReactNode {
  return (
    <section className="mt-3">
      <h3 className="text-[13pt] font-bold uppercase text-ink">{page.name}</h3>

      {page.holderLines.length > 0 ? (
        <p className="text-[9.5pt] text-ink">{page.holderLines.join(' · ')}</p>
      ) : (
        <p className="text-[9.5pt] font-semibold text-danger">
          No record behind this card - the gate could not name anybody
        </p>
      )}

      <p className="text-[9.5pt] text-ink-muted">{`Card read: ${page.cards.join(', ')}`}</p>
    </section>
  );
}

/**
 * The passages, oldest first, with the outcome written rather than coloured.
 *
 * A photocopy of a green and a red badge is two grey rows; a photocopy of "Refused: card reported lost"
 * still says what happened. That is the whole reason this column holds the server's own sentence.
 */
function PassageTable({ page }: { page: GateLogPage }): ReactNode {
  return (
    <table className={`${GATE_LOG_TABLE_CLASS} mt-3`}>
      <thead>
        <tr className="border-b border-ink text-left text-[9pt] uppercase tracking-wide">
          <th className="w-[30mm] py-1 font-semibold">Date</th>
          <th className="w-[17mm] py-1 font-semibold">Time</th>
          <th className="w-[19mm] py-1 font-semibold">Gate</th>
          <th className="w-[52mm] py-1 font-semibold">Door</th>
          <th className="py-1 font-semibold">Outcome</th>
        </tr>
      </thead>
      <tbody>
        {page.rows.map((row) => (
          <tr key={row.id} className="border-b border-hairline align-top text-[9.5pt]">
            <td className="py-1 tabular-nums">{row.date}</td>
            <td className="py-1 tabular-nums">{row.time}</td>
            <td className="py-1 font-bold">{row.directionLabel}</td>
            <td className="py-1">{row.door}</td>
            <td className={row.refusal ? 'py-1 font-semibold text-danger' : 'py-1'}>
              {row.refusal ?? 'Accepted'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
