import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import type { CardBackDefaults } from '@rh-sti/shared';

import { ErrorPanel, LoadingPanel } from '../ui/feedback';
import { StatusBadge } from '../ui/StatusBadge';
import { useApplicationDetail } from '../../features/applications/use-application';
import { CARD_HEIGHT_MM, CARD_WIDTH_MM } from '../../features/print-id/print-layout';
import { IdCardFace } from '../print-id/IdCardFace';
import { releasedCardFace } from '../../features/student-account/released-card';
import type { WireIdRecord } from '../../features/id-records/types';
import type { WireStudentMe } from '../../features/student-account/types';
import { formatStatusLabel, idRecordTone } from '../../lib/status-presentation';
import { useDocumentObjectUrl } from './DocumentImage';

/**
 * The card a student is holding, drawn by the component that puts it on paper.
 *
 * Once the office hands the card over, the paperwork stops being the interesting thing about this
 * section, and it starts being the confusing thing: a submitted application next to a card that already
 * works reads as a request still waiting. So the released student is shown the card itself - both faces,
 * from `IdCardFace`, the same component the print desk previews with and the print sheet cuts with, at
 * the millimetres the plastic is.
 *
 * Nothing here is a second drawing of the card. The name, the programme lines and the two pictures come
 * from the application this card was cut from, the framing and the written back come from the card's own
 * row, and the school's standing ink comes with the student's read. That is the same precedence the desk
 * resolves, so what this screen shows is what was printed rather than what resembles it.
 */
export function ReleasedIdCardPanel({
  card,
  student,
  standingBack,
}: {
  readonly card: WireIdRecord;
  readonly student: WireStudentMe['student'];
  readonly standingBack: CardBackDefaults;
}): ReactNode {
  // The application this card names, not the newest one - a student who has since filed a replacement
  // must not watch an old card repaint itself from a draft that has not been judged yet.
  const detail = useApplicationDetail(card.applicationId);
  const application = detail.data?.application;

  // Two bearer fetches, because a stored path is an API path and never something this browser may put
  // in an `src`. The card face draws the empty box both faces get when a picture has not arrived.
  const photo = useDocumentObjectUrl(application?.documents.photo?.contentPath ?? null);
  const signature = useDocumentObjectUrl(application?.documents.signature?.contentPath ?? null);

  const cardFace = releasedCardFace({
    record: card,
    student,
    application,
    imageUrls: { photo: photo.url, signature: signature.url },
    standing: standingBack,
  });

  const failed = detail.isError;
  const arriving = detail.isPending || photo.state === 'loading' || signature.state === 'loading';

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            Your released ID
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            Card <span className="font-medium text-ink">{card.idNumber}</span> has been printed and
            handed to you. This is the card itself, not an application still being processed.
          </p>
        </div>
        <StatusBadge
          tone={idRecordTone(card.status)}
          label={`${formatStatusLabel(card.status)} / Active`}
          srPrefix="Card"
        />
      </header>

      {failed ? <ErrorPanel error={detail.error} context="the card you were issued" /> : null}

      {!failed && arriving ? <LoadingPanel label="Loading the two faces of your card." /> : null}

      {!failed && !arriving ? (
        <>
          <div className="flex flex-wrap gap-4">
            {(['front', 'back'] as const).map((side) => (
              <figure key={side} className="flex flex-col gap-1.5">
                <figcaption className="text-xs font-semibold tracking-wide text-ink-muted uppercase">
                  {side}
                </figcaption>
                <div className="max-w-full overflow-x-auto rounded-lg border border-hairline bg-surface-muted p-2">
                  <IdCardFace face={side} card={cardFace} />
                </div>
              </figure>
            ))}
          </div>

          <p className="text-xs text-ink-muted">
            Each face is {CARD_WIDTH_MM}mm &times; {CARD_HEIGHT_MM}mm - the size of the card in your
            hand. The learner reference number is the one exception: the office types it for the run
            it prints and keeps no copy of it, so this picture has nothing to show in that box while
            your card does.
          </p>

          <p className="text-sm">
            <Link to="/requests" className="font-medium text-brand-700 underline">
              See the application and the status history behind this card
            </Link>
          </p>
        </>
      ) : null}
    </div>
  );
}
