import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { ReleasedIdCardPanel } from '../components/applications/ReleasedIdCardPanel';
import { ReplacementRequestForm } from '../components/applications/ReplacementRequestForm';
import { LoadingPanel } from '../components/ui/feedback';
import {
  DEFAULT_FORM_KIND,
  FORM_CHOICES,
  FORM_QUERY_PARAM,
  formChoiceFor,
  parseFormKind,
  type ApplicationFormKind,
} from '../features/student-account/id-application-forms';
import { releasedCardOf } from '../features/student-account/released-card';
import { useMyCard } from '../features/student-account/use-replacement';
import { StudentApplicationPage } from './StudentApplicationPage';

/**
 * The section that houses both ways a student can ask for an ID.
 *
 * Two forms, one address. The choice is kept in the query string rather than in local state, so a
 * reload, a Back press and a link sent to a student all land on the same form - and the switcher is
 * plain links, so nothing here has to know how to render the form it is not showing.
 *
 * The student ID application form is mounted on both choices, and unchanged: its draft creation,
 * uploads, submit step and status timeline all still belong to it. On the replacement half it is not
 * decoration - filing a request opens a draft replacement application, and that draft is the newest
 * row the form reads, so the affidavit, the copied photograph and the Submit step are all reached
 * from the one screen. On the new half it yields to the card once that card has been released, which
 * is the one thing on this page a student with plastic in their pocket no longer needs to read.
 *
 * This page adds no rule of its own about which form a student may use - a replacement that is not
 * possible is refused by the API, in the API's words.
 */
export function StudentIdApplicationPage(): ReactNode {
  const [params] = useSearchParams();
  const kind = parseFormKind(params.get(FORM_QUERY_PARAM)) ?? DEFAULT_FORM_KIND;

  return (
    <div className="flex flex-col gap-5">
      <FormSwitcher kind={kind} />

      {kind === 'replacement' ? (
        <>
          <ReplacementRequestForm />
          {/* The form under the request is not decoration: the affidavit, the copied photograph and the
              Submit step of the draft this request opened all live there. */}
          <StudentApplicationPage />
        </>
      ) : (
        <NewApplicationTab />
      )}
    </div>
  );
}

/**
 * The new-application half: the form, until the card it was filed for is in the student's hand.
 *
 * A student whose card has been released is shown the card rather than the paperwork, because a
 * submitted application next to a card that already works reads as a request still waiting. Only
 * `released` earns that - a card on the shelf, one that was replaced and one that was deactivated are
 * all still the office's, and their students are shown the same form they always were.
 *
 * The check is the same read the replacement half makes, so it costs no request of its own, and the
 * wait for its answer is shown rather than skipped: rendering the form first and the card a moment
 * later is the flash this swap is meant to end. A read that fails is not a reason to hide the form
 * behind it, so an error answers with the paperwork.
 */
function NewApplicationTab(): ReactNode {
  const { isLoading, error, idRecords, student, standingBack } = useMyCard();
  const card = releasedCardOf(idRecords);

  if (isLoading) return <LoadingPanel label="Checking whether your card has been released." />;
  if (error || !card || !student) return <StudentApplicationPage />;

  return <ReleasedIdCardPanel card={card} student={student} standingBack={standingBack} />;
}

function FormSwitcher({ kind }: { kind: ApplicationFormKind }): ReactNode {
  return (
    <nav aria-label="Which ID application form" className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {FORM_CHOICES.map((choice) => (
          <Link
            key={choice.kind}
            to={`/id-application?${FORM_QUERY_PARAM}=${choice.kind}`}
            aria-current={choice.kind === kind ? 'page' : undefined}
            className={`rounded-md border px-3.5 py-2 text-sm font-medium transition-colors ${
              choice.kind === kind
                ? 'border-brand-700 bg-brand-700 text-white'
                : 'border-hairline bg-surface text-ink hover:bg-surface-muted'
            }`}
          >
            {choice.label}
          </Link>
        ))}
      </div>
      <p className="text-sm text-ink-muted">{formChoiceFor(kind).blurb}</p>
    </nav>
  );
}
