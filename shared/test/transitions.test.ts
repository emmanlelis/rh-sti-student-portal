import { describe, expect, it } from 'vitest';

import {
  APPLICATION_STATUS_TRANSITIONS,
  allowedTransitions,
  canTransition,
  isEditable,
  requiresReason,
  stepIndex,
} from '../src/transitions.js';
import { computeApplicationReadiness } from '../src/application-readiness.js';

describe('application status transitions', () => {
  it('permits the happy path end to end', () => {
    const happyPath = [
      'draft',
      'submitted',
      'under_review',
      'approved',
      'for_printing',
      'rfid_assigned',
      'ready_for_release',
      'released',
    ] as const;

    happyPath.slice(1).forEach((to, index) => {
      expect(canTransition(happyPath[index] ?? to, to)).toBe(true);
    });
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
    expect(stepIndex('released')).toBe(6);
    expect(stepIndex('rejected')).toBe(-1);
  });
});

describe('computeApplicationReadiness', () => {
  const complete = {
    hasStudentNumber: true,
    hasFullName: true,
    hasCourseAndYear: true,
    hasAddress: true,
    hasContactNumber: true,
    hasSchoolEmail: true,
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
    const result = computeApplicationReadiness({ ...complete, hasSchoolEmail: false });
    expect(result.missing).toEqual(['student_information']);
    expect(result.canSubmit).toBe(false);
  });
});
