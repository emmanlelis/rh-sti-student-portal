import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * That the two new student sections are actually reachable, and reach the right read.
 *
 * The rows themselves are proved beside `profile-view.ts` and `requests-view.ts`. What no unit test
 * of a pure function can see is the wiring: a page that exists but is not routed is a dead file, a
 * nav link that points somewhere else is a page the student never arrives at, and a section that
 * asks the API for somebody else's rows would be the worst kind of success - it looks right while it
 * shows the wrong student. All of that lives in JSX this suite has no DOM to render, so the sources
 * are read as text and the assertions are about which component sits behind which path.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const APP = sourceOf('../../App.tsx');
const SHELL = sourceOf('../../components/layout/AppShell.tsx');
const SESSION = sourceOf('../auth/session.tsx');
const ID_APPLICATION_PAGE = sourceOf('../../pages/StudentIdApplicationPage.tsx');
const REPLACEMENT_FORM = sourceOf('../../components/applications/ReplacementRequestForm.tsx');
const RELEASED_PANEL = sourceOf('../../components/applications/ReleasedIdCardPanel.tsx');
const PROFILE_PAGE = sourceOf('../../pages/StudentProfilePage.tsx');
const PROFILE_FORM = sourceOf('./profile-edit.ts');
const PROFILE_WRITES = sourceOf('./use-profile.ts');
const REQUESTS_PAGE = sourceOf('../../pages/StudentRequestsPage.tsx');
const REQUESTS_HOOK = sourceOf('./use-my-requests.ts');
const REPLACEMENT_HOOK = sourceOf('./use-replacement.ts');

/** The student's slice of the role table, and nothing that follows it. */
function studentNav(): string {
  const start = SHELL.indexOf('student: [');
  const end = SHELL.indexOf('],', start);
  return SHELL.slice(start, end);
}

describe('the student menu', () => {
  it('offers ID Application, Profile, My Requests and Campus log', () => {
    expect(studentNav()).toContain("{ to: '/id-application', label: 'ID Application'");
    expect(studentNav()).toContain("{ to: '/profile', label: 'Profile'");
    expect(studentNav()).toContain("{ to: '/requests', label: 'My Requests'");
    // A passage history is a document, not a profile field: it gets its own section for the same reason
    // the office has its own tab, and a student who is handed a sheet needs somewhere to stand to read it.
    expect(studentNav()).toContain("{ to: '/campus-log', label: 'Campus log'");
  });

  it('offers them to a student, not to an administrator or to nobody', () => {
    const adminStart = SHELL.indexOf('admin: [');
    const adminNav = SHELL.slice(adminStart, SHELL.indexOf('],', adminStart));
    const signedOut = SHELL.slice(
      SHELL.indexOf('SIGNED_OUT_NAV'),
      SHELL.indexOf('export function'),
    );

    for (const path of ["'/profile'", "'/requests'", "'/id-application'", "'/campus-log'"]) {
      expect(adminNav).not.toContain(path);
      expect(signedOut).not.toContain(path);
    }
  });
});

describe('the routes behind the menu', () => {
  it('sends /id-application to the form section behind the student guard', () => {
    expect(APP).toMatch(
      /path="\/id-application"[\s\S]{0,120}<ProtectedRoute role="student">\s*<StudentIdApplicationPage/,
    );
  });

  it('sends /profile to the profile page behind the student guard', () => {
    expect(APP).toMatch(
      /path="\/profile"[\s\S]{0,120}<ProtectedRoute role="student">\s*<StudentProfilePage/,
    );
  });

  it('sends /requests to the requests page behind the student guard', () => {
    expect(APP).toMatch(
      /path="\/requests"[\s\S]{0,120}<ProtectedRoute role="student">\s*<StudentRequestsPage/,
    );
  });

  it('sends /campus-log to the log page behind the student guard', () => {
    // The same guard the other sections carry, and the same reason: the read takes its subject from the
    // session, so an address any role could open is an address that would answer with the wrong person.
    expect(APP).toMatch(
      /path="\/campus-log"[\s\S]{0,120}<ProtectedRoute role="student">\s*<StudentCampusLogPage/,
    );
    expect(APP).not.toMatch(/path="\/campus-log"[\s\S]{0,120}<ProtectedRoute role="admin"/);
  });

  it('has one home for the application form, and signs a student in to it', () => {
    // The section replaced the page that used to own this path. The old address survives only as a
    // redirect, so a saved bookmark follows the form instead of meeting a 404 - and it cannot become
    // a second copy of the screen, which is what `not.toContain('<StudentApplicationPage')` protects.
    expect(APP).toMatch(
      /path="\/application" element=\{<Navigate to="\/id-application" replace \/>\}/,
    );
    expect(APP).not.toMatch(/path="\/application"[\s\S]{0,140}<StudentApplicationPage/);
    expect(SESSION).toContain("'/id-application'");
  });
});

describe('the ID Application section', () => {
  it('houses both forms behind one switcher', () => {
    expect(ID_APPLICATION_PAGE).toContain('StudentApplicationPage');
    expect(ID_APPLICATION_PAGE).toContain('ReplacementRequestForm');
    // The choice is in the address bar, so a reload or a link lands on the same form.
    expect(ID_APPLICATION_PAGE).toContain('parseFormKind');
    expect(ID_APPLICATION_PAGE).toContain('${FORM_QUERY_PARAM}=');
    // The application form stays mounted under the replacement request even though the card took its
    // place on the other half: the affidavit and the Submit step of the draft a request opens live in it.
    const replacementBranch = ID_APPLICATION_PAGE.slice(
      ID_APPLICATION_PAGE.indexOf("kind === 'replacement'"),
      ID_APPLICATION_PAGE.indexOf('<NewApplicationTab'),
    );
    expect(replacementBranch).toContain('<ReplacementRequestForm />');
    expect(replacementBranch).toContain('<StudentApplicationPage />');
  });

  it('files a replacement against the student’s own released card', () => {
    expect(REPLACEMENT_HOOK).toContain("apiGet<WireStudentMe>('/api/v1/me')");
    expect(REPLACEMENT_HOOK).toContain(
      "apiPost<WireOpenReplacementResult>('/api/v1/replacement-requests'",
    );
    // No card id is typed in: the form takes the one `GET /me` named.
    expect(REPLACEMENT_FORM).toContain('replacementTargetCard');
  });
});

describe('the released card on the ID Application tab', () => {
  it('puts the card in the form’s place, and only for a released one', () => {
    // The whole point of the swap is that a student holding plastic stops being shown paperwork that
    // looks like it is still waiting. `releasedCardOf` answers null for every other status, so the
    // form is what the branch that is not the card renders.
    expect(ID_APPLICATION_PAGE).toContain('releasedCardOf');
    expect(ID_APPLICATION_PAGE).toContain('<ReleasedIdCardPanel');
    expect(ID_APPLICATION_PAGE).toContain('return <StudentApplicationPage />');
    // The wait for the card read is shown rather than skipped: the form first and the card a moment
    // later is the flash this swap exists to end.
    expect(ID_APPLICATION_PAGE).toContain('<LoadingPanel');
  });

  it('draws both faces with the component the printer uses', () => {
    // A second drawing of the card is a second set of decisions about what is on it, and the two would
    // drift. This is the desk's own face, so the screen and the plastic cannot disagree.
    expect(RELEASED_PANEL).toContain('<IdCardFace face={side} card={cardFace} />');
    expect(RELEASED_PANEL).toContain("(['front', 'back'] as const)");
    expect(RELEASED_PANEL).toContain('releasedCardFace');
    expect(RELEASED_PANEL).toContain('CARD_WIDTH_MM');
  });

  it('paints the card from the application that produced it, not the newest one', () => {
    // A student who has since filed a replacement must not watch an old card repaint itself from a
    // draft the office has not judged. The id comes off the card's own row.
    expect(RELEASED_PANEL).toContain('useApplicationDetail(card.applicationId)');
    // And the pictures come through the bearer fetch, because a stored path is never an `src`.
    expect(RELEASED_PANEL).toContain('useDocumentObjectUrl');
    expect(RELEASED_PANEL).toContain('documents.photo?.contentPath');
  });
});

describe('the profile writes', () => {
  it('sends the whole profile to one route, in one request', () => {
    // One body and one write, because the name, the login and the details are one statement about who
    // the student is; two requests would be two chances for the save to half-happen.
    expect(PROFILE_WRITES).toContain('apiPatch<WireStudentRecord>');
    expect(PROFILE_WRITES).toContain('/profile`');
    expect(PROFILE_FORM).toContain('buildProfilePayload');
  });

  it('puts the avatar on its own route, and never on the card’s', () => {
    expect(PROFILE_WRITES).toContain('/profile-photo`');
    expect(PROFILE_WRITES).toContain('DOCUMENT_UPLOAD_FIELD');
    // The card photograph is an application document a reviewer judges; the avatar is the account's. If
    // the two ever shared a route, correcting a profile picture would rewrite approved paperwork.
    expect(PROFILE_WRITES).not.toContain('/documents');
  });

  it('evicts the cached bytes and the session, because both still hold the old answer', () => {
    // The address of the picture does not change when the picture does, so a page that only re-read the
    // record would keep drawing the face the student replaced for as long as those bytes stay fresh.
    expect(PROFILE_WRITES).toContain("['document-bytes', profilePhotoContentPath(");
    // The header shows `user.fullName` and the form seeds from `user.email`, both of which a save moves.
    expect(PROFILE_WRITES).toContain('await refresh()');
  });

  it('keeps the student number out of the form entirely', () => {
    // Not merely disabled: the field never appears in the model, so there is no value for a request to
    // carry and nothing for a later edit of this file to accidentally re-enable.
    expect(PROFILE_FORM).not.toContain('studentNumber');
    expect(PROFILE_FORM).toContain("field: 'firstName'");
  });

  it('opens the boxes only behind a pen', () => {
    // Every one of these fields is a fact the office holds and the card desk prints, so a page that
    // opens as a wall of inputs lets one stray keystroke become a correction the student never meant
    // to make. The state starts shut, the control that opens it is drawn with a pen, and the inputs
    // live inside the open branch while the closed branch is the same text the office panel uses.
    expect(PROFILE_PAGE).toContain('const [editing, setEditing] = useState(false);');
    expect(PROFILE_PAGE).toContain('<PenIcon />');
    expect(PROFILE_PAGE).toContain('setEditing(true)');

    const conditional = PROFILE_PAGE.slice(
      PROFILE_PAGE.indexOf('{editing ? ('),
      PROFILE_PAGE.indexOf('{save.error'),
    );
    const inputs = conditional.indexOf('<input');
    const readOnlyList = conditional.indexOf('<dl');
    expect(inputs).toBeGreaterThan(-1);
    expect(readOnlyList).toBeGreaterThan(inputs);
  });

  it('freezes the verified three inside the open branch', () => {
    // The pen opens the form, but three of the boxes it opens are not the student's to fill: the name
    // and the birthday are the evidence the account was verified against. The branch that draws them
    // holds no input at all, so there is nothing to type, and it draws from `values` rather than a
    // placeholder - a blank box reads as a missing fact, which invites exactly the edit it refuses.
    const frozen = PROFILE_PAGE.slice(
      PROFILE_PAGE.indexOf('if (isVerifiedField(spec.field))'),
      PROFILE_PAGE.indexOf('const error = attempted'),
    );

    expect(frozen).toContain('values[spec.field]');
    expect(frozen).toContain('<span');
    for (const markup of ['<input', 'onChange', 'autoComplete']) {
      expect(frozen, markup).not.toContain(markup);
    }
    // The name of the rule, not three hand-written conditions: a fourth verified field is added to the
    // list in the model, and a page that special-cased names here would silently keep one editable.
    expect(PROFILE_PAGE).toContain('if (isVerifiedField(spec.field))');
    expect(PROFILE_PAGE).toContain('{VERIFIED_FIELD_NOTE}');
    expect(PROFILE_FORM).toContain(
      "VERIFIED_PROFILE_FIELDS = ['firstName', 'lastName', 'dateOfBirth']",
    );
  });
});

describe('what each section reads', () => {
  it('shows the profile from the student record, not from an application snapshot', () => {
    // The distinction is the point of the page: `students` is what the office holds and edits, while
    // `id_applications` freezes what the student typed. A profile built from the second would drift
    // behind the first and disagree with the card desk - and an edit written to it would be a
    // correction that never reaches the record the office reads back.
    expect(PROFILE_PAGE).toContain('useStudentRecord(student?.id)');
    expect(PROFILE_PAGE).toContain('officeRows(record)');
    expect(PROFILE_PAGE).toContain('profileFromRecord(record, email)');
    expect(PROFILE_PAGE).toContain('useUploadProfilePhoto(studentId)');
    expect(PROFILE_PAGE).not.toContain('useMyApplication');
  });

  it('lists every request the student owns, in one read', () => {
    expect(REQUESTS_HOOK).toContain(
      "apiGet<WireApplicationList>('/api/v1/applications?perPage=100')",
    );
    expect(REQUESTS_PAGE).toContain('useMyRequests');
    expect(REQUESTS_PAGE).toContain('partitionRequests');
  });

  it('shows each request judged and its history, as the application page does', () => {
    // Two different reads on purpose. The three verdicts ride on every list row, so the card has them
    // without asking again; the transitions do not, so the timeline is the one part that names its
    // application to `/applications/:id`. Rendering the timeline off the list would show an empty
    // trail for a request the office has already decided.
    expect(REQUESTS_PAGE).toContain('ReviewVerdicts');
    expect(REQUESTS_PAGE).toContain('How each part was judged');
    expect(REQUESTS_PAGE).toContain('StatusTimeline');
    expect(REQUESTS_PAGE).toContain('Status history');
    expect(REQUESTS_PAGE).toContain('useApplicationDetail');
  });
});
