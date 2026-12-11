import { describe, expect, it } from 'vitest';

import {
  APPLICATION_STATUS_TRANSITIONS,
  allowedTransitions,
  canTransition,
  isEditable,
  isRfidCardUnissued,
  requiresReason,
  stepIndex,
} from '../src/transitions.js';
import { RFID_CARD_STOCK_STATUSES } from '../src/statuses.js';
import { computeApplicationReadiness } from '../src/application-readiness.js';

describe('the RFID stock vocabulary', () => {
  it("calls unissued plastic stock and a visitor's pass, and nothing else", () => {
    // One rule, read by three surfaces: the register's buttons, the replay on a second scan, and the
    // two office endings. `assigned` is not in it because a student holds that card, and the four
    // endings are not in it because they have no future to retire or void into.
    for (const status of RFID_CARD_STOCK_STATUSES) {
      expect(isRfidCardUnissued(status)).toBe(status === 'in_stock' || status === 'visitor_pass');
    }
  });
});

describe('application status transitions', () => {
  it('permits the happy path end to end', () => {
    const happyPath = [
      'draft',
      'submitted',
      'under_review',
      'approved',
      'for_printing',
      'ready_for_release',
      'released',
    ] as const;

    happyPath.slice(1).forEach((to, index) => {
      expect(canTransition(happyPath[index] ?? to, to)).toBe(true);
    });
  });

  // Phase 5D made readiness an administrator's action on the card rather than a step behind an RFID
  // assignment, so `for_printing -> ready_for_release` is the route every new card takes. The old
  // route is not deleted: rows already sitting in `rfid_assigned` were written under the previous
  // lifecycle and still have to reach `released`.
  it('keeps the legacy rfid_assigned route open while making it optional', () => {
    expect(canTransition('for_printing', 'rfid_assigned')).toBe(true);
    expect(canTransition('rfid_assigned', 'ready_for_release')).toBe(true);
    expect(canTransition('for_printing', 'ready_for_release')).toBe(true);
  });

  it('refuses to skip verification and jump straight to printing', () => {
    expect(canTransition('submitted', 'for_printing')).toBe(false);
    expect(canTransition('draft', 'approved')).toBe(false);
  });

  it('lets a corrected application be resubmitted', () => {
    expect(canTransition('under_review', 'needs_correction')).toBe(true);
    expect(canTransition('needs_correction', 'submitted')).toBe(true);
  });

  it('treats rejected and replaced as terminal', () => {
    expect(allowedTransitions('rejected')).toEqual([]);
    expect(allowedTransitions('replaced')).toEqual([]);
  });

  it('routes every live status into the replacement branch', () => {
    const replacementSources = Object.entries(APPLICATION_STATUS_TRANSITIONS)
      .filter(([, targets]) => targets.includes('replacement_requested'))
      .map(([source]) => source);

    expect(replacementSources).toEqual(
      expect.arrayContaining([
        'approved',
        'for_printing',
        'rfid_assigned',
        'ready_for_release',
        'released',
      ]),
    );
  });

  it('locks editing once an application is submitted', () => {
    expect(isEditable('draft')).toBe(true);
    expect(isEditable('needs_correction')).toBe(true);
    expect(isEditable('submitted')).toBe(false);
    expect(isEditable('approved')).toBe(false);
  });

  it('demands a reason for negative outcomes only', () => {
    expect(requiresReason('rejected')).toBe(true);
    expect(requiresReason('needs_correction')).toBe(true);
    expect(requiresReason('approved')).toBe(false);
  });

  it('places released at the end of the student progress track', () => {
    expect(stepIndex('released')).toBe(5);
    expect(stepIndex('rejected')).toBe(-1);
  });

  // The track and the union are different things. `rfid_assigned` is still persisted data that the
  // CHECK constraints accept, but it is no longer a step a student watches their card climb, and
  // `stepIndex` says so the same way it says so for every other off-track status.
  it('leaves the legacy rfid_assigned status off the progress track', () => {
    expect(stepIndex('rfid_assigned')).toBe(-1);
    expect(stepIndex('for_printing')).toBe(3);
    expect(stepIndex('ready_for_release')).toBe(4);
  });
});

describe('computeApplicationReadiness', () => {
  const complete = {
    hasStudentNumber: true,
    hasFullName: true,
    hasProgramme: true,
    hasAddress: true,
    hasContactNumber: true,
    hasPhotograph: true,
    hasSignature: true,
  };

  it('allows submission when everything is present', () => {
    expect(computeApplicationReadiness(complete)).toEqual({ canSubmit: true, missing: [] });
  });

  it('reports the photograph and signature as separate gaps', () => {
    const result = computeApplicationReadiness({
      ...complete,
      hasPhotograph: false,
      hasSignature: false,
    });
    expect(result.missing).toEqual(['photograph', 'signature']);
  });

  it('collapses any missing contact detail into one student_information gap', () => {
    const result = computeApplicationReadiness({ ...complete, hasContactNumber: false });
    expect(result.missing).toEqual(['student_information']);
    expect(result.canSubmit).toBe(false);
  });
});
