import {
  campusDirectionLabel,
  campusHolderLabel,
  describeCampusRefusal,
  formatRfidUidForDisplay,
  normalizeRfidUid,
  type CampusDirection,
  type CampusHolderKind,
  type CampusOutcome,
  type CampusRefusal,
} from '@rh-sti/shared';

import { ERROR_CODES, forbidden, unauthorized, unprocessable } from '../../http/errors.js';
import type { Actor } from '../../http/request-context.js';
import { deviceSecretMatches, isDeviceIdShape } from './credentials.js';
import type {
  CampusDevice,
  CampusEventRow,
  CampusHolder,
  CampusRepository,
  TimelineEventRow,
} from './repository.js';
import type { CampusEventListQuery, CampusOwnLogQuery, CampusTimelineQuery } from './schemas.js';

/**
 * The gate: a door that reports a tap, and a screen that shows what came through it.
 *
 * Four rules are worth naming, because each is a decision that could have gone the other way.
 *
 * 1. **A scan has no actor.** The caller is a door, not a person: no token is read, and the credential
 *    is the pair of headers the CLI handed out. Every other surface in this API answers to a signed-in
 *    human, which is why the monitoring feed below is admin-only and this half is not a student route
 *    with the auth stripped - it has no business in that vocabulary at all.
 * 2. **Direction is the door's, never the tap's.** The request cannot propose one and the response only
 *    ever repeats what `campus_devices` says, so a reader bolted to the exit cannot be told - by its own
 *    mis-edited config, or by anybody who gets hold of its key - to report entries.
 * 3. **A refusal is an answer, not an error.** Unknown, lost, switched-off, unassigned and expired cards
 *    all reach 200 with `outcome: "rejected"`, because the gate worked: the ESP32 needs one code path
 *    and a word to beep, and the register needs the row. Only a caller that cannot prove it is a door
 *    gets 401, and only a UID that is not a UID gets 422.
 * 4. **A repeat tap is answered and thrown away.** The debounce window belongs to the door, so the same
 *    card at the two gates is two passages, and the same card twice at one gate in ten seconds is one.
 *    The second tap gets `duplicate` and writes nothing, which is what keeps a card left on a reader
 *    from burying the feed while a genuine refusal still leaves its trace.
 *
 * The time on every event is the server's `transaction_timestamp()`; a reader's clock is not consulted
 * anywhere in this file, and until the firmware picks a time source that is a feature rather than a gap.
 */

export type CampusScanResult = {
  readonly outcome: CampusOutcome;
  readonly refusal: CampusRefusal | null;
  /** What the reader says or shows: a greeting, a goodbye, or one of the six refusal sentences. */
  readonly message: string;
  readonly direction: CampusDirection;
  readonly directionLabel: string;
  readonly occurredAt: Date;
  readonly uidDisplay: string;
  readonly holder: {
    readonly kind: CampusHolderKind;
    readonly name: string;
    readonly number: string | null;
  } | null;
  /** False for the tap the window swallowed: the caller learns nothing was written, and why. */
  readonly recorded: boolean;
};

export type CampusFeedItem = {
  readonly id: string;
  readonly occurredAt: Date;
  readonly direction: CampusDirection;
  readonly directionLabel: string;
  readonly outcome: CampusOutcome;
  readonly refusal: CampusRefusal | null;
  readonly refusalMessage: string | null;
  readonly uidDisplay: string;
  readonly deviceName: string;
  readonly deviceLocation: string | null;
  readonly holderKind: CampusHolderKind | null;
  readonly holderLabel: string | null;
  readonly holderName: string | null;
  readonly studentNumber: string | null;
  readonly host: string | null;
  readonly purpose: string | null;
  readonly hasPhotograph: boolean;
  /** Only a student's own row has a picture to fetch, and this is the id the path is built from. */
  readonly photoStudentId: string | null;
};

export type CampusFeedResult = {
  readonly items: CampusFeedItem[];
  /** The newest tap's time, so a polling screen can tell a quiet minute from a failed refresh. */
  readonly latestAt: Date | null;
};

/**
 * One row of a printed gate log: the feed's row, plus what a sheet needs to stand on its own.
 *
 * `holderId` is what the pages are grouped by - a name search can answer for two learners, and a sheet
 * that printed them as one person's timeline would be a fabrication. `course` and `yearLevel` fill the
 * identity block, and both are null for a visitor and for a card the gate never opened.
 */
export type CampusLogItem = CampusFeedItem & {
  readonly holderId: string | null;
  readonly course: string | null;
  readonly yearLevel: string | null;
};

export type CampusTimelineResult = {
  readonly items: CampusLogItem[];
  /** True when the ceiling cut the log short, which the sheet and the screen both say out loud. */
  readonly truncated: boolean;
};

export type CampusService = {
  scan(
    deviceId: string | undefined,
    deviceKey: string | undefined,
    uid: string,
  ): Promise<CampusScanResult>;
  feed(actor: Actor, query: CampusEventListQuery): Promise<CampusFeedResult>;
  timeline(actor: Actor, query: CampusTimelineQuery): Promise<CampusTimelineResult>;
  myLog(actor: Actor, query: CampusOwnLogQuery): Promise<CampusTimelineResult>;
};

/** The one normaliser, applied at the same boundary the office's register uses. */
function canonicalUid(raw: string): string {
  const result = normalizeRfidUid(raw);
  if (!result.ok) {
    throw unprocessable('The card UID needs to be corrected.', [
      { path: 'uid', message: result.message },
    ]);
  }
  return result.uid;
}

/**
 * One sentence for an accepted passage.
 *
 * It names the person, because that is what the reader's screen and the office's speaker are for, and
 * the two doors get different words because walking in and walking out are different facts about the
 * same student. Refusals never come through here: they get the shared sentence, which says nothing about
 * the card's owner - the reader is in the corridor, and the person holding the plastic may not be the
 * one its row names.
 */
function scanMessage(direction: CampusDirection, holder: CampusHolder): string {
  if (holder.kind === 'visitor') {
    return direction === 'in' ? `Visitor in: ${holder.name}.` : `Visitor out: ${holder.name}.`;
  }
  return direction === 'in' ? `Welcome, ${holder.name}.` : `Goodbye, ${holder.name}.`;
}

export function createCampusService(deps: { repository: CampusRepository }): CampusService {
  const { repository } = deps;

  /**
   * The device's own credential check, in the order that costs least.
   *
   * A header that is not a uuid never reaches a query - that is a typo in a firmware file, and letting it
   * hit a `uuid` column would answer it with a driver error and a 500. Both refusals are the same code
   * and the same sentence: "no such device" and "wrong key" together tell an attacker which half to
   * guess at, and the office that pasted a stale key learns the detail from the server log.
   */
  async function authenticate(
    deviceId: string | undefined,
    deviceKey: string | undefined,
  ): Promise<CampusDevice> {
    const notRegistered = () =>
      unauthorized(
        ERROR_CODES.campusDeviceUnauthorized,
        'This reader is not registered, or its key is not the one on file.',
      );

    if (!isDeviceIdShape(deviceId) || !deviceKey) throw notRegistered();

    const device = await repository.findDevice(deviceId);
    if (!device || !deviceSecretMatches(deviceKey, device.secretDigest)) throw notRegistered();

    return device;
  }

  async function scan(
    deviceId: string | undefined,
    deviceKey: string | undefined,
    rawUid: string,
  ): Promise<CampusScanResult> {
    // The credential is checked before the UID is parsed: an unauthenticated caller does not get to
    // learn whether the string it sent is a card number, and a registered door meets the same 422 the
    // office's register gives for the same mistyped digits.
    const device = await authenticate(deviceId, deviceKey);
    const uid = canonicalUid(rawUid);

    const outcome = await repository.recordScan({ device, uid });

    if (outcome.kind === 'duplicate') {
      return {
        outcome: 'rejected',
        refusal: 'duplicate',
        message: describeCampusRefusal('duplicate'),
        direction: device.direction,
        directionLabel: campusDirectionLabel(device.direction),
        // The earlier tap's time, which is the passage this one repeats - not a fresh timestamp for a
        // row that was deliberately never written.
        occurredAt: outcome.previousOccurredAt,
        uidDisplay: formatRfidUidForDisplay(uid),
        holder: null,
        recorded: false,
      };
    }

    const { event } = outcome;
    const refusal = event.refusal;
    const message =
      refusal !== null
        ? describeCampusRefusal(refusal)
        : event.holder
          ? scanMessage(event.direction, event.holder)
          : 'Recorded.';

    return {
      outcome: event.outcome,
      refusal,
      message,
      direction: event.direction,
      directionLabel: campusDirectionLabel(event.direction),
      occurredAt: event.occurredAt,
      uidDisplay: formatRfidUidForDisplay(event.uidNormalized),
      holder: event.holder
        ? { kind: event.holder.kind, name: event.holder.name, number: event.holder.number }
        : null,
      recorded: true,
    };
  }

  async function feed(actor: Actor, query: CampusEventListQuery): Promise<CampusFeedResult> {
    // The rail's route states the role and the service repeats it, as every other office surface does:
    // this feed is a wall of student names, and the only thing standing between that and a browser with
    // a student's token is a check nobody has to remember to add.
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can watch the gates.');
    }

    const rows = await repository.recentEvents({
      direction: query.direction,
      outcome: query.outcome,
      holderKind: query.holderKind,
      limit: query.limit,
    });

    const items = rows.map(toFeedItem);

    return { items, latestAt: items[0]?.occurredAt ?? null };
  }

  /**
   * The gate log: one query, every passage it names, newest first.
   *
   * Three decisions live here rather than in the SQL.
   *
   * The role check is the feed's, repeated: a printed log is the same wall of names with a paper trail,
   * and the surface that hands it to someone is the one that has to know they are the office.
   *
   * The UID branch is offered only when the whole query normalises. A name is not a badly typed card
   * number, so this read never answers the gate's 422 about hex digits; and because a plain number can be
   * both a student number and a legal UID, the branches are joined with OR rather than chosen between, so
   * "1023" finds the learner numbered 1023 *and* the card whose last bytes are those.
   *
   * The two date boxes are read as the office's own days: `from` at its midnight, `to` at the midnight
   * after it. The screen prints every row in the server's local time, so a day filter that cut at UTC
   * would drop the first hours of the day the office just asked for, and the sheet it prints with them.
   */
  async function timeline(actor: Actor, query: CampusTimelineQuery): Promise<CampusTimelineResult> {
    if (actor.role !== 'admin') {
      throw forbidden('Only the office can read the gate log.');
    }

    const card = normalizeRfidUid(query.q);

    const result = await repository.timeline({
      uid: card.ok ? card.uid : null,
      term: query.q,
      since: query.from === undefined ? undefined : dayStart(query.from),
      until: query.to === undefined ? undefined : dayEnd(query.to),
      limit: query.limit,
    });

    return { items: result.events.map(toLogItem), truncated: result.truncated };
  }

  /**
   * The student's own log: their passages, newest first, with no way to ask for anybody else's.
   *
   * Two checks, and the second is the reason this read exists as its own route. `role === 'student'` is the
   * rail's rule repeated for the API, so an office token at the learner's URL and a learner token at the
   * office's URL are each refused by the surface they do not belong to. The subject then comes from the
   * token's resolved roster row and never from the request, which is why the schema above has no `q` and no
   * `studentId`: a read whose subject arrives as a query parameter is a read somebody can widen.
   *
   * An account with no roster row behind it is refused rather than answered with an unscoped query.
   * `requireActor` fails closed on the same fact one layer out, and the sentence is deliberately the same
   * one, because it is the same fact - there is no log of this login's passages until there is a student
   * for the passages to belong to.
   *
   * The window is the office's window read the same way round, and the refusals ride along because they are
   * the rows a learner has a private reason to print: my card did not open the door, and here is when the
   * gate said so.
   */
  async function myLog(actor: Actor, query: CampusOwnLogQuery): Promise<CampusTimelineResult> {
    if (actor.role !== 'student') {
      throw forbidden('Only the person named can read this gate log.');
    }

    const studentId = actor.studentId;
    if (studentId === null) {
      throw forbidden('This login is not linked to a student record yet.');
    }

    const result = await repository.ownLog({
      studentId,
      since: query.from === undefined ? undefined : dayStart(query.from),
      until: query.to === undefined ? undefined : dayEnd(query.to),
      limit: query.limit,
    });

    return { items: result.events.map(toLogItem), truncated: result.truncated };
  }

  return { scan, feed, timeline, myLog };
}

/** Local midnight on the day the box names. */
function dayStart(value: string): Date {
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];

  return new Date(year, month - 1, day);
}

/** The midnight *after* the day the box names, so the last day counted is included whole. */
function dayEnd(value: string): Date {
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];

  return new Date(year, month - 1, day + 1);
}

function toFeedItem(row: CampusEventRow): CampusFeedItem {
  const holder = row.holder;

  return {
    id: row.id,
    occurredAt: row.occurredAt,
    direction: row.direction,
    directionLabel: campusDirectionLabel(row.direction),
    outcome: row.outcome,
    refusal: row.refusal,
    refusalMessage: row.refusal === null ? null : describeCampusRefusal(row.refusal),
    uidDisplay: formatRfidUidForDisplay(row.uidNormalized),
    deviceName: row.deviceName,
    deviceLocation: row.deviceLocation,
    holderKind: holder?.kind ?? null,
    holderLabel: holder ? campusHolderLabel(holder.kind) : null,
    holderName: holder?.name ?? null,
    studentNumber: holder?.kind === 'student' ? holder.number : null,
    host: holder?.host ?? null,
    purpose: holder?.purpose ?? null,
    hasPhotograph: holder?.hasPhotograph ?? false,
    photoStudentId: holder?.kind === 'student' && holder.hasPhotograph ? holder.id : null,
  };
}

/**
 * The feed's row, plus the three columns a sheet needs when it is no longer on the wall.
 *
 * A monitor answers "who is here" and needs none of these; a printed log has to say whose it is, and the
 * class is how the office recognises two learners with the same surname.
 */
function toLogItem(row: TimelineEventRow): CampusLogItem {
  return {
    ...toFeedItem(row),
    holderId: row.holder?.id ?? null,
    course: row.course,
    yearLevel: row.yearLevel,
  };
}
