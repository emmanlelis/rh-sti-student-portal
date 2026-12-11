// These files are read as text, which the browser build never does. The reference is scoped to this
// test file rather than added to the app's `tsconfig` types, so Node's globals stay out of the
// application's reach.
/// <reference types="node" />
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CARD_FRAMING,
  STUDENT_ACCOUNT_STATUSES,
  STUDENT_NUMBER_MESSAGE,
  type ApplicationStatus,
  type ApplicationType,
  type StudentAccountStatus,
} from '@rh-sti/shared';

import type { WireAccountItem } from '../accounts/types';
import type { WireApplication } from '../applications/types';
import type { WireIdRecordQueueItem } from '../id-records/types';
import type { DeskTypedFields } from './print-layout';
import { CARD_BACK, DEFAULT_STAMP_ROWS } from './print-layout';
import {
  blankCardFace,
  checkStudentNumberSearch,
  decidePreparation,
  deletableRequests,
  exactStudentNumberMatches,
  missingRosterFields,
  previewFaceData,
  rosterFullName,
  UNISSUED_ID_NUMBER,
  unissuedPreviewNotice,
} from './direct-preparation';

/**
 * What the print desk may do for a student it found by number rather than by a request that came
 * through the portal.
 *
 * Nothing here is a rule the backend has not already written: `POST /id-records` requires an approved
 * first-issue application, a verified account and no live card, under locks. What this file proves is
 * that the desk states the *same* precondition, in the same order, and - the part a printed card can
 * get wrong - that a preview of a card which does not exist is drawn from what is on file rather than
 * from what issuance would eventually write.
 */

function student(overrides: Partial<WireAccountItem> = {}): WireAccountItem {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    studentNumber: '2022-00451',
    firstName: 'Ana',
    middleName: 'Rosario',
    lastName: 'Dela Cruz',
    course: 'BS Information Technology',
    yearLevel: '3',
    email: 'a.dela.cruz@rh-sti.example',
    isActive: true,
    accountStatus: 'verified',
    profilePhoto: null,
    createdAt: '2026-06-01T09:00:00',
    ...overrides,
  };
}

function application(overrides: Partial<WireApplication> = {}): WireApplication {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationNumber: 'APP-2026-0041',
    status: 'approved',
    type: 'new',
    // The portal is the door every request came through until a test says otherwise - which is also
    // the column's database default, and the state that keeps the verified-account rule in force.
    source: 'student',
    submittedAt: '2026-06-10T09:00:00',
    createdAt: '2026-06-01T09:00:00',
    isEditable: false,
    information: {
      fullName: 'Ana Rosario Dela Cruz',
      studentNumber: '2022-00451',
      grade: '12',
      section: 'Sto. Domingo',
      track: 'Academic Track',
      cluster: 'Business and Entrepreneurship',
      address: '12 Sampaguita Street',
      contactNumber: '0917-000-1234',
    },
    emergencyContact: { name: 'Rosa Dela Cruz', relation: 'Mother', number: '0917-000-5678' },
    documents: { photo: null, signature: null, affidavit: null },
    readiness: { canSubmit: true, missing: [] },
    review: { photo: 'approved', signature: 'approved', info: 'approved', reason: null },
    ...overrides,
  };
}

function card(overrides: Partial<WireIdRecordQueueItem> = {}): WireIdRecordQueueItem {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    idNumber: 'ID-2026-0007',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationId: '33333333-3333-4333-8333-333333333333',
    issueType: 'new',
    replacedFromRecordId: null,
    status: 'pending_print',
    framing: { photo: null, signature: null },
    cardBack: { principalName: null, principalSignature: null, stampRows: null },
    lrn: null,
    createdAt: '2026-06-15T12:00:00',
    updatedAt: '2026-06-15T12:00:00',
    studentNumber: '2022-00451',
    fullName: 'Ana R. Dela Cruz',
    applicationNumber: 'APP-2026-0041',
    applicationStatus: 'approved',
    accountStatus: 'verified',
    rfidAssignmentId: null,
    ...overrides,
  };
}

const ISSUABLE = [application()];
const COMPLETE_PICTURES = { photo: 'blob:photo', signature: 'blob:signature' };

/** The number the desk is assumed to have typed for the student whose preview is being drawn. */
const DESK: DeskTypedFields = { lrn: '107949150106' };

function blockersFor(
  studentRow: WireAccountItem,
  applications: readonly WireApplication[] = [],
  cards: readonly WireIdRecordQueueItem[] = [],
): readonly string[] {
  const preparation = decidePreparation({ student: studentRow, applications, cards });
  if (preparation.kind !== 'blocked') {
    throw new Error(`Expected a blocked preparation, got ${preparation.kind}.`);
  }
  return preparation.blockers;
}

describe('the Student Number the desk may search for', () => {
  it('refuses an empty box and one filled with spaces', () => {
    expect(checkStudentNumberSearch('')).toEqual({
      ok: false,
      message: 'Type a Student Number to search for.',
    });
    expect(checkStudentNumberSearch('   ').ok).toBe(false);
  });

  it('says the API sentence for a malformed number, not a paraphrase', () => {
    // "nobody matches that" and "that is not a number" send the operator to different places, so
    // the shape check happens before the request and borrows the shared wording verbatim. The
    // four-digit case is the one typed from memory: the roster column allows five.
    for (const raw of [
      '22-0451',
      '2022-451',
      '2022-0451',
      '2022-004511',
      '202200451',
      '2022/0451',
      'abc',
    ]) {
      expect(checkStudentNumberSearch(raw)).toEqual({ ok: false, message: STUDENT_NUMBER_MESSAGE });
    }
  });

  it('accepts the one shape the roster column allows, trimmed', () => {
    expect(checkStudentNumberSearch(' 2026-00001 ')).toEqual({
      ok: true,
      studentNumber: '2026-00001',
    });
    expect(checkStudentNumberSearch('2022-00451')).toEqual({
      ok: true,
      studentNumber: '2022-00451',
    });
  });

  it('asks for the shape the registration form asks for', () => {
    // Two screens, one number format: a number accepted at sign-up is searchable at the desk.
    expect(checkStudentNumberSearch('2026-00001').ok).toBe(true);
    expect(STUDENT_NUMBER_MESSAGE).toContain('YYYY-NNNNN');
  });
});

describe('the match the desk offers from a fuzzy page', () => {
  // The roster search is one ILIKE over the number, the concatenated name and both emails, so a page
  // of its results is not restricted to the number that was typed.
  const near = [
    student({ studentNumber: '2022-00451' }),
    student({ id: 'bbbbbbbb-0000-4000-8000-000000000000', studentNumber: '2023-00451' }),
    student({ id: 'cccccccc-0000-4000-8000-000000000000', studentNumber: '2022-00452' }),
  ];

  it('keeps the exact rows out of a page of substring hits', () => {
    expect(exactStudentNumberMatches(near, '2022-00451')).toEqual([near[0]]);
  });

  it('says so when a well-formed number belongs to nobody', () => {
    // The pair of states the operator has to tell apart: an empty list here is a student the school
    // does not hold, not a search that has not finished.
    expect(exactStudentNumberMatches(near, '2099-00001')).toEqual([]);
    expect(exactStudentNumberMatches([], '2022-00451')).toEqual([]);
  });

  it('keeps every row when the same number appears twice', () => {
    const twins = [student(), student({ id: 'dddddddd-0000-4000-8000-000000000000' })];
    expect(exactStudentNumberMatches(twins, '2022-00451')).toHaveLength(2);
  });

  it('does not match on case or on surrounding spaces', () => {
    expect(exactStudentNumberMatches(near, '2022-451 ')).toEqual([]);
  });
});

describe('the name the roster holds', () => {
  it('joins the three parts the school recorded', () => {
    expect(rosterFullName(student())).toBe('Ana Rosario Dela Cruz');
  });

  it('skips a middle name the school never got', () => {
    expect(rosterFullName(student({ middleName: null }))).toBe('Ana Dela Cruz');
  });

  it('leaves nothing behind when no part was filled in', () => {
    // An empty name is what `missingRosterFields` reports; a name of one space is not a name.
    expect(rosterFullName(student({ firstName: ' ', middleName: '  ', lastName: '' }))).toBe('');
  });
});

describe('the preview of a card that does not exist', () => {
  it('promises a number instead of showing a gap where one will be', () => {
    const preview = previewFaceData(student(), null, COMPLETE_PICTURES, DESK);

    expect(preview.idNumber).toBe(UNISSUED_ID_NUMBER);
    expect(preview.issuedAt).toBe('');
    // Nothing in the placeholder could be read as an id number the office had and lost.
    expect(/\d/.test(UNISSUED_ID_NUMBER)).toBe(false);
  });

  it('takes what the judged application says, and the roster for the rest', () => {
    const preview = previewFaceData(
      student({ course: 'BS Computer Engineering' }),
      application({
        information: { ...application().information, track: 'TechPro Track' },
      }),
      COMPLETE_PICTURES,
      DESK,
    );

    expect(preview.track).toBe('TechPro Track');
  });

  it('falls back to the roster when no application has been read', () => {
    const preview = previewFaceData(
      student({ yearLevel: '2', course: 'BS Computer Engineering' }),
      undefined,
      {
        photo: null,
        signature: null,
      },
      DESK,
    );

    expect(preview.fullName).toBe('Ana Rosario Dela Cruz');
    expect(preview.studentNumber).toBe('2022-00451');
    expect(preview.track).toBe('BS Computer Engineering');
    expect(preview.grade).toBe('2');
    // The roster has never held a cluster, so a preview with no application behind it prints that
    // line empty rather than inventing one from the course.
    expect(preview.cluster).toBeNull();
    // The address is the application's answer and the roster row carries no column for it, so the
    // line the front prints goes blank rather than being guessed from anything else on the row.
    expect(preview.address).toBeNull();
    expect(preview.photoUrl).toBeNull();
    expect(preview.signatureUrl).toBeNull();
  });

  it('carries the pictures through unchanged', () => {
    expect(previewFaceData(student(), null, COMPLETE_PICTURES, DESK)).toMatchObject({
      photoUrl: 'blob:photo',
      signatureUrl: 'blob:signature',
    });
  });

  it('draws the same card with nobody on it, for the desk to open on', () => {
    // The two faces sit on the left column before a request is chosen, so this is the template: every
    // student line empty, and the school half - the Principal's printed name and the stamp grid -
    // already there, because those belong to the card and not to the row.
    const blank = blankCardFace();

    expect(blank.fullName).toBe('');
    expect(blank.studentNumber).toBe('');
    expect(blank.grade).toBeNull();
    expect(blank.track).toBeNull();
    expect(blank.lrn).toBe('');
    expect(blank.photoUrl).toBeNull();
    expect(blank.signatureUrl).toBeNull();
    expect(blank.idNumber).toBe(UNISSUED_ID_NUMBER);
    expect(blank.principalName).toBe(CARD_BACK.signatory);
    expect(blank.stampRows).toEqual(DEFAULT_STAMP_ROWS);
  });

  it('frames neither picture, because there is no card to hold a framing', () => {
    // The desk's adjustment lives on the card row, and this preview has no row. A framing here would
    // be one nobody asked for - and the card cut from this application starts unframed too.
    const preview = previewFaceData(student(), null, COMPLETE_PICTURES, DESK);

    expect(preview.photoFraming).toEqual(DEFAULT_CARD_FRAMING);
    expect(preview.signatureFraming).toEqual(DEFAULT_CARD_FRAMING);
  });

  it('draws the number the desk is typing into the preview as it is typed', () => {
    // The box and the card read one value, so what the operator sees in the LRN frame is what the
    // sheet would print - which is the whole point of asking here rather than on paper.
    expect(previewFaceData(student(), null, COMPLETE_PICTURES, { lrn: '107949150106' }).lrn).toBe(
      '107949150106',
    );
    expect(previewFaceData(student(), null, COMPLETE_PICTURES, { lrn: '' }).lrn).toBe('');
  });

  it('prints the blank the application left, rather than the roster value behind it', () => {
    // Same precedence `cardFaceData` uses, for the same reason: the card is cut from the application.
    expect(
      previewFaceData(
        student(),
        application({ information: { ...application().information, grade: '' } }),
        COMPLETE_PICTURES,
        DESK,
      ).grade,
    ).toBe('');
  });
});

describe('what the roster is short of', () => {
  it('accepts a record with everything the card prints', () => {
    expect(missingRosterFields(student())).toEqual([]);
  });

  it('names the three things in the order the card asks for them', () => {
    expect(
      missingRosterFields(
        student({ firstName: '', middleName: null, lastName: ' ', course: null, yearLevel: null }),
      ),
    ).toEqual(['the student name', 'the grade', 'the tracks']);
  });

  it('does not ask for what the roster row has no column for', () => {
    // The address the front prints comes from the application, not this row, and a contact number
    // never reaches the card at all - so neither is a thing this list can report short of.
    expect(missingRosterFields(student({ email: null, isActive: null }))).toEqual([]);
  });

  it('agrees with the preview it describes', () => {
    const short = student({ course: null });
    expect(missingRosterFields(short)).toContain('the tracks');
    expect(previewFaceData(short, null, COMPLETE_PICTURES, DESK).track).toBeNull();
  });
});

describe('the notice under a preview with no card behind it', () => {
  it('says the card was never cut, and for which student', () => {
    const notice = unissuedPreviewNotice({
      studentNumber: '2022-00451',
      missingRoster: [],
      missingPictures: [],
    });

    expect(notice).toContain('No card has been cut for 2022-00451');
    expect(notice).toContain('the record itself is complete');
  });

  it('lists the shortfalls of the record and of the two picture boxes together', () => {
    const notice = unissuedPreviewNotice({
      studentNumber: '2022-00451',
      missingRoster: ['the grade', 'the tracks'],
      missingPictures: ['a photograph'],
    });

    expect(notice).toContain('the grade, the tracks');
    expect(notice).toContain('a photograph');
  });

  it('does not claim a preview is a printed card', () => {
    expect(
      unissuedPreviewNotice({
        studentNumber: '2022-00451',
        missingRoster: [],
        missingPictures: [],
      }),
    ).toContain('design drawn from what is on file');
  });
});

describe('which preparation a selected student is in', () => {
  it('prints the card that exists instead of offering to cut another', () => {
    // Even with nothing else in place: a card row means the desk is printing, and which of several
    // rows is the operator's choice, already made on the screen.
    expect(
      decidePreparation({
        student: student({ accountStatus: null }),
        applications: [],
        cards: [card()],
      }),
    ).toEqual({
      kind: 'card',
    });
  });

  it('leaves a closed card to its own refusal', () => {
    for (const status of ['released', 'replaced', 'deactivated'] as const) {
      expect(
        decidePreparation({ student: student(), applications: ISSUABLE, cards: [card({ status })] })
          .kind,
      ).toBe('card');
    }
  });

  it('offers the existing issuance for an approved application and a verified account', () => {
    const preparation = decidePreparation({
      student: student(),
      applications: ISSUABLE,
      cards: [],
    });

    expect(preparation).toEqual({ kind: 'issue', application: ISSUABLE[0] });
  });

  it('offers nothing for a student with no application at all', () => {
    const blockers = blockersFor(student(), []);

    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain('No ID application is on file');
    expect(blockers[0]).toContain('does not create one');
  });

  it('names what it found when the application is not the one issuance cuts from', () => {
    const blockers = blockersFor(
      student(),
      [
        application({ id: 'a1', applicationNumber: 'APP-2026-0100', status: 'submitted' }),
        application({
          id: 'a2',
          applicationNumber: 'APP-2026-0101',
          type: 'replacement',
          status: 'approved',
        }),
      ],
      [],
    );

    expect(blockers[0]).toContain('No approved first-issue application');
    expect(blockers[0]).toContain('APP-2026-0100 (submitted)');
    expect(blockers[0]).toContain('APP-2026-0101 (approved)');
  });

  it('refuses every status of application but an approved first issue', () => {
    const statuses: ApplicationStatus[] = [
      'draft',
      'submitted',
      'under_review',
      'needs_correction',
      'rejected',
      'for_printing',
      'rfid_assigned',
      'ready_for_release',
      'released',
      'replacement_requested',
      'replaced',
      'cancelled',
    ];

    for (const status of statuses) {
      const preparation = decidePreparation({
        student: student(),
        applications: [application({ status })],
        cards: [],
      });
      expect(preparation.kind).toBe('blocked');
    }

    const types: ApplicationType[] = ['new', 'replacement'];
    for (const type of types) {
      expect(
        decidePreparation({
          student: student(),
          applications: [application({ type, status: 'approved' })],
          cards: [],
        }).kind,
      ).toBe(type === 'new' ? 'issue' : 'blocked');
    }
  });

  it('finds the issuable application among several', () => {
    const issuable = application({ id: 'a2' });
    const preparation = decidePreparation({
      student: student(),
      applications: [application({ id: 'a1', status: 'rejected' }), issuable],
      cards: [],
    });

    expect(preparation).toEqual({ kind: 'issue', application: issuable });
  });

  it('never treats a roster row with no login as a verified account', () => {
    const blockers = blockersFor(
      student({ accountStatus: null, email: null, isActive: null }),
      ISSUABLE,
    );

    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain('no Student Account');
    expect(blockers[0]).toContain('this screen does neither');
    // The two things the desk must not do on the way to a card.
    expect(blockers.join(' ')).not.toMatch(/auto[- ]?verif/i);
  });

  it('names the account status it needs decided', () => {
    const undecided: StudentAccountStatus[] = STUDENT_ACCOUNT_STATUSES.filter(
      (status) => status !== 'verified',
    );

    for (const accountStatus of undecided) {
      const blockers = blockersFor(student({ accountStatus }), ISSUABLE);
      expect(blockers).toHaveLength(1);
      expect(blockers[0]).toContain(`The student account is ${accountStatus}`);
      expect(blockers[0]).toContain('Account Management');
    }

    expect(STUDENT_ACCOUNT_STATUSES).toContain('verified');
  });

  it('reports every shortfall at once, in the order the server checks them', () => {
    const blockers = blockersFor(student({ accountStatus: 'pending' }), []);

    expect(blockers).toHaveLength(2);
    expect(blockers[0]).toContain('No ID application');
    expect(blockers[1]).toContain('verified account');
  });

  it('offers issuance for nothing it would have to invent', () => {
    // Any combination that lacks the two preconditions must not reach the `issue` branch, which is
    // the branch the Prepare button acts on.
    for (const accountStatus of [
      ...STUDENT_ACCOUNT_STATUSES,
      null,
    ] as (StudentAccountStatus | null)[]) {
      for (const applications of [[], ISSUABLE] as readonly (readonly WireApplication[])[]) {
        const preparation = decidePreparation({
          student: student({ accountStatus }),
          applications,
          cards: [],
        });
        const mayIssue = accountStatus === 'verified' && applications.length > 0;
        expect(preparation.kind === 'issue').toBe(mayIssue);
      }
    }
  });

  it('is decided by the card row, so a second preparation cannot cut a second card', () => {
    // Re-running the desk's question on the same student after issuance returns `card`, not `issue`:
    // the button disappears with the row it would have created, which is the front-end half of the
    // `id_records_one_live_per_student` index.
    const before = decidePreparation({ student: student(), applications: ISSUABLE, cards: [] });
    const after = decidePreparation({
      student: student(),
      applications: ISSUABLE,
      cards: [card()],
    });

    expect(before.kind).toBe('issue');
    expect(after.kind).toBe('card');
  });

  it('asks no account question about a request the office filed', () => {
    // The walk-in: an administrator typed the form with the student at the counter, so there is no
    // login for a verdict to sit on. `POST /id-records` honours the stamp, and this is the same preview.
    const walkIn = application({ source: 'office' });
    const noLogin = student({ accountStatus: null, email: null, isActive: null });

    expect(decidePreparation({ student: noLogin, applications: [walkIn], cards: [] })).toEqual({
      kind: 'issue',
      application: walkIn,
    });

    // And not only for the absence: a pending account is the same non-verdict behind a stamped request.
    expect(
      decidePreparation({
        student: student({ accountStatus: 'pending' }),
        applications: [walkIn],
        cards: [],
      }).kind,
    ).toBe('issue');
  });

  it('takes the exemption from the row that grants it, not from the student', () => {
    // Three different reasons the same unverified student stays blocked, each named by the sentence
    // the desk shows: the stamped request is not issuable, the issuable request is not stamped, and
    // the student's account is undecided either way.
    const noLogin = student({ accountStatus: null, email: null, isActive: null });

    const notIssuable = blockersFor(noLogin, [
      application({ source: 'office', status: 'submitted' }),
    ]);
    expect(notIssuable).toHaveLength(2);
    expect(notIssuable[0]).toContain('No approved first-issue application');
    expect(notIssuable[1]).toContain('no Student Account');

    const portalFirst = blockersFor(noLogin, [
      application({ id: 'a-portal' }),
      application({ id: 'a-office', source: 'office' }),
    ]);
    expect(portalFirst).toHaveLength(1);
    expect(portalFirst[0]).toContain('no Student Account');
  });
});

describe('the requests the desk may put in Recently Deleted', () => {
  const STUMBLE = application({
    id: 'a-elsewhere',
    applicationNumber: 'APP-2026-0102',
    status: 'needs_correction',
  });

  function prepare(input: {
    readonly student?: WireAccountItem;
    readonly applications?: readonly WireApplication[];
    readonly cards?: readonly WireIdRecordQueueItem[];
  }) {
    return decidePreparation({
      student: input.student ?? student(),
      applications: input.applications ?? [],
      cards: input.cards ?? [],
    });
  }

  it('names the request a card was cut from on the card branch', () => {
    const preparation = prepare({ applications: ISSUABLE, cards: [card()] });
    expect(preparation.kind).toBe('card');

    expect(deletableRequests({ preparation, card: card(), applications: ISSUABLE })).toEqual([
      {
        applicationId: card().applicationId,
        applicationNumber: 'APP-2026-0041',
        // The card row's own label, because that is the name the office is looking at on screen.
        fullName: 'Ana R. Dela Cruz',
        status: 'approved',
      },
    ]);
  });

  it('leads with the request on screen and keeps the rest behind it, once each', () => {
    const preparation = prepare({ applications: [STUMBLE, ...ISSUABLE], cards: [card()] });

    expect(
      deletableRequests({
        preparation,
        card: card(),
        applications: [STUMBLE, application()],
      }).map((row) => row.applicationNumber),
    ).toEqual(['APP-2026-0041', 'APP-2026-0102']);
  });

  it('still offers the card’s request while the applications read is in flight', () => {
    // The desk shows the card panel as soon as the card list answers; the request it was cut from is
    // deletable from that moment, and does not wait for a second query.
    const preparation = prepare({ applications: [], cards: [card()] });

    expect(deletableRequests({ preparation, card: card(), applications: [] })).toHaveLength(1);
  });

  it('leads with what the Prepare button would cut from, on the issue branch', () => {
    const preparation = prepare({ applications: [STUMBLE, ...ISSUABLE] });
    expect(preparation.kind).toBe('issue');

    const list = deletableRequests({
      preparation,
      card: null,
      applications: [STUMBLE, application()],
    });

    expect(list.map((row) => row.applicationNumber)).toEqual(['APP-2026-0041', 'APP-2026-0102']);
    // The application's own spelled-out name, which is what the confirmation question asks about.
    expect(list[0]?.fullName).toBe('Ana Rosario Dela Cruz');
  });

  it('offers every request of a student parked in blocked', () => {
    const preparation = prepare({
      student: student({ accountStatus: 'pending' }),
      applications: [STUMBLE, application({ status: 'rejected' })],
    });
    expect(preparation.kind).toBe('blocked');

    expect(
      deletableRequests({
        preparation,
        card: null,
        applications: [STUMBLE, application({ status: 'rejected' })],
      }).map((row) => row.status),
    ).toEqual(['needs_correction', 'rejected']);
  });

  it('offers the same request in all three branches of one student', () => {
    // What changes between the branches is which row leads, never whether the paperwork may be set
    // aside: a soft delete writes one column on the application and no card row at all.
    const branches = [
      prepare({ applications: ISSUABLE, cards: [card()] }),
      prepare({ applications: ISSUABLE }),
      prepare({ student: student({ accountStatus: null }), applications: ISSUABLE }),
    ];

    for (const preparation of branches) {
      const list = deletableRequests({ preparation, card: card(), applications: ISSUABLE });
      // Non-empty and addressed by id in every branch, which is all the render site asks before it
      // puts a Delete button on the screen.
      expect(list.map((row) => row.applicationId)).toEqual([application().id]);
    }

    expect(branches.map((preparation) => preparation.kind)).toEqual(['card', 'issue', 'blocked']);
  });

  it('offers nothing for a student whose desk holds no paperwork', () => {
    const preparation = prepare({ applications: [] });

    expect(deletableRequests({ preparation, card: null, applications: [] })).toEqual([]);
  });

  it('carries the status the desk prints beside the button', () => {
    // The row is labelled with the status the server answered with, not with the one that would make
    // the button look safe - the deletion route asks no status question, and the purge does later.
    const preparation = prepare({ student: student({ accountStatus: null }) });

    expect(
      deletableRequests({ preparation, card: null, applications: [STUMBLE] }).map((row) => ({
        status: row.status,
        number: row.applicationNumber,
      })),
    ).toEqual([{ status: 'needs_correction', number: 'APP-2026-0102' }]);
  });
});

describe('the page keeps the preview and the paper apart', () => {
  const page = readFileSync(new URL('../../pages/admin/PrintIdPage.tsx', import.meta.url), 'utf8');

  it('prints only a card that exists', () => {
    // `preview` may be drawn from a roster row alone; a sheet built from it would put a card number
    // nobody was issued onto plastic.
    expect(page).toContain('{card ? <PrintSheet card={card}');
    expect(page).not.toContain('<PrintSheet card={preview}');
  });

  it('shows both faces from the preview, in the page, without a button', () => {
    expect(page).toContain('<IdCardFace face={face} card={preview}');
    // Both sides, one loop, in a panel of its own - not behind a toggle, an accordion or a dialog,
    // and not behind a preview button the operator has to remember to press.
    expect(page).toMatch(/\[\s*'front',\s*'back'\s*\]\s*as\s*const\s*\)\.map/);
    expect(page).toContain('<Section title="The card, as it will print"');
    expect(page).not.toContain('<details');
    expect(page).not.toContain('<dialog');
    expect(page).not.toMatch(/setShowPreview|previewIsOpen/);
  });

  it('asks the desk for the number the card is printed with', () => {
    // The LRN prints on the front, and since 2026-11-24 it lives on the card row beside the framing:
    // the screen asks for it where the operator will see the answer they typed a moment later.
    // `step={3}` until 2026-11-23: the section that used to open the desk - the student's name and
    // official record - went away on the owner's ruling, and the numbering moved up with it.
    expect(page).toContain('<Section step={2} title="Typed at the desk"');
    expect(page).toContain('htmlFor="desk-lrn"');
    expect(page).toContain('value={desk.lrn}');
    expect(page).toContain('onChange={(event) => setDesk({ lrn: event.target.value })}');
    expect(page).toContain('inputMode="numeric"');
  });

  it('gives the typed value to the preview and to the printed card as one answer', () => {
    // Two builders handed the same object is the only reason the number in the frame on screen can be
    // trusted to be the number on paper. The school's standing back travels with it, so neither face
    // can be drawn over an ink the other one does not have.
    expect(page).toContain(
      'cardFaceData(record, application, imageUrls, desk, framingDraft, backDraft, standing)',
    );
    expect(page).toContain('previewFaceData(student, application, imageUrls, desk, standing)');
  });

  it('says so while the typed number cannot be an LRN', () => {
    // Refused at the box, not only at the button: the operator is the only authority on this value,
    // and a twelve-digit number with a space in it prints as a wrong number that looks right.
    expect(page).toContain('const lrnLooksWrong = desk.lrn.trim().length > 0 && !isLrn(desk.lrn)');
    expect(page).toContain('aria-invalid={lrnLooksWrong}');
    expect(page).toContain('LRN_MESSAGE');
  });

  it('forgets the typed number when the desk moves to another student', () => {
    // An LRN belongs to one learner. A box that carried its last answer to the next card would print
    // somebody else's number, and nothing on the face would look wrong.
    expect(page).toMatch(/setStudent\(item\);[\s\S]{0,240}setDesk\(EMPTY_DESK_FIELDS\);/);
    expect(page).toMatch(/saveCardBack\.reset\(\);\s*saveLrn\.reset\(\);/);
  });

  it('hands the box the number the selected card already stores', () => {
    // Since 2026-11-24 the number lives on the card row, and the student's virtual ID reads it. A desk
    // that picked up a keyed card and saw an empty box would print the next card without it - and then
    // save an absence over the number that exists.
    expect(page).toContain("const stored = record?.lrn ?? '';");
    expect(page).toMatch(/\[record\?\.id\]\);/);
  });

  it('keeps a number the desk typed from being overwritten by the row', () => {
    // The row appears only when the card is cut, which is a moment after the typing. Taking the row's
    // answer whenever it changes would wipe a correct number the office has not saved yet; the box is
    // rewritten only when it is empty or holds exactly what the desk was handed.
    expect(page).toContain('const handedOver = lrnSeedRef.current;');
    expect(page).toContain(
      "return current.lrn === '' || current.lrn === handedOver ? { lrn: stored } : current;",
    );
  });

  it('saves the number onto the card, and offers it at any status', () => {
    // Not gated on `frameable`, and the pin is for that absence: a card that has been handed over is
    // closed to a drag and to a signature, but the number learned the day the student came back still
    // has to reach it - which is the card whose virtual ID was printing an empty LRN line.
    expect(page).toContain('const saveLrn = useSaveCardLrn();');
    expect(page).toContain(
      'const lrnDirty = record !== undefined && lrnIsDirty(record.lrn, desk.lrn);',
    );
    expect(page).toContain('onClick={pressSaveLrn}');
    expect(page).toContain('disabled={!lrnDirty || saveLrn.isPending}');
    expect(page).toMatch(/\{ recordId: record\.id, lrn: lrnToStore\(desk\.lrn\) \}/);
    expect(page).not.toMatch(/lrnDirty = frameable/);
  });

  it('keys the printed number onto the card in the same breath the run is recorded', () => {
    // The print route carries only what came out of the machine, so the desk's LRN travels as its own
    // write. A run whose number nobody saved is the bug this card row exists to end.
    expect(page).toMatch(
      /if \(lrnDirty && isLrn\(desk\.lrn\)\) \{\s*saveLrn\.mutate\(\{ recordId: record\.id,/,
    );
  });

  it('labels each face the side of the card it is', () => {
    // The caption is the lowercase value shown uppercase by the stylesheet, so the operator reads
    // FRONT and BACK over the two designs.
    expect(page).toMatch(
      /className="text-xs font-semibold tracking-wide text-ink-muted uppercase"\s*>\s*\{face\}/,
    );
  });

  it('opens onto the approved requests, and the old roster door stays shut', () => {
    // This section was REMOVED on the owner's ruling of 2026-11-23. The desk used to take a Student
    // Number and, below it, a page of the roster - two ways onto a card that did not need the
    // paperwork behind it. After the DEV clean-out those rows were the roster itself, still standing
    // on purpose, and read as requests that should have gone. The list above is now the only door.
    expect(page).not.toContain('student-number-search');
    expect(page).not.toContain('print-id-search');
    expect(page).not.toContain('useAccountList');
  });

  it('asks the server for the card rather than writing one from the browser', () => {
    // The desk's only contribution to issuance is the button that makes the existing call, so
    // eligibility stays where the locks are.
    expect(page).toContain('const issue = useIssueCard()');
    expect(page).toContain('issue.mutate(');
    expect(page).not.toContain('apiPost');
  });

  it('disables the button that would cut a card the server would refuse', () => {
    expect(page).toMatch(
      /disabled=\{\s*issue\.isPending \|\|\s*preparation\.application\.status !== 'approved' \|\|\s*student\.accountStatus !== 'verified'\s*\}/,
    );
  });
});

describe('the card holds still beside the desk that types it', () => {
  const page = readFileSync(new URL('../../pages/admin/PrintIdPage.tsx', import.meta.url), 'utf8');

  /** Where the frozen pane ends and the scrolling one begins. */
  const STICKY_PANE = 'lg:sticky lg:top-4';
  const SCROLLING_COLUMN = '<div className="flex w-full min-w-0 flex-1 flex-col gap-5">';
  const PRINT_SECTION = '<Section step={3} title="Print">';

  /** Everything the office works through: the column that scrolls, never the pane that holds still. */
  const details = page.slice(page.indexOf(SCROLLING_COLUMN), page.indexOf(PRINT_SECTION));

  /** Where the frozen pane begins, or -1 for a page that froze nothing. */
  const stickyPane = page.indexOf(STICKY_PANE);
  /** The row those two panes are the two halves of. */
  const row = page.indexOf('<div className="flex flex-col items-start gap-5 lg:flex-row">');

  it('gives the two faces a column of their own instead of the top of the page', () => {
    // The scrolling this layout replaces is a scroll between the box typed into and the card the
    // typing lands on, so the card is the half that stays put and the paperwork is the half that
    // moves. One row at `lg`, the faces first in the DOM so a narrow screen still reads card-then-desk.
    expect(row).toBeGreaterThan(-1);
    // Inside that row, and ahead of the column that scrolls.
    expect(stickyPane).toBeGreaterThan(row);
    expect(stickyPane).toBeLessThan(page.indexOf(SCROLLING_COLUMN));
    // Nothing the office reads back from the card is inside the pane that holds still.
    expect(details).toContain('htmlFor="desk-lrn"');
    // The marker of the desk's first half since 2026-11-23. It used to be `<Section step={1} title=
    // "The student and their card">`; the owner ruled that a request on this screen was already
    // verified and approved upstream, so the section - header, official record and all - became a
    // heading-less panel and the preparation is what the desk now opens on.
    expect(details).toContain("preparation?.kind === 'card'");
  });

  it('gives the frozen pane a ceiling and a scroll of its own', () => {
    // Sticky with no max-height is a pane taller than the window: the bottom of the back slides off
    // the screen and the office is scrolling again, with a column stuck halfway down.
    expect(page).toContain('lg:max-h-[calc(100dvh_-_2rem)] lg:w-[32rem] lg:shrink-0');
    expect(page).toContain('lg:overflow-y-auto');
  });

  it('types the number, this card’s back and the school’s back in one place', () => {
    // The three things the office keys or draws for a card, in the section that prints them - which
    // stays three separate writes, because the panel that saves onto one card must not be the panel
    // that saves onto every card.
    const typed = page.slice(
      page.indexOf('<Section step={2} title="Typed at the desk">'),
      page.indexOf(PRINT_SECTION),
    );
    expect(typed).toContain('htmlFor="desk-lrn"');
    expect(typed).toContain('<CardBackEditor');
    expect(typed).toContain('<StandingBackEditor');
    expect(page).toContain('onSave={pressSaveCardBack}');
    expect(page).toContain('onSave={pressSaveStandingBack}');
  });

  it('keeps the printed sheet out of both columns', () => {
    // The sheet is a portal into `document.body` and the print rule hides `#root`; being inside the
    // desk's own scroll pane is how a stuck column ends up at the bottom of a student's card.
    expect(page.indexOf('<PrintSheet')).toBeGreaterThan(page.indexOf(SCROLLING_COLUMN));
    expect(page).toContain('{card ? <PrintSheet card={card}');
  });
});

describe('the desk frames the two pictures on the card it is printing', () => {
  const page = readFileSync(new URL('../../pages/admin/PrintIdPage.tsx', import.meta.url), 'utf8');
  const hooks = readFileSync(new URL('../id-records/use-id-records.ts', import.meta.url), 'utf8');

  it('moves the picture by pointing at it, not by typing where it should go', () => {
    // A pointer gesture on the preview the desk is already looking at, on both faces at once. The
    // alternative this replaces is a numeric offset box, which asks the office to translate a face
    // into fractions it cannot see.
    expect(page).toContain('onPointerDown={beginFramingDrag}');
    expect(page).toContain('onPointerMove={moveFramingDrag}');
    expect(page).toContain('onPointerUp={endFramingDrag}');
    expect(page).toContain('onPointerCancel={endFramingDrag}');
  });

  it('asks the face which picture the pointer is on', () => {
    // Not the screen's guess from where on the card the click fell: the picture that carries the
    // framing is the picture that answers for it.
    expect(page).toContain("closest<HTMLElement>('[data-card-picture]')");
    expect(page).toContain('framingBoxFor(picture?.dataset.cardPicture)');
  });

  it('measures the drag from where the desk touched, against the picture itself', () => {
    // Held for the whole gesture, so a run past the card's slack and back returns the face to the
    // place the pointer is pointing at rather than to the sum of everything it passed through.
    expect(page).toContain('from: framingInEffect(card, box)');
    expect(page).toContain('picture.getBoundingClientRect()');
    expect(page).toContain('framingFromPixelDrag(drag.from, drag.box');
    expect(page).toContain('event.currentTarget.setPointerCapture(event.pointerId)');
  });

  it('offers the controls only on a card the framing route accepts', () => {
    // The same lifecycle answer the Print button is gated on, which is the set of statuses the
    // service is willing to write a framing for: a released or superseded card never shows a drag
    // that would end in a refusal after somebody positioned a face carefully.
    expect(page).toContain('const frameable = gate.allowed && card !== null;');
    expect(page).toContain('{frameable && card ? (');
  });

  it('gives both pictures a slider bounded by the shared model', () => {
    expect(page).toContain('{FRAMING_BOXES.map((box) => {');
    expect(page).toContain('min={MIN_FRAMING_ZOOM}');
    expect(page).toContain('max={MAX_FRAMING_ZOOM}');
    expect(page).toContain('step={FRAMING_ZOOM_STEP}');
    expect(page).toContain('id={`framing-zoom-${box}`}');
    expect(page).toContain('onChange={(event) => setFramingZoom(box, Number(event.target.value))}');
  });

  it('sends the framing the preview is drawn from, in one request for both halves', () => {
    expect(page).toContain('framing: framingRequestBody(card)');
    expect(hooks).toContain('apiPatch<{ record: WireIdRecord }>');
    expect(hooks).toContain('/api/v1/id-records/${recordId}/framing');
    expect(hooks).toContain('onSuccess: invalidate');
  });

  it('hands the card back to the row once the framing is stored', () => {
    // The draft is dropped on success rather than kept: if the office narrowed a pan to fit the
    // card, the desk should be looking at the number that was kept, not the one it asked for.
    expect(page).toMatch(/onSuccess: \(result\) => \{\s*setFramingDraft\(\{\}\);/);
  });

  it('refuses to offer a save that would change nothing', () => {
    expect(page).toMatch(/disabled=\{!framingDirty \|\| saveFraming\.isPending\}/);
    expect(page).toContain('framingIsDirty(record, card)');
  });

  it('forgets an unsaved framing when the desk moves to another card or student', () => {
    // A framing belongs to one card. Left unsaved, a drag that followed the desk would position the
    // next student's face at the last one's offsets - and print it, because the preview is the print.
    expect(page).toMatch(/setCardId\(item\.id\);\s*setFramingDraft\(\{\}\);/);
    expect(page).toMatch(/setDesk\(EMPTY_DESK_FIELDS\);[\s\S]{0,240}setFramingDraft\(\{\}\);/);
  });

  it('puts one picture back the way the student left it, in the preview', () => {
    expect(page).toContain('onClick={() => resetFraming(box)}');
    expect(page).toContain('withFraming(draft, box, null)');
  });
});

describe('the desk writes the back of the card it is printing', () => {
  const page = readFileSync(new URL('../../pages/admin/PrintIdPage.tsx', import.meta.url), 'utf8');
  const editor = readFileSync(
    new URL('../../components/print-id/CardBackEditor.tsx', import.meta.url),
    'utf8',
  );
  const pad = readFileSync(
    new URL('../../components/print-id/PrincipalSignaturePad.tsx', import.meta.url),
    'utf8',
  );
  const grid = readFileSync(
    new URL('../../components/print-id/StampGridFields.tsx', import.meta.url),
    'utf8',
  );
  const hooks = readFileSync(new URL('../id-records/use-id-records.ts', import.meta.url), 'utf8');

  it('offers the panel over a card that can take it', () => {
    // The same lifecycle answer the print button and the framing are gated on, because the back route
    // re-reads it: a name typed onto a handed-over card is a name the office is refused after typing.
    expect(page).toMatch(/\{frameable && card && record \? \(\s*<CardBackEditor/);
    expect(page).toContain('dirty={backDirty}');
    expect(page).toContain(
      'const backDirty = frameable && record !== undefined && cardBackIsDirty(record, card, standing);',
    );
  });

  it('edits the two answers the card prints, out of the card', () => {
    // Not copies of what was typed: the panel shows the resolved face, which is the only reason the
    // preview above it and the body saved below it cannot disagree.
    expect(page).toContain('principalName={backDraft.principalName ?? card.principalName}');
    expect(page).toContain('ink={card.principalSignature ?? []}');
    expect(page).toContain('hasStoredInk={record.cardBack.principalSignature !== null}');
    expect(page).toContain('cardNumber={record.idNumber}');
    // The stamp rows are no longer handed in. The panel cannot edit what it is not given, and a card
    // that already holds its own rows still prints them - the owner's ruling of 2026-11-23 moved the
    // typing to the school's own panel, below this one.
    expect(page).not.toContain('stampRows={card.stampRows}');
  });

  it('sends the back it is showing, and hands the card to the row once saved', () => {
    expect(page).toContain('back: cardBackRequestBody(card, standing)');
    expect(page).toMatch(/onSuccess: \(result\) => \{\s*setBackDraft\(\{\}\);/);
    expect(hooks).toContain('/api/v1/id-records/${recordId}/back');
    expect(hooks).toContain('onSuccess: invalidate');
  });

  it('carries no unsaved back to the next student, or to the next card of the same one', () => {
    // The requirement in its sharpest form: ink that travelled to another record prints the previous
    // Principal's signature over somebody else's card, and nothing on the face looks wrong.
    expect(page).toMatch(
      /setCardId\(item\.id\);\s*setFramingDraft\(\{\}\);\s*setBackDraft\(\{\}\);/,
    );
    expect(page).toMatch(/setBackDraft\(\{\}\);[\s\S]{0,400}saveCardBack\.reset\(\);/);
  });

  it('keeps the pen out of the page', () => {
    // The page holds a draft, not a stroke: only the button under the pad moves the card's ink, which
    // is the promise the student's own pad makes and the reason Undo mid-signature costs nothing.
    expect(page).not.toContain('PrincipalSignaturePad');
    expect(editor).toContain('<PrincipalSignaturePad');
    expect(editor).toContain('key={cardNumber}');
  });

  it('types the name it is given, and hands the grid to the school’s panel', () => {
    expect(editor).toContain('value={principalName}');
    expect(editor).toContain('maxLength={MAX_PRINCIPAL_NAME_CHARACTERS}');
    expect(editor).toContain('placeholder={CARD_BACK.signatory}');
    // The per-card grid went on the owner's ruling of 2026-11-23, which counted the desk's two rows and
    // the school's two rows as the same thing typed twice. What is checked here instead is the shared
    // grid the standing panel still draws, and on the same day's second ruling it now types the school
    // year alone: the Officer in Charge's signature is what replaces the initials, so the four boxes
    // that used to type them are gone.
    expect(editor).not.toContain('<StampGridFields');
    expect(grid).toContain('value={row[cell]}');
    expect(grid).toContain('maxLength={cellLimit(cell)}');
    expect(grid).toContain("const TYPED_CELLS: readonly StampCell[] = ['schoolYear'];");
    expect(grid).toContain('TYPED_CELLS.map((cell)');
    expect(grid).toContain('onChange={(event) => onCellChange(index, cell, event.target.value)}');
    expect(grid).not.toContain('STAMP_CELLS.map');
    // The printed row is still three cells deep, so the column's ceiling stays measured here even
    // though no box types into it any more.
    expect(grid).toContain('return MAX_STAMP_INITIALS_CHARACTERS;');
  });

  it('draws the signature as strokes through the card’s own geometry', () => {
    // The pad and the face call the same two functions. A second copy of the geometry would be a
    // second answer to what the signature looks like - and the pad's would be the one approved.
    expect(pad).toContain('viewBox={signatureViewBox()}');
    expect(pad).toContain('d={signaturePathData(drawn)}');
    expect(pad).toContain('strokeWidth={PRINCIPAL_SIGNATURE_PEN_MM}');
    expect(pad).toContain('onPointerDown={start}');
    expect(pad).toContain('onPointerCancel={finish}');
    expect(pad).toContain('setPointerCapture(event.pointerId)');
    expect(pad).toContain('unitPointFromDrag(');
    expect(pad).toContain('isDrawableStroke(stroke)');
    expect(pad).toContain('id={`${id}-undo`}');
    expect(pad).toContain('id={`${id}-clear`}');
    expect(pad).toContain('id={`${id}-apply`}');
    // No upload anywhere near it: the strokes are the storage format, not a picture of the strokes.
    expect(pad).not.toContain('canvas');
    expect(pad).not.toContain('toBlob');
    expect(pad).not.toContain('useUploadDocument');
  });
});

describe('the school signs once for every card', () => {
  const page = readFileSync(new URL('../../pages/admin/PrintIdPage.tsx', import.meta.url), 'utf8');
  const panel = readFileSync(
    new URL('../../components/print-id/StandingBackEditor.tsx', import.meta.url),
    'utf8',
  );
  const editor = readFileSync(
    new URL('../../components/print-id/CardBackEditor.tsx', import.meta.url),
    'utf8',
  );
  const pad = readFileSync(
    new URL('../../components/print-id/PrincipalSignaturePad.tsx', import.meta.url),
    'utf8',
  );
  const grid = readFileSync(
    new URL('../../components/print-id/StampGridFields.tsx', import.meta.url),
    'utf8',
  );
  const hooks = readFileSync(new URL('../id-records/use-id-records.ts', import.meta.url), 'utf8');

  it('reads the school’s back the way it reads the queue - again and again', () => {
    // Printing is a queue, not one card. An office that opened the screen in June and worked through
    // the morning after somebody re-signed in July would put the old Principal's hand on every card it
    // cut from a copy of the standing record it read before the signing.
    expect(hooks).toContain('queryKey: cardBackDefaultsKeys.standing');
    expect(hooks).toContain(
      "apiGet<{ defaults: WireCardBackDefaults }>('/api/v1/id-records/back-defaults')",
    );
    expect(hooks).toContain('refetchInterval: 20_000');
  });

  it('writes all four answers in one request and re-reads only the school’s record', () => {
    expect(hooks).toContain(
      "apiPatch<{ defaults: WireCardBackDefaults }>('/api/v1/id-records/back-defaults', back)",
    );
    // The cards are not invalidated, because the cards that inherit this ink store nothing and their
    // rows did not change - and a hundred refetched rows is a queue that jumps under the desk.
    expect(hooks).toMatch(
      /onSuccess: \(\) => \{\s*void queryClient\.invalidateQueries\(\{ queryKey: cardBackDefaultsKeys\.standing \}\);/u,
    );
    // Nothing else is invalidated by this write.
    expect(hooks.slice(hooks.indexOf('export function useSaveCardBackDefaults'))).not.toContain(
      'idRecordsKeys',
    );
  });

  it('resolves every face on the screen against one standing back', () => {
    // One value for the preview, the sheet, the dirty check and the save body, built from the record
    // *and* the unsaved panel: the ink the office drew but has not stored is on the card exactly as
    // the ink it stored is, and a card saved beside it stores nothing rather than a copy of it.
    expect(page).toContain('const standingDesk = standingDeskFrom(standingStored, standingDraft);');
    expect(page).toContain('const standing = standingBackRequestBody(standingDesk);');
    expect(page).toContain(
      'standingQuery.data?.defaults ?? EMPTY_CARD_BACK_DEFAULTS;\n  const standingDesk',
    );
  });

  it('holds the school’s unsaved answers in a draft of its own', () => {
    // A partial draft, so a field the desk never touched is re-read rather than written back at the
    // value it had when the panel mounted - which is the one way a colleague's signature mid-edit
    // could be silently signed over.
    expect(page).toContain('useState<StandingBackDraft>(EMPTY_STANDING_BACK_DRAFT);');
    expect(page).toContain('setStandingDraft((draft) => ({ ...draft, [which]: ink }));');
    expect(page).toContain('stampRows: stampRowWith(standingDesk.stampRows, row, cell, value),');
  });

  it('leaves the school’s draft where it is when the desk moves to another student', () => {
    // The per-card drafts belong to a card and are dropped the moment the desk picks up another one.
    // This one belongs to the school: twice-dropped it would be wiped by the very next click, which is
    // what the office does a hundred times while it works through a term.
    expect(page).toMatch(
      /setCardId\(item\.id\);\s*setFramingDraft\(\{\}\);\s*setBackDraft\(\{\}\);/,
    );
    // The one call site that drops it is the save that made those values the record.
    expect(page.match(/setStandingDraft\(EMPTY_STANDING_BACK_DRAFT\)/gu)).toHaveLength(1);
    expect(page).toContain('saveStandingBack.mutate(standingBackRequestBody(standingDesk)');
  });

  it('offers the panel only once the school’s back has arrived', () => {
    // A pad that mounts against an empty record and stays empty while the school's ink lands underneath
    // it invites the office to sign the Principal again to restore what it never lost.
    expect(page).toMatch(/\{!standingQuery\.isPending \? \(\s*<StandingBackEditor/u);
    expect(page).toContain('dirty={standingDirty}');
    expect(page).toContain(
      'const standingDirty = standingBackIsDirty(standingDesk, standingStored);',
    );
    // Only the Officer's ink is asked about now. The standing Principal pad left on 2026-11-23 - the
    // per-card panel above already signs that hand - and the prop left with it, so the card still reads
    // the school's stored Principal through standingDesk rather than through this panel.
    expect(page).not.toContain('hasPrincipalInk');
    expect(page).toContain('hasOicInk={standingStored.oicSignature !== null}');
  });

  it('asks for the Officer’s hand, in the same box as every other, not a photograph', () => {
    // One pad component for both hands - which is what keeps an Officer in Charge's signature from being
    // a second geometry, a second pointer model or a second set of buttons somebody has to keep in step.
    // The school asked on 2026-11-23 for one pad per signature on the screen, so the Principal's pad
    // below is the only one left: the standing one lives in the per-card panel above.
    expect(panel).toContain('id="standing-oic-signature"');
    expect(panel).toContain('whose="the Officer in Charge’s"');
    expect(panel.match(/<PrincipalSignaturePad/gu)).toHaveLength(1);
    expect(panel).not.toContain('id="standing-principal-signature"');
    expect(panel).not.toContain('whose="the Principal’s"');
    expect(pad).toContain("whose = 'the Principal’s',");
    expect(pad).toContain('aria-label={`Pad for drawing ${whose} signature`}');
    expect(panel).not.toContain('canvas');
    expect(panel).not.toContain('toBlob');
    expect(panel).not.toContain('useUploadDocument');
  });

  it('offers every Initials box of the grid as a box the Officer can sign in', () => {
    // The ruling was that the mark goes inside a cell, and the school asks which ones. One checkbox per
    // box the grid can actually hold the ink in: every row it prints, and only the two Initials
    // columns - the year is a year, and the office cannot sign a column it did not type.
    expect(panel).toContain('desk.stampRows.map((row, rowIndex)');
    expect(panel).toContain('OIC_SIGNABLE_COLUMNS.map((column)');
    expect(panel).toContain('const checked = desk.oicCells.some(');
    expect(panel).toContain(
      'onChange={() => onOicCellsChange(toggleOicCell(desk.oicCells, cell))}',
    );
    expect(panel.match(/type="checkbox"/gu)).toHaveLength(1);
    expect(panel).not.toContain('type="radio"');
    expect(panel).not.toContain("'schoolYear'");

    // And the page answers it, in the same draft the ink and the years travel in.
    expect(page).toContain(
      'function setStandingOicCells(cells: readonly OicSignatureCell[]): void {',
    );
    expect(page).toContain('setStandingDraft((draft) => ({ ...draft, oicCells: cells }));');
    expect(page).toContain('onOicCellsChange={setStandingOicCells}');
  });

  it('types the school years into the standing panel’s grid, and nowhere else', () => {
    // Not a second copy of it: same cells, same ceilings, same widths - two panels that measured the
    // year differently would be two answers to what a school year is, printed onto the same plastic.
    // (The boxes the Officer signs in are a checkbox group rather than text boxes: the grid already
    // draws those rectangles, so the panel is only asked which of them it was.)
    expect(panel).toContain('<StampGridFields');
    expect(panel).toContain('idPrefix="standing-stamp"');
    expect(panel).toContain('rows={desk.stampRows}');
    expect(panel).not.toMatch(/<input[^>]*type="text"/u);
    expect(grid).toContain('id={`${idPrefix}-${index}-${cell}`}');
    // The card's own grid went on the owner's ruling of 2026-11-23, which counted this panel and the
    // one under it as two boxes for the same two rows and kept the standing one. The card still prints
    // rows it already holds; nothing on the desk types them per card any more.
    expect(editor).not.toContain('<StampGridFields');
    expect(editor).not.toContain('idPrefix="card-back-stamp"');
  });

  it('refuses a Save that would rewrite the school with itself', () => {
    expect(panel).toContain('disabled={!dirty || pending}');
    expect(panel).toContain(
      "{pending ? 'Saving for the school…' : dirty ? 'Save for every card' : 'Nothing to save'}",
    );
  });
});

describe('the desk shows the approved requests still waiting for a card', () => {
  const page = readFileSync(new URL('../../pages/admin/PrintIdPage.tsx', import.meta.url), 'utf8');
  const hooks = readFileSync(new URL('./use-print-id.ts', import.meta.url), 'utf8');
  const wire = readFileSync(new URL('../id-records/types.ts', import.meta.url), 'utf8');

  it('asks the read-only route for them, on the desk’s polling interval', () => {
    // The same cadence as the standing back and the queue: a colleague who cut a card at another desk
    // empties a row here without this operator pressing anything.
    expect(hooks).toContain('export function useWaitingToPrint(page: number, search: string)');
    expect(hooks).toContain(
      'apiGet<WireWaitingToPrintList>(`/api/v1/id-records/waiting-to-print?${params}`)',
    );
    expect(hooks).toContain('refetchInterval: 20_000');
  });

  it('keys the list where the office’s own issuance will find it again', () => {
    // Sitting under `idRecordKeys.list` is the whole hand-off: `useIssueCard.onSuccess` invalidates
    // that prefix, so a desk that cut a card at a colleague's machine sees this list as it now reads
    // without a second network call - which, since the 2026-11-23 re-ruling, is still holding the
    // request whose card waits for the printer.
    // The search is in the key, not only in the query, so a narrowed page never overwrites the
    // unsearched list the operator was reading before they typed.
    expect(hooks).toContain('waitingToPrint: (page: number, search: string) =>');
    expect(hooks).toContain("[...idRecordKeys.list, 'waiting-to-print', page, search]");
  });

  it('narrows the list on the server, and starts the answer at page one', () => {
    // The box searches the whole waiting set rather than the twenty rows this page holds: an approved
    // request on page four is as printable as one on page one. The read is asked for on submit, not
    // on every keystroke, so the list does not change under the operator’s hand.
    expect(page).toContain('const waiting = useWaitingToPrint(waitingPage, waitingSearch);');
    expect(page).toContain('<form onSubmit={submitWaitingSearch}');
    expect(page).toContain('setWaitingPage(1);');
    expect(page).toContain('setWaitingSearch(typedWaiting.trim());');
    expect(hooks).toContain("if (trimmed) params.set('search', trimmed);");
  });

  it('draws the two faces the moment the desk opens, with nobody on them', () => {
    // The left column used to appear only after a request was chosen, which - on a desk whose list
    // is empty or whose one row is several pages away - read as the card template having gone
    // missing. `preview` now falls to the blank face, so the pane is unconditional and the chosen
    // student only fills in what is already drawn.
    expect(page).toContain(': blankCardFace(desk, standing));');
    expect(page).not.toContain('{preview ? (');
    expect(page).toContain('<IdCardFace face={face} card={preview} />');
  });

  it('renders the section as the first thing in the working column', () => {
    // Ahead of the preparation the chosen request feeds: the requests already approved are the desk's
    // next job, and since 2026-11-23 they are also the only way onto this screen at all.
    //
    // The preparation used to be measured by its own `<Section step={1}>` heading. On the owner's
    // ruling of 2026-11-23 that section became a heading-less panel, so the branch inside it is what
    // marks where the desk's second half begins.
    const section = page.indexOf('<Section title="Waiting to print">');
    const preparation = page.indexOf("preparation?.kind === 'card'");
    expect(section).toBeGreaterThan(-1);
    expect(section).toBeLessThan(preparation);
  });

  it('feeds the chosen request into the preparation, and cuts nothing itself', () => {
    // This panel is a lead, not a workflow: the one thing its row does is hand its student to
    // `selectStudent`, which is the only way onto the desk. It has no print button, no
    // issuance call and no route of its own to POST a card.
    expect(page).toContain('onClick={() => selectStudent(row.student)}');
    expect(page).not.toMatch(/waiting[^>]*issue\.mutate|Waiting[^]*apiPost/u);
  });

  it('holds only requests that can be printed, and says nothing about a card already out', () => {
    // This guard was REVERSED on 2026-11-23. A request whose student already held a live card used to
    // stay on the list with the reason beside it; the owner ruled that the desk shows only what is for
    // printing, so the read leaves that request out and the row has no blocker sentence to print. The
    // card that exists belongs to the screens that own a card.
    //
    // The three-line notice over the list went the same day, for the same reason in reverse: the owner
    // wanted the space back. The rule it restated is not a copy problem - it is the read, and the
    // server still refuses a request whose student holds a live card from other paperwork. What the
    // same re-ruling widened is the other side: a request whose *own* card is cut and unprinted stays
    // listed, because printing it is the desk's job and the refusal was hiding the row it must print.
    expect(page).not.toContain('hasLiveCard');
    expect(page).not.toContain('Already holds a live card');
    expect(page).not.toContain('can still become a card');
    expect(wire).not.toContain('hasLiveCard');
  });

  it('answers loading, empty and error with their own panels', () => {
    expect(page).toContain('{waiting.isLoading ? (');
    expect(page).toContain('Nothing is waiting.');
    expect(page).toContain('<ErrorPanel error={waiting.error}');
  });
});
