import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CARD_FRAMING,
  type CardBackDefaults,
  type CardFraming,
  type IdRecordStatus,
  type PrincipalSignature,
} from '@rh-sti/shared';

import type { WireApplicationDetail } from '../applications/types';
import { CARD_BACK, DEFAULT_STAMP_ROWS } from '../print-id/print-layout';
import type { WireIdRecord } from '../id-records/types';
import { NO_STORED_LRN, releasedCardFace, releasedCardOf } from './released-card';
import type { WireStudentMe } from './types';

/**
 * The student's picture of the card in their hand, tested as the data it is.
 *
 * There is no browser runner here, so what these prove are the two decisions this screen is made of and
 * nothing about how they look: which card earns a face at all, and which row each printed value is read
 * from. The second one is the risk - a face built from the wrong application, the wrong back or the
 * wrong school year is a card that looks official and disagrees with the plastic.
 */

/** One pen-down-to-pen-up movement, in fractions of the pad that drew it. */
const ONE_STROKE: PrincipalSignature = [
  [
    { x: 0.1, y: 0.5 },
    { x: 0.9, y: 0.5 },
  ],
];

const ZOOMED: CardFraming = { zoom: 1.4, offsetX: 0.02, offsetY: -0.01 };

const STANDING: CardBackDefaults = {
  principalSignature: ONE_STROKE,
  oicSignature: ONE_STROKE,
  stampRows: [{ schoolYear: '2027-2028', firstInitials: 'JD', secondInitials: '' }],
  oicCells: [{ row: 0, column: 'secondInitials' }],
};

function card(overrides: Partial<WireIdRecord> = {}): WireIdRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    idNumber: 'ID-2026-0007',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationId: '33333333-3333-4333-8333-333333333333',
    issueType: 'new',
    replacedFromRecordId: null,
    status: 'released',
    framing: { photo: null, signature: null },
    cardBack: { principalName: null, principalSignature: null, stampRows: null },
    lrn: null,
    createdAt: '2026-06-15T12:00:00',
    updatedAt: '2026-07-01T09:30:00',
    ...overrides,
  };
}

function student(overrides: Partial<WireStudentMe['student']> = {}): WireStudentMe['student'] {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    studentNumber: '2022-0451',
    fullName: 'Ana R. Dela Cruz',
    course: 'BSIT',
    yearLevel: '3',
    ...overrides,
  };
}

function application(
  overrides: Partial<WireApplicationDetail['information']> = {},
): WireApplicationDetail {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    studentId: '22222222-2222-4222-8222-222222222222',
    applicationNumber: 'APP-2026-0041',
    status: 'released',
    type: 'new',
    source: 'student',
    submittedAt: '2026-06-10T09:00:00',
    createdAt: '2026-06-01T09:00:00',
    isEditable: false,
    information: {
      fullName: 'Ana Rosario Dela Cruz',
      studentNumber: '2022-0451',
      grade: '12',
      section: 'Sto. Domingo',
      track: 'TechPro Track',
      cluster: 'Maritime',
      address: '12 Sampaguita Street',
      contactNumber: '0917-000-1234',
      ...overrides,
    },
    emergencyContact: { name: 'Rosa Dela Cruz', relation: 'Mother', number: '0917-000-5678' },
    documents: { photo: null, signature: null, affidavit: null },
    readiness: { canSubmit: true, missing: [] },
    review: { photo: 'approved', signature: 'approved', info: 'approved', reason: null },
    history: [],
    accountStatus: 'verified',
  };
}

const IMAGES = { photo: 'blob:photo', signature: 'blob:signature' };

function face({
  record = card(),
  application: snapshot = application(),
  standing,
}: {
  readonly record?: WireIdRecord;
  readonly application?: WireApplicationDetail;
  readonly standing?: CardBackDefaults;
} = {}) {
  return releasedCardFace({
    record,
    student: student(),
    application: snapshot,
    imageUrls: IMAGES,
    standing,
  });
}

/** The card drawn for a student whose application the read cannot answer. */
function orphanFace() {
  return releasedCardFace({
    record: card(),
    student: student(),
    application: undefined,
    imageUrls: IMAGES,
  });
}

describe('which card a student is shown as plastic', () => {
  it('takes the released one out of a stack of cards', () => {
    const released = card();
    const held: readonly IdRecordStatus[] = [
      'pending_print',
      'printed',
      'ready_for_release',
      'replaced',
      'deactivated',
    ];

    for (const status of held) {
      expect(releasedCardOf([card({ status }), released])).toBe(released);
      expect(releasedCardOf([card({ status })])).toBeNull();
    }
  });

  it('shows a student holding two the newest, which is what the read answers with', () => {
    // The list is newest-first, so the first released row is the card that superseded any older one
    // still on file. Taking the last would hand the student back the card they returned.
    const newer = card({ idNumber: 'ID-2026-0021' });
    const older = card({ idNumber: 'ID-2026-0007', status: 'replaced' });
    expect(releasedCardOf([newer, older])?.idNumber).toBe('ID-2026-0021');
  });

  it('draws no card for a student holding none', () => {
    expect(releasedCardOf([])).toBeNull();
  });
});

describe('the face a student is shown', () => {
  it('prints the card it was drawn from', () => {
    const data = face();

    expect(data.idNumber).toBe('ID-2026-0007');
    expect(data.issuedAt).toBe('2026-06-15T12:00:00');
    expect(data.photoUrl).toBe('blob:photo');
    expect(data.signatureUrl).toBe('blob:signature');
  });

  it('prints no learner reference number while the card row holds none', () => {
    // A card cut before the number got a column - or one the office never keyed - stores an absence,
    // and the only honest answer is the empty box the desk's preview shows before anyone types. A
    // placeholder would fake a number onto a drawing of a real document.
    expect(NO_STORED_LRN).toBe('');
    expect(face().lrn).toBe('');
  });

  it('prints the number the office keyed onto this card', () => {
    // The bug this row exists for: the student's virtual ID used to have no LRN to show because the
    // number lived in a desk's state and nowhere else. Now the face reads the card's own column, so
    // the digits on the screen are the digits that were printed - and a second card of the same
    // learner with no number of its own still prints the line empty.
    expect(face({ record: card({ lrn: '107949150106' }) }).lrn).toBe('107949150106');
    expect(face({ record: card({ lrn: null }) }).lrn).toBe('');
  });

  it('prints the name the office judged, and falls back to the roster', () => {
    // The application is the snapshot the card was cut from; the student row is what the office holds
    // today. A corrected roster row must not silently disagree with plastic already printed.
    expect(face().fullName).toBe('Ana Rosario Dela Cruz');
    expect(orphanFace().fullName).toBe('Ana R. Dela Cruz');
  });

  it('prints the programme lines from the application and nothing from the roster', () => {
    expect(face()).toMatchObject({
      grade: '12',
      section: 'Sto. Domingo',
      track: 'TechPro Track',
      cluster: 'Maritime',
      address: '12 Sampaguita Street',
      contactNumber: '0917-000-1234',
      emergencyName: 'Rosa Dela Cruz',
      emergencyNumber: '0917-000-5678',
    });

    // A card whose application cannot be read prints those rules blank rather than guessing a section
    // out of the course code, which is all the roster holds.
    expect(orphanFace()).toMatchObject({
      grade: null,
      section: null,
      track: null,
      cluster: null,
      address: null,
      contactNumber: null,
      emergencyName: null,
      emergencyNumber: null,
    });
  });

  it('prints the pictures where the desk put them', () => {
    expect(face().photoFraming).toEqual(DEFAULT_CARD_FRAMING);

    const framed = face({ record: card({ framing: { photo: ZOOMED, signature: null } }) });
    expect(framed.photoFraming).toEqual(ZOOMED);
    expect(framed.signatureFraming).toEqual(DEFAULT_CARD_FRAMING);
  });

  it('prints the ink and the term the office wrote on this card', () => {
    const data = face({
      record: card({
        cardBack: { principalName: 'Dr. Testa', principalSignature: ONE_STROKE, stampRows: [] },
      }),
      standing: STANDING,
    });

    expect(data.principalName).toBe('Dr. Testa');
    expect(data.principalSignature).toBe(ONE_STROKE);
    // An empty grid is the office having written one, not the school having none: `[]` survives rather
    // than falling through to the standing years.
    expect(data.stampRows).toEqual([]);
  });

  it('falls back to the school’s standing back where the card wrote nothing', () => {
    const data = face({ standing: STANDING });

    expect(data.principalName).toBe(CARD_BACK.signatory);
    expect(data.principalSignature).toBe(ONE_STROKE);
    expect(data.stampRows).toEqual(STANDING.stampRows);
    expect(data.oicSignature).toBe(ONE_STROKE);
    expect(data.oicCells).toEqual(STANDING.oicCells);
  });

  it('prints an unsigned school on a card nobody signed, when the school has no standing ink', () => {
    // The default for the standing argument is the empty record, which is exactly a school that has
    // never stored a hand: the same bare rule the card printed before the desk could sign one.
    const data = face();

    expect(data.principalSignature).toBeNull();
    expect(data.oicSignature).toBeNull();
    expect(data.stampRows).toEqual(DEFAULT_STAMP_ROWS);
  });
});
