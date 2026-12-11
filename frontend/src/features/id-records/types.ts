import type {
  ApplicationSource,
  ApplicationStatus,
  CardFraming,
  CardStampRow,
  IdRecordStatus,
  OicSignatureCell,
  PrincipalSignature,
  PrintEventResult,
  StudentAccountStatus,
} from '@rh-sti/shared';

/** The card queue and the four lifecycle writes, as the API returns and accepts them. */

/**
 * How the desk framed the two pictures on this card.
 *
 * `null` is not "centred": it is "nobody framed it", and the face prints the student's own crop. The
 * difference survives to the renderer because the pair of them is what the desk's Reset writes back.
 */
export type WireCardFraming = {
  readonly photo: CardFraming | null;
  readonly signature: CardFraming | null;
};

/**
 * What the office wrote on the back of this card.
 *
 * Three absences on a card nobody has written on, and each one means the school's standing answer
 * rather than a hole in the face: `principalName` null is the standing Principal, `stampRows` null is
 * the standing school years, and `principalSignature` null is the standing ink the office signed once
 * for the term. A card that has no ink *and* a school that has none is the unsigned rule the reference
 * card prints - the absence falls through to the standing record, and the standing record is allowed to
 * be empty.
 *
 * It is on the record and not on the student for the school's own reason: a card must not inherit
 * another card's Principal.
 */
export type WireCardBack = {
  readonly principalName: string | null;
  readonly principalSignature: PrincipalSignature | null;
  readonly stampRows: readonly CardStampRow[] | null;
};

/**
 * The school's own back, which every card falls back to.
 *
 * The same three-shaped document as {@link WireCardBack} minus the name, plus the Officer in Charge's
 * ink and the boxes of the school-year grid that receive it: the OIC signs the school-year band, not
 * the student, so there is nowhere on a card for their hand to be stored and no reason to invent one.
 *
 * `null` here reads differently than it does on a card. On `WireCardBack` it means "ask the school";
 * on this record it means the school has never stored one, and a card that inherits it prints unsigned
 * exactly as it did before this panel existed.
 */
export type WireCardBackDefaults = {
  readonly principalSignature: PrincipalSignature | null;
  readonly oicSignature: PrincipalSignature | null;
  readonly stampRows: readonly CardStampRow[] | null;
  readonly oicCells: readonly OicSignatureCell[] | null;
};

export type WireIdRecord = {
  readonly id: string;
  readonly idNumber: string;
  readonly studentId: string;
  readonly applicationId: string;
  readonly issueType: string;
  readonly replacedFromRecordId: string | null;
  readonly status: IdRecordStatus;
  readonly framing: WireCardFraming;
  readonly cardBack: WireCardBack;
  /**
   * The Learner Reference Number printed on this card, or `null` for a card nobody has keyed one onto.
   *
   * An absence is the honest answer for most cards that exist: the number lives on DepEd paper, the
   * office types it at the desk, and a card cut before this column did not print one it had stored. It
   * is on the card rather than on the student because what the student's virtual ID has to show is the
   * number on their plastic - which is this row's, not the roster's.
   */
  readonly lrn: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type WireIdRecordQueueItem = WireIdRecord & {
  readonly studentNumber: string;
  readonly fullName: string;
  readonly applicationNumber: string;
  readonly applicationStatus: ApplicationStatus;
  /** The owner's account as it reads now; `null` for a roster entry that never registered. */
  readonly accountStatus: StudentAccountStatus | null;
  /**
   * The owner's live RFID credential, or `null` when they wear none.
   *
   * An identity, never a UID: the register is the only surface that shows the number, whole as of
   * 2026-11-24. What the card desk and the release shelf need from it is the fact that it exists.
   */
  readonly rfidAssignmentId: string | null;
};

export type WireIdRecordList = {
  readonly items: readonly WireIdRecordQueueItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

/**
 * One student as the Waiting to Print row carries them: the roster fields the desk acts on, and
 * nothing else.
 *
 * The mirror of the backend's `WaitingStudentView`. It is the account list's row minus the columns
 * the print desk never reads (email, the active flag, when they joined), which is what lets one
 * selected-student shape serve both the roster search and this work list - the roster's
 * `WireAccountItem` satisfies it, and a waiting row hands it over whole.
 */
export type WireWaitingStudent = {
  readonly id: string;
  readonly studentNumber: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly course: string | null;
  readonly yearLevel: string | null;
  readonly accountStatus: StudentAccountStatus | null;
};

/**
 * One request the office approved, has no card cut from, and can be printed from - the Waiting to
 * Print row.
 *
 * It describes an application, not a card: the card it is waiting for is the row that does not exist
 * yet, which is exactly what puts it here. A request whose student already holds a live card is not
 * on this list at all - the server refuses a second cut, so the desk is never shown a row it cannot
 * turn into plastic. `submittedAt` crosses as an ISO string, as every timestamp does here, and is
 * present for the reason the backend guarantees it: an approved application was submitted.
 */
export type WireWaitingToPrintItem = {
  readonly applicationId: string;
  readonly applicationNumber: string;
  readonly source: ApplicationSource;
  readonly submittedAt: string;
  readonly student: WireWaitingStudent;
};

export type WireWaitingToPrintList = {
  readonly items: readonly WireWaitingToPrintItem[];
  readonly page: number;
  readonly perPage: number;
  readonly total: number;
  readonly totalPages: number;
};

export type WirePrintEvent = {
  readonly id: string;
  readonly idRecordId: string;
  readonly attempt: number;
  readonly result: string;
  readonly note: string | null;
  readonly occurredAt: string;
};

export type WirePrintResult = {
  readonly record: WireIdRecord;
  readonly event: WirePrintEvent;
};

export type WireReadyApplication = {
  readonly id: string;
  readonly applicationNumber: string;
  readonly status: string;
};

/** Readiness and release both move the pair, so both answer with the pair. */
export type WirePairResult = {
  readonly record: WireIdRecord;
  readonly application: WireReadyApplication;
};

export type WireDeactivateResult = {
  readonly record: WireIdRecord;
};

/**
 * What came out of the machine - the only thing a print attempt may report. The attempt number
 * and the card's status are the server's to state, never fields this body could carry.
 */
export type PrintRequest = {
  readonly result: PrintEventResult;
  readonly note?: string;
};
