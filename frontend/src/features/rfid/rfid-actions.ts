import {
  isRfidCardActionable,
  RFID_CARD_STOCK_STATUSES,
  STUDENT_NUMBER_MESSAGE,
  STUDENT_NUMBER_PATTERN,
  type RfidAssignmentStatus,
  type RfidCardStockStatus,
} from '@rh-sti/shared';

/**
 * The RFID screen, described as data rather than as markup.
 *
 * The buttons mirror the backend's lifecycle rules, but nothing here decides them: every write
 * re-reads the card and the assignment under locks, and a decision made against a stale list is
 * refused with the server's own sentence.
 *
 * The owner's ruling of 2026-11-24 shapes this file, and it reverses the one from the same day that
 * gave each status a single exit. Plastic with a future - in stock, a visitor's pass, or a card a
 * student is wearing - offers all four of Lost, Retire, Disable and Void. The three statuses that
 * have been closed have one way back each: a lost card is Recovered and a disabled or voided card is
 * Re-instated, both onto the shelf, and `retired` is the only status with no button at all. Pressed on
 * a card somebody is holding, three of the four end the credential as a retirement in the same write;
 * `disable` is the one that does not, which is why the row it leaves live is still the ledger's to end.
 *
 * The words are the office's own (ruling of 2026-11-23): the register says *In stock / Unassigned*
 * and *Active / Assigned*, which is the same fact told twice because a card is plastic and a
 * credential is a relationship, and the screen names them both rather than the column.
 */

export type RfidCardFilter = {
  readonly page: number;
  readonly uid?: string;
  readonly stockStatus?: RfidCardStockStatus | '';
};

export type RfidAssignmentFilter = {
  readonly page: number;
  readonly status?: RfidAssignmentStatus | '';
  readonly search?: string;
};

/** The one set of words for a stock status, so the dropdown and the row never disagree. */
const STOCK_LABELS: Record<RfidCardStockStatus, string> = {
  in_stock: 'In stock / Unassigned',
  visitor_pass: "Visitor's pass",
  assigned: 'Active / Assigned',
  disabled: 'Disabled',
  lost: 'Lost',
  retired: 'Retired',
  voided: 'Voided',
};

export function stockStatusLabel(stockStatus: RfidCardStockStatus): string {
  return STOCK_LABELS[stockStatus];
}

/** Follows the shared vocabulary in its own order, so a new status appears without an edit here. */
export const RFID_STOCK_FILTERS: readonly {
  readonly value: RfidCardStockStatus | '';
  readonly label: string;
}[] = [
  { value: '', label: 'Any stock status' },
  ...RFID_CARD_STOCK_STATUSES.map((value) => ({ value, label: STOCK_LABELS[value] })),
];

export const RFID_ASSIGNMENT_FILTERS: readonly {
  readonly value: RfidAssignmentStatus | '';
  readonly label: string;
}[] = [
  { value: '', label: 'Any assignment' },
  { value: 'assigned', label: 'Live' },
  { value: 'replaced', label: 'Replaced' },
  { value: 'retired', label: 'Retired' },
  { value: 'lost', label: 'Lost' },
];

/** The page size is fixed at the API's default; both lists paginate rather than scroll. */
export function buildRfidCardQuery(filter: RfidCardFilter): string {
  const params = new URLSearchParams({ page: String(filter.page), perPage: '20' });

  const uid = filter.uid?.trim();
  if (uid) params.set('uid', uid);
  if (filter.stockStatus) params.set('stockStatus', filter.stockStatus);

  return params.toString();
}

export function buildRfidAssignmentQuery(filter: RfidAssignmentFilter): string {
  const params = new URLSearchParams({ page: String(filter.page), perPage: '20' });

  if (filter.status) params.set('status', filter.status);

  const search = filter.search?.trim();
  if (search) params.set('search', search);

  return params.toString();
}

export type RfidCardAction = {
  readonly kind: 'lost' | 'retire' | 'disable' | 'void' | 'recover' | 'reinstate';
  readonly label: string;
  readonly tone: 'success' | 'warning' | 'danger';
  /** Read before the click that commits: each of these either moves the plastic or closes a credential. */
  readonly consequence: string;
  readonly completion: string;
};

const RETIRE_CARD: RfidCardAction = {
  kind: 'retire',
  label: 'Retire',
  tone: 'warning',
  consequence:
    'The card leaves stock for good, and its UID can never be registered again. This cannot be undone. A student holding it has their credential ended as retired.',
  completion: 'Card retired',
};

const VOID_CARD: RfidCardAction = {
  kind: 'void',
  label: 'Void',
  tone: 'danger',
  consequence:
    'The card is written off and its UID cannot be registered as new plastic. A student holding it has their credential ended as retired. Re-instate puts the card back on the shelf.',
  completion: 'Card voided',
};

const DISABLE_CARD: RfidCardAction = {
  kind: 'disable',
  label: 'Disable',
  tone: 'warning',
  consequence:
    'The card stops working. A student holding it keeps the credential: Disable ends nothing, and the live row it leaves behind belongs to the ledger, in the list below.',
  completion: 'Card disabled',
};

const LOST_CARD: RfidCardAction = {
  kind: 'lost',
  label: 'Lost',
  tone: 'danger',
  consequence:
    'The card is reported missing and stops being usable. A student holding it has their credential ended as retired. Plastic that turns up is recovered onto the shelf, not handed back.',
  completion: 'Card marked lost',
};

const REINSTATE_CARD: RfidCardAction = {
  kind: 'reinstate',
  label: 'Re-instate',
  tone: 'success',
  consequence:
    'The card goes back on the shelf as in stock, ready for a student again. A credential still live on it ends as retired rather than going back to the holder who had it.',
  completion: 'Card back in stock',
};

const RECOVER_CARD: RfidCardAction = {
  kind: 'recover',
  label: 'Recover',
  tone: 'success',
  consequence:
    'The plastic goes back on the shelf as in stock, ready to be assigned to a student again. The lost credential stays in the ledger exactly as it ended.',
  completion: 'Card back in stock',
};

/**
 * The four buttons plastic with a future offers (owner's ruling of 2026-11-24), in the order the
 * office's own list gives them. The same four on all three of those statuses is deliberate: the
 * screen no longer asks whether a name is on the card before it offers a way out of it.
 */
const CARD_ACTIONS: readonly RfidCardAction[] = [LOST_CARD, RETIRE_CARD, DISABLE_CARD, VOID_CARD];

/**
 * A status the office has not closed has all four moves. Beyond them each status has one way back -
 * a recovery from missing, a reinstatement from a write-off or a switch-off - and `retired` is the
 * single status with no button, which is what makes it the register's only ending.
 */
export function cardActionsFor(stockStatus: RfidCardStockStatus): readonly RfidCardAction[] {
  if (isRfidCardActionable(stockStatus)) return CARD_ACTIONS;

  switch (stockStatus) {
    case 'lost':
      return [RECOVER_CARD];
    case 'disabled':
    case 'voided':
      return [REINSTATE_CARD];
    default:
      return [];
  }
}

export function cardNoteFor(stockStatus: RfidCardStockStatus): string | null {
  switch (stockStatus) {
    case 'visitor_pass':
      return 'Set aside for the front desk to lend out. A pass is never assigned to a student, and the office can move it the same way it moves spare stock.';
    case 'assigned':
      return 'Worn by a student. The buttons here act on the plastic and on the credential with it: Lost, Retire and Void end the live assignment as retired, and Disable stops the card without ending anything.';
    case 'disabled':
      return 'Switched off by the office. The student is still named on this plastic and their credential is still live - the card simply does not work. Re-instate puts it back on the shelf and ends that credential as a retirement.';
    case 'lost':
      return 'Reported lost, with the credential it held ended as retired. Plastic that turns up can be recovered and put back in stock; the assignment stays in the ledger, and while this row is lost its UID cannot be registered again.';
    case 'retired':
      return 'Retired from the register. The UID can never be registered again, and there is no way back.';
    case 'voided':
      return 'Written off by the office. Its UID cannot be registered as new plastic while it stands voided; Re-instate puts it back on the shelf rather than back in a pocket.';
    default:
      return null;
  }
}

export type RfidAssignmentAction = {
  readonly kind: 'replace' | 'retire' | 'report-lost';
  readonly label: string;
  readonly tone: 'success' | 'warning' | 'danger';
  readonly consequence: string;
  readonly completion: string;
};

const REPLACE: RfidAssignmentAction = {
  kind: 'replace',
  label: 'Replace',
  tone: 'success',
  consequence:
    'The current credential is closed as replaced and its card retired; the new card becomes the live one. The predecessor is kept, not erased.',
  completion: 'Replaced',
};

const RETIRE_ASSIGNMENT: RfidAssignmentAction = {
  kind: 'retire',
  label: 'Retire',
  tone: 'warning',
  consequence:
    'The credential ends and its card is retired with it. A new card can be assigned to the student afterwards.',
  completion: 'Assignment retired',
};

const REPORT_LOST: RfidAssignmentAction = {
  kind: 'report-lost',
  label: 'Report lost',
  tone: 'danger',
  consequence:
    'The credential ends and its card is marked lost. A new card can be assigned to the student afterwards.',
  completion: 'Loss recorded',
};

/** An ended assignment is history: there is no reactivation, and a replacement is a new row. */
export function assignmentActionsFor(
  status: RfidAssignmentStatus,
): readonly RfidAssignmentAction[] {
  return status === 'assigned' ? [REPLACE, RETIRE_ASSIGNMENT, REPORT_LOST] : [];
}

export function assignmentNoteFor(status: RfidAssignmentStatus): string | null {
  switch (status) {
    case 'replaced':
      return 'Superseded by a successor credential. The predecessor is kept as history.';
    case 'retired':
      return 'Ended by the office; the card was retired with it.';
    case 'lost':
      return 'Reported lost; the card was marked lost with it.';
    default:
      return null;
  }
}

/**
 * The one check the screen makes before sending a UID: that there is one. Normalisation and the
 * refusal of a malformed or already-ended UID belong to the server, which answers with its own
 * sentence; guessing at the shape here would only hide that answer.
 */
export function uidError(uid: string): string | null {
  return uid.trim().length === 0 ? 'Enter the UID of the card.' : null;
}

/**
 * The same question asked of the holder: only that a number was typed and looks like one, so the
 * shared sentence the sign-up form gives is what the office reads here too. Whether that number
 * answers to a verified student who holds nothing is decided by the server, under a lock.
 */
export function holderError(studentNumber: string): string | null {
  const value = studentNumber.trim();
  if (value.length === 0) return 'Enter the student number of the holder.';

  return STUDENT_NUMBER_PATTERN.test(value) ? null : STUDENT_NUMBER_MESSAGE;
}
