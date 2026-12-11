import {
  type ApplicationStatus,
  type CardBackDefaults,
  DEFAULT_CARD_FRAMING,
  DEFAULT_OIC_SIGNATURE_CELLS,
  EMPTY_CARD_BACK_DEFAULTS,
  STUDENT_NUMBER_MESSAGE,
  STUDENT_NUMBER_PATTERN,
} from '@rh-sti/shared';

import type { WireAccountItem } from '../accounts/types';
import type { WireApplication } from '../applications/types';
import type { WireIdRecordQueueItem, WireWaitingStudent } from '../id-records/types';
import type { CardFaceData, DeskTypedFields } from './print-layout';
import { CARD_BACK, DEFAULT_STAMP_ROWS, EMPTY_DESK_FIELDS, oicCellsToShow } from './print-layout';
/**
 * Preparing a card for a student the office found by number, rather than for a request that
 * arrived through the student portal.
 *
 * This module decides nothing on its own. Every rule it states is a restatement of one the
 * backend already enforces - `POST /id-records` requires an approved `new` application, a
 * verified account and no live card, under locks - and it exists so the print desk can say
 * *which* of those a given student is short of instead of letting the request fail. Where the
 * two could ever disagree, the server's refusal is the answer and this panel is a preview of it.
 */

/**
 * The student the print desk holds: the roster fields it acts on, and nothing it does not.
 *
 * Both sources of a selected student satisfy this shape - the account list's `WireAccountItem` (a
 * superset, reached by the number search) and a Waiting to Print row's `student` (exactly this,
 * reached by the work list). The desk keeps the narrower one so opening a student from either needs
 * no columns from the other; the full official record comes from its own read, not from here.
 */
export type DeskStudent = WireWaitingStudent;

export type StudentNumberSearch =
  | { readonly ok: true; readonly studentNumber: string }
  | { readonly ok: false; readonly message: string };

/**
 * A roster row is addressed by its number, and the number has one shape
 * (`students_number_format`). Asking before the request is what lets the desk say "that is not a
 * Student Number" rather than "nobody matches that", which are different problems to solve.
 */
export function checkStudentNumberSearch(raw: string): StudentNumberSearch {
  const studentNumber = raw.trim();

  if (studentNumber.length === 0) {
    return { ok: false, message: 'Type a Student Number to search for.' };
  }

  if (!STUDENT_NUMBER_PATTERN.test(studentNumber)) {
    return { ok: false, message: STUDENT_NUMBER_MESSAGE };
  }

  return { ok: true, studentNumber };
}

/**
 * The roster search is a substring match on several columns, so a number can return a page that
 * contains near misses. The desk is looking for one student, so it keeps the exact rows and says
 * so when the match list is empty for a well-formed number.
 */
export function exactStudentNumberMatches(
  items: readonly WireAccountItem[],
  studentNumber: string,
): readonly WireAccountItem[] {
  return items.filter((item) => item.studentNumber === studentNumber);
}

export function rosterFullName(student: DeskStudent): string {
  return [student.firstName, student.middleName, student.lastName]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .trim();
}

/**
 * What the card number prints before a card exists.
 *
 * A preview of an un-issued card has no `id_number` to show - the number is the sequence value the
 * issuance transaction writes - and printing dashes would read as a number that failed to arrive.
 * It is also why the preview and the sheet stay separate: `PrintSheet` is only ever given a card
 * that exists, so this string cannot reach paper.
 */
export const UNISSUED_ID_NUMBER = 'Number assigned on issue';

/**
 * The two faces drawn from what the office can see right now: the roster row, plus the application
 * whose pictures and snapshot the card would be cut from, plus the pictures already on file.
 *
 * The precedence matches `cardFaceData` for the same reason the printed card must match the
 * approved one: an application carries the name the desk judged, the roster carries what the school
 * holds, and a card cut from that application prints the former.
 *
 * The LRN arrives as an argument for the same reason it does there - no row holds one - and the
 * preview takes it live from the box the administrator is typing into, so the number the desk reads
 * back is the one it just typed. The address falls to null rather than to the roster, which has no
 * such column; the short-list the panel prints under the preview names it.
 *
 * The standing back arrives the same way, because a preview that ignored it would show an unsigned
 * card and print a signed one. It is the school's own record rather than this student's, so the
 * preview needs it exactly as much as the card does - and more than the card does, since the card has
 * a row of its own to fall back on and this has nothing until the office cuts one.
 */
export function previewFaceData(
  student: DeskStudent,
  application: WireApplication | null | undefined,
  imageUrls: { readonly photo: string | null; readonly signature: string | null },
  typed: DeskTypedFields,
  standing: CardBackDefaults = EMPTY_CARD_BACK_DEFAULTS,
): CardFaceData {
  const information = application?.information;
  const stampRows = standing.stampRows ?? DEFAULT_STAMP_ROWS;

  return {
    fullName: information?.fullName || rosterFullName(student),
    studentNumber: information?.studentNumber || student.studentNumber,
    grade: information?.grade ?? student.yearLevel,
    // The roster keeps neither a section nor a cluster, so a preview of a student with no application
    // prints those lines blank rather than guessing them from the course it does hold.
    section: information?.section ?? null,
    track: information?.track ?? student.course,
    cluster: information?.cluster ?? null,
    address: information?.address ?? null,
    // The three lines the back prints are the three the roster does not keep. A preview of a student
    // with no application prints them as blank rules, which is what the school's own card does with a
    // field nobody filled in.
    contactNumber: information?.contactNumber ?? null,
    emergencyName: application?.emergencyContact?.name ?? null,
    emergencyNumber: application?.emergencyContact?.number ?? null,
    lrn: typed.lrn,
    idNumber: UNISSUED_ID_NUMBER,
    issuedAt: '',
    photoUrl: imageUrls.photo,
    signatureUrl: imageUrls.signature,
    // No card, so no row, so no framing: the preview shows the pictures exactly as the student
    // placed them, which is also what the card it would become prints with until the desk adjusts it.
    photoFraming: DEFAULT_CARD_FRAMING,
    signatureFraming: DEFAULT_CARD_FRAMING,
    // The same absence on the back, with one difference: the school's standing hand and the standing
    // term are not stored on a card, so a preview of a student who has never had one prints them
    // anyway - which is what the card it becomes will print unless the office overrides it.
    principalName: CARD_BACK.signatory,
    principalSignature: standing.principalSignature,
    stampRows,
    oicSignature: standing.oicSignature,
    oicCells: oicCellsToShow(standing.oicCells ?? DEFAULT_OIC_SIGNATURE_CELLS, stampRows.length),
  };
}

/** Nobody, in the shape the desk holds a student in. Every field the card reads is empty. */
const NO_STUDENT: DeskStudent = {
  id: '',
  studentNumber: '',
  firstName: '',
  middleName: null,
  lastName: '',
  course: null,
  yearLevel: null,
  accountStatus: null,
};

/**
 * The card before anybody is on it.
 *
 * The desk shows the two faces the moment it opens, not only after a request is chosen, because the
 * card is what the office is working towards and the waiting list beside it is a list of rows, not of
 * cards. It is `previewFaceData` with nobody and nothing on file rather than a second description of
 * a face: the same school block, the same yellow band, the same stamp grid and the same standing ink,
 * so what the desk shows before a choice is the shape of what it shows after one. An empty Student
 * Number encodes no QR symbol, which is the face's own answer to a number the roster never issued.
 */
export function blankCardFace(
  typed: DeskTypedFields = EMPTY_DESK_FIELDS,
  standing: CardBackDefaults = EMPTY_CARD_BACK_DEFAULTS,
): CardFaceData {
  return previewFaceData(NO_STUDENT, null, { photo: null, signature: null }, typed, standing);
}

/** Which of the card's required fields the official record does not yet carry. */
export function missingRosterFields(student: DeskStudent): readonly string[] {
  const missing: string[] = [];

  if (rosterFullName(student).length === 0) missing.push('the student name');
  if (!student.yearLevel) missing.push('the grade');
  if (!student.course) missing.push('the tracks');

  return missing;
}

/**
 * The sentence under a preview that has no card behind it.
 *
 * Same two lists the print gate consults - what the record holds and what the two picture boxes
 * were given - because an administrator deciding whether to cut a card needs to know what the card
 * would come out missing, and a preview that only ever looks finished teaches nothing.
 */
export function unissuedPreviewNotice(input: {
  readonly studentNumber: string;
  readonly missingRoster: readonly string[];
  readonly missingPictures: readonly string[];
}): string {
  const shortfalls = [
    input.missingRoster.length > 0
      ? `the student record is short of ${input.missingRoster.join(', ')}`
      : 'the record itself is complete',
    ...input.missingPictures,
  ];

  return `No card has been cut for ${input.studentNumber} yet, so this is the design drawn from what is on file: ${shortfalls.join('; ')}.`;
}

export type Preparation =
  /** A card exists, so the desk is printing (or reprinting) it. This is the P7 path. */
  | { readonly kind: 'card' }
  /** No card yet, and the existing administrative issuance is allowed to cut one. */
  | { readonly kind: 'issue'; readonly application: WireApplication }
  /** No card, and at least one precondition of the issuance route is not met. */
  | { readonly kind: 'blocked'; readonly blockers: readonly string[] };

/**
 * The one question the print desk asks about a selected student: what may be done for them here?
 *
 * `card` wins over everything, because a student whose card exists is being printed, not prepared -
 * and which of several cards is being printed is the operator's choice, already made on the screen,
 * so this function reports the branch and never picks the row. A closed card (released, replaced,
 * deactivated) stays on that branch too, so its own refusal sentence is what the operator reads
 * rather than an offer to cut a second live card.
 *
 * `issue` is the same precondition list `POST /id-records` walks, in its order: an approved
 * application of the first-issue type. The account question is folded into `blockers` rather than
 * dropped, because a student can hold an approved application and an unverified account at once, and
 * the desk should say both before the operator spends a click finding out - unless the approved
 * request is the office's own, which is filed for a student with no login at all.
 */
export function decidePreparation(input: {
  readonly student: DeskStudent;
  readonly applications: readonly WireApplication[];
  readonly cards: readonly WireIdRecordQueueItem[];
}): Preparation {
  const { student, applications, cards } = input;

  if (cards.length > 0) return { kind: 'card' };

  const blockers: string[] = [];

  const issuable = applications.find(
    (application) => application.type === 'new' && application.status === 'approved',
  );

  if (!issuable) {
    blockers.push(
      applications.length === 0
        ? 'No ID application is on file for this student. A card is cut from an approved application, and this screen does not create one on the student’s behalf.'
        : `No approved first-issue application: ${describeApplications(applications)}.`,
    );
  }

  // Neither account question is asked of the counter's own request. A walk-in has no login for an
  // account to sit on and nobody to verify it, and the office that typed the form is the guarantee the
  // verdict would have carried - which is what `POST /id-records` honours, and what this previews.
  if (!issuable || issuable.source !== 'office') {
    if (student.accountStatus === null) {
      blockers.push(
        'This student has a roster record and no Student Account. Issuance needs a verified account, so the office would have to register the student and verify the account first - this screen does neither.',
      );
    } else if (student.accountStatus !== 'verified') {
      blockers.push(
        `The student account is ${student.accountStatus}, and a card is cut only for a verified account. Decide it on Account Management.`,
      );
    }
  }

  if (blockers.length > 0) return { kind: 'blocked', blockers };
  return { kind: 'issue', application: issuable! };
}

function describeApplications(applications: readonly WireApplication[]): string {
  return applications
    .slice(0, 3)
    .map((application) => `${application.applicationNumber} (${application.status})`)
    .join(', ');
}

/** One request the desk may put in Recently Deleted, labelled as such. */
export type DeletableRequest = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly fullName: string;
  readonly status: ApplicationStatus;
};

/**
 * The paperwork this desk can set aside for the student it is holding, in every preparation branch.
 *
 * A soft delete marks one column on one application row and touches no card: the card keeps its
 * status, its print attempts and its hand-over, and `GET /id-records` filters nothing by the mark,
 * so a card already cut goes on printing from the desk. That is why the action belongs on the card
 * branch too - putting the request away is how the office stops a request from being worked on
 * without destroying the plastic its student is holding. It is also why the server, not this list,
 * stays the authority: `purge` - which does destroy rows - refuses a request a card was cut from,
 * and asks for that from Recently Deleted instead.
 *
 * Which request the branch is about decides what leads the list: the request the card was cut from,
 * or the one the issuance button would cut from. Then every other live request of that student
 * follows, because a student parked in `blocked` is here about their paperwork and the only
 * paperwork the desk can see is the list beside the card - which the read already stripped of
 * requests that are away, so nothing here offers to delete a row twice.
 */
export function deletableRequests(input: {
  readonly preparation: Preparation;
  readonly card: WireIdRecordQueueItem | null;
  readonly applications: readonly WireApplication[];
}): readonly DeletableRequest[] {
  const { preparation, card, applications } = input;
  const rest = applications.map(labelRequest);

  if (preparation.kind === 'card' && card) {
    const source: DeletableRequest = {
      applicationId: card.applicationId,
      applicationNumber: card.applicationNumber,
      fullName: card.fullName,
      status: card.applicationStatus,
    };

    return [source, ...rest.filter((row) => row.applicationId !== source.applicationId)];
  }

  if (preparation.kind === 'issue') {
    const issuable = labelRequest(preparation.application);

    return [issuable, ...rest.filter((row) => row.applicationId !== issuable.applicationId)];
  }

  return rest;
}

function labelRequest(application: WireApplication): DeletableRequest {
  return {
    applicationId: application.id,
    applicationNumber: application.applicationNumber,
    fullName: application.information.fullName,
    status: application.status,
  };
}
