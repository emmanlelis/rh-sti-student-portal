import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { ReviewItemKey, ReviewStatus } from '@rh-sti/shared';

import { REVIEW_ITEMS, approvalBlocker } from './decision-controls';

/**
 * The gate on the Approve button.
 *
 * An approval is one sentence about three parts, and the three dropdowns that make it up open on
 * `pending` - which means the button used to be clickable before any of them had been read. This is
 * the rule that stops that, and it is two files wide: the rule itself, which is arithmetic over the
 * verdicts and gets tested as such, and the page that obeys it, which is JSX and is read as text.
 *
 * What the unit alone cannot prove is that the page asks the rule about the verdicts on the screen
 * rather than the ones on file, and that it applies it to Approve only. A send-back that waits for
 * three approvals would be a worse screen than the one that approved too eagerly.
 */

const PAGE = readFileSync(
  new URL('../../pages/admin/ReviewDetailPage.tsx', import.meta.url),
  'utf8',
);
const FLAT = PAGE.replace(/\s+/g, ' ');

function verdicts(
  given: Partial<Record<ReviewItemKey, ReviewStatus>> = {},
): Record<ReviewItemKey, ReviewStatus> {
  return { photo: 'pending', signature: 'pending', info: 'pending', ...given };
}

describe('the rule', () => {
  it('says nothing when every part has been approved', () => {
    expect(
      approvalBlocker(verdicts({ photo: 'approved', signature: 'approved', info: 'approved' })),
    ).toBeNull();
  });

  it('refuses a request nobody has judged yet', () => {
    // This is the state the page opens in, and the whole reason the gate exists: the button used to
    // work here.
    expect(approvalBlocker(verdicts())).toBe(
      'Set Photograph, Signature and Student information to Approved first.',
    );
  });

  it('names the parts still outstanding, in the order the screen lists them', () => {
    expect(approvalBlocker(verdicts({ photo: 'approved' }))).toBe(
      'Set Signature and Student information to Approved first.',
    );
    expect(approvalBlocker(verdicts({ photo: 'approved', info: 'approved' }))).toBe(
      'Set Signature to Approved first.',
    );
  });

  it('names them the way the reviewer sees them', () => {
    // A sentence that called the parts something else would be a puzzle in the middle of a decision.
    const sentence = approvalBlocker(verdicts());
    for (const item of REVIEW_ITEMS) expect(sentence).toContain(item.label);
  });

  it('blocks an approval over a part that was sent back', () => {
    // The API refuses this contradiction too; the reviewer learns it from a greyed button instead of
    // from a rejected request after typing a remark.
    expect(approvalBlocker(verdicts({ photo: 'approved', info: 'rejected' }))).toBe(
      'Set Signature and Student information to Approved first.',
    );
  });

  it('treats a verdict the record never carried as not approved', () => {
    // The request body is partial and a queue row can hold nothing for a part. Silence is not a
    // judgement, so it cannot unlock the button.
    expect(approvalBlocker({ photo: 'approved', signature: 'approved' })).toBe(
      'Set Student information to Approved first.',
    );
  });
});

describe('the page that obeys it', () => {
  it('asks the rule about the verdicts on the screen', () => {
    // `current` is the saved review with the dropdowns over it; `application.review` alone would
    // leave the button greyed out no matter what the reviewer selected.
    expect(FLAT).toContain('const approveBlocker = approvalBlocker(current);');
    expect(PAGE).toContain('value={current[item.key]}');
  });

  it('greys out Approve and only Approve', () => {
    expect(PAGE).toContain(
      "const waitingOnParts = control.decision === 'approve' ? approveBlocker : null;",
    );
    expect(FLAT).toContain(
      'disabled={ decision.isPending || missingReason || missingRejectedPart || waitingOnParts !== null || preview === null }',
    );
  });

  it('says why the button is greyed out', () => {
    // A disabled control with no reason next it is a button the reviewer works around rather than
    // obeys - and the other two captions already explain their own waits.
    expect(FLAT).toContain(": (waitingOnParts ?? preview ?? 'Not possible from this status.')");
  });

  it('dims the button it disables', () => {
    expect(PAGE).toContain('disabled:cursor-not-allowed disabled:opacity-50');
  });
});
