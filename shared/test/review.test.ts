import { describe, expect, it } from 'vitest';

import { APPLICATION_STATUSES, REVIEW_DECISIONS } from '../src/statuses.js';
import {
  REVIEW_ITEM_KEYS,
  REVIEW_QUEUE_STATUSES,
  decisionPath,
  decisionRequiresReason,
  decisionTarget,
  isDecisionApplicable,
  isReviewItemKey,
  isReviewQueueStatus,
  rejectedItems,
} from '../src/review.js';

describe('review queue membership', () => {
  it('holds exactly the two undecided post-submission statuses', () => {
    expect(REVIEW_QUEUE_STATUSES).toEqual(['submitted', 'under_review']);
    expect(isReviewQueueStatus('submitted')).toBe(true);
    expect(isReviewQueueStatus('needs_correction')).toBe(false);
    expect(isReviewQueueStatus('approved')).toBe(false);
  });
});

describe('decision paths', () => {
  it('rejects a submitted application in one step, the way section 3 allows', () => {
    expect(decisionPath('reject', 'submitted')).toEqual(['rejected']);
  });

  it('walks a submitted application through under_review before approving it', () => {
    expect(decisionPath('approve', 'submitted')).toEqual(['under_review', 'approved']);
    expect(decisionPath('request_correction', 'submitted')).toEqual([
      'under_review',
      'needs_correction',
    ]);
  });

  it('approves an application already under review in one step', () => {
    expect(decisionPath('approve', 'under_review')).toEqual(['approved']);
    expect(decisionPath('request_correction', 'under_review')).toEqual(['needs_correction']);
  });

  it('refuses a decision on anything outside the queue', () => {
    for (const decision of REVIEW_DECISIONS) {
      expect(decisionPath(decision, 'draft')).toBeNull();
      expect(decisionPath(decision, 'approved')).toBeNull();
      expect(decisionPath(decision, 'released')).toBeNull();
      expect(isDecisionApplicable(decision, 'rejected')).toBe(false);
    }
  });

  it('lands on the status its target table promises', () => {
    for (const decision of REVIEW_DECISIONS) {
      const path = decisionPath(decision, 'under_review');
      expect(path).not.toBeNull();
      expect(path?.[path.length - 1]).toBe(decisionTarget(decision));
    }
  });

  it('names only statuses the application vocabulary already contains', () => {
    for (const decision of REVIEW_DECISIONS) {
      for (const status of REVIEW_QUEUE_STATUSES) {
        for (const step of decisionPath(decision, status) ?? []) {
          expect(APPLICATION_STATUSES).toContain(step);
        }
      }
    }
  });
});

describe('decision explanations', () => {
  it('demands a reason from everything except an approval', () => {
    expect(decisionRequiresReason('approve')).toBe(false);
    expect(decisionRequiresReason('reject')).toBe(true);
    expect(decisionRequiresReason('request_correction')).toBe(true);
  });
});

describe('per-item verdicts', () => {
  it('names the three things a reviewer judges', () => {
    expect(REVIEW_ITEM_KEYS).toEqual(['photo', 'signature', 'info']);
    expect(isReviewItemKey('photo')).toBe(true);
    expect(isReviewItemKey('student_number')).toBe(false);
  });

  it('lists only the rejected items, ignoring pending and approved ones', () => {
    expect(rejectedItems({ photo: 'rejected', signature: 'approved', info: 'pending' })).toEqual([
      'photo',
    ]);
    expect(rejectedItems({ photo: 'approved', signature: 'approved', info: 'approved' })).toEqual(
      [],
    );
  });
});
