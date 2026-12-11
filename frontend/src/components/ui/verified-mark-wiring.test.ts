import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That a verified student is marked, in every place their name is.
 *
 * The rule itself is three lines and lives in `isVerifiedAccount`; what no unit test of it can see is
 * the twelve call sites. A surface that forgets the import shows the word where its neighbours show a
 * tick, a surface that asks `=== 'verified'` again drifts the moment the vocabulary grows, and a
 * surface that keeps both the mark and the badge says "verified" twice. All three are edits to a JSX
 * file, invisible to a model test, so the sources are read as text here.
 *
 * The exclusions are pinned too, because a boundary nobody wrote down is a boundary somebody crosses
 * next week: the printed card is artwork, not a screen, and the header's name is the identity read at
 * sign-in, which a decision since then may have revoked.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const ACCOUNTS_PAGE = sourceOf('../../pages/admin/AccountManagementPage.tsx');
const REVIEW_QUEUE_PAGE = sourceOf('../../pages/admin/ReviewQueuePage.tsx');
const REVIEW_DETAIL_PAGE = sourceOf('../../pages/admin/ReviewDetailPage.tsx');
const RELEASED_REGISTER = sourceOf('../../pages/admin/ReleasedIdsPage.tsx');
const PRINT_ID_PAGE = sourceOf('../../pages/admin/PrintIdPage.tsx');
// The credential ledger since the owner's ruling of 2026-11-29 split the RFID page into four screens;
// the mark belongs to the assignment row, which is the one that names a student.
const RFID_PAGE = sourceOf('../../pages/admin/rfid/AssignmentsPanel.tsx');
const RFID_TAG_LIST = sourceOf('../../pages/admin/rfid/ToTagPanel.tsx');
const STUDENT_APPLICATION_PAGE = sourceOf('../../pages/StudentApplicationPage.tsx');
const STUDENT_PROFILE_PAGE = sourceOf('../../pages/StudentProfilePage.tsx');
const CARD_FACE = sourceOf('../../components/print-id/IdCardFace.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');

/** Every screen that names a student, and the call that decides its mark. */
const MARKED_SURFACES: ReadonlyArray<readonly [string, string, string]> = [
  ['Account Management', ACCOUNTS_PAGE, 'isVerifiedAccount(item.accountStatus)'],
  ['the review queue', REVIEW_QUEUE_PAGE, 'isVerifiedAccount(item.accountStatus)'],
  ['the review detail', REVIEW_DETAIL_PAGE, 'isVerifiedAccount(application.accountStatus)'],
  ['the released register', RELEASED_REGISTER, 'isVerifiedAccount(item.accountStatus)'],
  ['the card desk', PRINT_ID_PAGE, 'isVerifiedAccount(item.accountStatus)'],
  ['the credential ledger', RFID_PAGE, 'isVerifiedAccount(item.accountStatus)'],
  ['the printed-cards list', RFID_TAG_LIST, 'isVerifiedAccount(item.accountStatus)'],
  ["the student's own application", STUDENT_APPLICATION_PAGE, 'isVerifiedAccount(accountStatus)'],
  ["the student's own profile", STUDENT_PROFILE_PAGE, 'isVerifiedAccount(accountStatus)'],
];

describe('the check mark beside a student', () => {
  it.each(MARKED_SURFACES)('%s draws the mark', (_label, source) => {
    expect(source).toContain('<VerifiedMark');
  });

  it.each(MARKED_SURFACES)('%s asks the one rule, of the live account', (_label, source, call) => {
    // `accountStatus` is the column read today on every one of these surfaces. A snapshot field - the
    // name's own `information` block, the session's copy - would be the verdict as it stood when the
    // paperwork was filed, which is a different fact and the wrong one to put beside a name an
    // administrator is about to act on.
    expect(source).toContain(call);
  });

  it('leaves no surface comparing the status by hand', () => {
    for (const [, source] of MARKED_SURFACES) {
      const markLine = source
        .split('\n')
        .find((line) => line.includes('<VerifiedMark'))
        ?.trim();
      expect(markLine).toBeDefined();
      // The mark is drawn from the helper, or from a name bound to it a few lines above - never from
      // a literal comparison this suite would have to be told about again.
      const isDirect = (markLine ?? '').includes('isVerifiedAccount(');
      const isBound =
        (markLine ?? '').startsWith('{verified ?') &&
        source.includes('const verified = isVerifiedAccount(');
      expect(isDirect || isBound).toBe(true);
    }
  });

  it('rides the profile picture with the verdict the page is polling', () => {
    // The application page marks the student number; the profile page shows no number, so the picture
    // is the one thing there for the mark to sit on. It has to be the polled answer, not the session's
    // copy - the same reason the header is left unmarked above.
    expect(STUDENT_PROFILE_PAGE).toContain('const { data: account } = useAccountStatus(');
    expect(STUDENT_PROFILE_PAGE).toContain(
      'const accountStatus = account?.accountStatus ?? student?.accountStatus ?? null;',
    );
    expect(STUDENT_PROFILE_PAGE).toContain('accountStatus={accountStatus}');
  });
});

describe('where the word went', () => {
  it('takes the badge off a row the mark already answers', () => {
    // Account Management is the screen the request started on: `verified` used to be a badge there.
    expect(ACCOUNTS_PAGE).toContain('const verified = isVerifiedAccount(item.accountStatus);');
    expect(ACCOUNTS_PAGE).toContain(') : !verified ? (');
    // The other three statuses, and the row with no account at all, still need the word.
    expect(ACCOUNTS_PAGE).toContain('label="No account"');
    expect(ACCOUNTS_PAGE).toContain('label={formatStatusLabel(item.accountStatus)}');
  });

  it('says nothing in the account column of the desk for a verified student', () => {
    // The desk's column is the one place the word and the mark would have stood side by side.
    expect(PRINT_ID_PAGE).toContain('if (isVerifiedAccount(item.accountStatus)) return null;');
  });

  it('keeps the word on the student page only while it is not verified', () => {
    expect(STUDENT_APPLICATION_PAGE).toContain('{!isVerifiedAccount(accountStatus) ? (');
  });

  it('still lets an administrator ask for any one status', () => {
    // The dropdown is gone and the section bar took over its job. What must not leave with it is the
    // ability to see the pending rows alone, so the bar is drawn from the same five values the API
    // reads rather than from a shorter list of favourites.
    expect(ACCOUNTS_PAGE).toContain('ACCOUNT_SECTIONS.map');
    expect(ACCOUNTS_PAGE).toContain('aria-label="Account sections"');
    expect(ACCOUNTS_PAGE).not.toContain('ACCOUNT_STATUS_FILTERS');
  });
});

describe('what deliberately carries no mark', () => {
  it('prints no tick on the card', () => {
    // The card is the school's artwork, reproduced on plastic. A screen affordance that travelled with
    // it would put an internal status into a document the student carries.
    expect(CARD_FACE).not.toContain('VerifiedMark');
  });

  it('marks nobody in the header', () => {
    // The header says who signed in, and it knows it from the session - a snapshot taken at sign-in
    // that no later decision rewrites. A check that outlives the verdict it reports is worse than the
    // word it replaced.
    expect(SHELL).not.toContain('VerifiedMark');
  });
});
