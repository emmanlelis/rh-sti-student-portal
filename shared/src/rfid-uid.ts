/**
 * RFID UID normalisation.
 *
 * Cards reach the system three ways (requirements section 12): typed by an admin,
 * pasted from a supplier list, or produced by a scanner acting as a keyboard.
 * Each may present the same physical identifier differently:
 *
 *   04:a8:91:23   04-A8-91-23   RFID-04-A8-91-23   04A89123   04a89123
 *
 * Uniqueness rules (sections 9, 10, 23) are only meaningful if every ingest path
 * collapses to one canonical form, so this module is the single place that decides
 * what "the same UID" means. Both the search lookup and the assignment write go
 * through normalizeRfidUid().
 */

/** Physical UIDs are 2-20 bytes; bounds catch truncated pastes without assuming a card type. */
export const MIN_UID_HEX_LENGTH = 4;
export const MAX_UID_HEX_LENGTH = 40;

const SEPARATORS = /[:.\-\s]/g;
const HEX_ONLY = /^[0-9A-F]+$/;
const OPTIONAL_PREFIX = /^(rfid|uid|card)[-_]?/i;

export type NormalizedRfidUid =
  | { readonly ok: true; readonly uid: string; readonly raw: string }
  | {
      readonly ok: false;
      readonly reason: RfidUidErrorReason;
      readonly raw: string;
      readonly message: string;
    };

export type RfidUidErrorReason = 'empty' | 'invalid_characters' | 'too_short' | 'too_long';

export function normalizeRfidUid(input: string | null | undefined): NormalizedRfidUid {
  const raw = (input ?? '').trim();

  if (raw === '') {
    return { ok: false, reason: 'empty', raw, message: 'RFID UID is required.' };
  }

  // Prefix and separators are stripped first: a labelled value such as
  // "RFID-04-A8-91-23" is legitimate input even though "rfid" is not hexadecimal.
  const stripped = raw.replace(OPTIONAL_PREFIX, '').replace(SEPARATORS, '').toUpperCase();

  if (stripped === '' || !HEX_ONLY.test(stripped)) {
    return {
      ok: false,
      reason: 'invalid_characters',
      raw,
      message: 'RFID UID may only contain hexadecimal digits and - : . separators.',
    };
  }

  if (stripped.length < MIN_UID_HEX_LENGTH) {
    return {
      ok: false,
      reason: 'too_short',
      raw,
      message: `RFID UID is too short (minimum ${MIN_UID_HEX_LENGTH} hexadecimal digits).`,
    };
  }

  if (stripped.length > MAX_UID_HEX_LENGTH) {
    return {
      ok: false,
      reason: 'too_long',
      raw,
      message: `RFID UID is too long (maximum ${MAX_UID_HEX_LENGTH} hexadecimal digits).`,
    };
  }

  return { ok: true, uid: stripped, raw };
}

/** Byte-paired rendering for operator-facing screens; never used as a storage key. */
export function formatRfidUidForDisplay(uid: string, separator = '-'): string {
  const canonical = uid.replace(SEPARATORS, '').toUpperCase();
  if (canonical.length % 2 !== 0) return canonical;
  return (canonical.match(/.{2}/g) ?? []).join(separator);
}

/**
 * Single state label for search results (requirements section 10). The assignment row and the card
 * inventory row are separate facts, so the derived label considers both: the assignment, when there
 * is one, is the statement about the student and wins; otherwise the card's own stock status speaks.
 * The vocabulary is the one the two CHECK constraints list.
 *
 * `DISABLED` joined it on 2026-11-23, and it is a different thing from the word this function used to
 * carry by mistake: `active`, `disabled` and `deactivated` once appeared here as statuses no row could
 * hold, and were deleted. This `disabled` is a real `rfid_cards.stock_status` - a card a student is
 * still named on, switched off - so it is a state of the plastic, not a state of the account.
 */
export type RfidDisplayState =
  | 'ACTIVE'
  | 'DISABLED'
  | 'UNASSIGNED'
  | 'VISITOR_PASS'
  | 'LOST'
  | 'REPLACED'
  | 'RETIRED'
  | 'VOIDED';

export function deriveRfidDisplayState(input: {
  assignmentStatus?: string | null;
  stockStatus?: string | null;
}): RfidDisplayState {
  const assignment = input.assignmentStatus ?? null;
  if (assignment === 'assigned') return 'ACTIVE';
  if (assignment === 'lost') return 'LOST';
  if (assignment === 'replaced') return 'REPLACED';
  if (assignment === 'retired') return 'RETIRED';

  const stock = input.stockStatus ?? null;
  if (stock === 'assigned') return 'ACTIVE';
  // Switched off rather than gone: the student is still named on it, and the office can switch it
  // back. Saying `ACTIVE` here would hide the one fact the office acted to record.
  if (stock === 'disabled') return 'DISABLED';
  // A pass is not an unassigned card: the register knows what the plastic is for even while nobody
  // holds it, and a shelf of visitor passes drawn as `UNASSIGNED` would be the office lying to
  // itself about stock it cannot hand to a student.
  if (stock === 'visitor_pass') return 'VISITOR_PASS';
  if (stock === 'lost') return 'LOST';
  if (stock === 'retired') return 'RETIRED';
  if (stock === 'voided') return 'VOIDED';
  return 'UNASSIGNED';
}
