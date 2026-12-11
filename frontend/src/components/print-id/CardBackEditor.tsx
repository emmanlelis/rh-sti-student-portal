import type { ReactNode } from 'react';

import { MAX_PRINCIPAL_NAME_CHARACTERS, type PrincipalSignature } from '@rh-sti/shared';

import { CARD_BACK } from '../../features/print-id/print-layout';
import { ErrorPanel } from '../ui/feedback';
import { FIELD_CLASS } from './StampGridFields';
import { PrincipalSignaturePad } from './PrincipalSignaturePad';

/**
 * The two things the office writes on the back of one card.
 *
 * The Principal's name and the signature above the rule - the only marks on either face that are the
 * school's decision about *this* card rather than either the student's own record or the standing text
 * every card shares. They sit in the desk's own panel, beside the number typed on the front, because
 * the office types them the same way it types that: looking at the card they land on.
 *
 * The stamp rows are not here. The school ruled on 2026-11-23 that the years and initials are typed
 * once on the standing panel below, for every card, and a second box for the same two rows on the
 * same screen was the second answer it removed. A card that already carries its own rows still prints
 * them; nothing on this panel writes them.
 *
 * Sharing is the other half of what this panel shows. A card that stores nothing prints what the school
 * keeps on file for every card, so the pad is seeded with the standing hand rather than with an empty
 * box - and the save body sends `null` for anything that still equals it, so the ink stays the school's
 * and one re-signing reaches the whole queue. The override is for the week it is not.
 *
 * The ink shows the resolved card rather than a copy of what was typed. That is what lets one field be
 * edited while another is still showing what the record holds, and it is the reason the preview is the
 * same object the save body is built from: a panel that kept its own text would
 * be a panel that could print something other than what it showed. The name box is the desk's own
 * typing, so that it can be emptied - an empty box means the standing Principal, which is what the
 * card prints and what the placeholder says, rather than a name the box typed back at itself.
 */

export function CardBackEditor({
  principalName,
  ink,
  hasStoredInk,
  cardNumber,
  dirty,
  pending,
  error,
  onNameChange,
  onInkChange,
  onSave,
}: {
  /** The name the card prints right now, standing default included. */
  readonly principalName: string;
  /** The strokes the card prints right now, or none for a rule that prints unsigned. */
  readonly ink: PrincipalSignature;
  /** Whether this card already has ink saved on it, which names the pad's button. */
  readonly hasStoredInk: boolean;
  readonly cardNumber: string;
  readonly dirty: boolean;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onNameChange: (name: string) => void;
  readonly onInkChange: (ink: PrincipalSignature) => void;
  readonly onSave: () => void;
}): ReactNode {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface-muted p-3">
      <p className="text-sm font-semibold text-ink">Write the back of this card</p>

      <label
        className="flex flex-wrap items-center gap-2 text-sm text-ink"
        htmlFor="card-back-name"
      >
        <span className="w-28 font-medium">Principal</span>
        <input
          id="card-back-name"
          type="text"
          value={principalName}
          maxLength={MAX_PRINCIPAL_NAME_CHARACTERS}
          onChange={(event) => onNameChange(event.target.value)}
          placeholder={CARD_BACK.signatory}
          disabled={pending}
          className={`${FIELD_CLASS} w-72`}
        />
      </label>

      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium text-ink">Signature over the rule</p>
        {/* Remounted per card, which is the whole of the isolation between two students' ink: the pad
            starts from what this card stores and cannot carry a flourish to the next record. */}
        <PrincipalSignaturePad
          key={cardNumber}
          id="principal-signature"
          initialInk={ink}
          hasStoredInk={hasStoredInk}
          disabled={pending}
          onApply={onInkChange}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={onSave}
          disabled={!dirty || pending}
          className="rounded-md border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-muted disabled:text-ink-muted"
        >
          {pending ? 'Saving the back…' : dirty ? 'Save the back' : 'Nothing to save'}
        </button>

        {dirty ? (
          <p className="max-w-md text-xs text-ink-muted">
            The card on screen is not the back this record holds yet.
          </p>
        ) : null}
      </div>

      {error ? <ErrorPanel error={error} context={`the back of ${cardNumber}`} /> : null}
    </div>
  );
}
