import { randomUUID } from 'node:crypto';

import {
  campusRefusalForStockStatus,
  classifyVisitorWindow,
  type CampusDirection,
  type VisitorIdType,
  type VisitorPassStatus,
} from '@rh-sti/shared';

import { hashDeviceSecret } from '../../src/modules/campus/credentials.js';
import type {
  CampusDevice,
  CampusDeviceState,
  CampusEventRow,
  CampusHolder,
  CampusRepository,
  EventListFilter,
  OwnLogFilter,
  ScanInput,
  ScanOutcome,
  TimelineFilter,
  TimelineResult,
} from '../../src/modules/campus/repository.js';
import type { FakeAuthRepository } from './fake-auth-repository.js';
import type { FakeRfidRepository } from './fake-rfid-repository.js';

/**
 * A visitor pass, in the shape the gate reads.
 *
 * The first ten fields are what a tap is decided on and displayed from, because a fixture that has to
 * invent a passport number to test a gate is a fixture nobody writes. `status` and `closedAt` travel
 * together the way the database makes them travel: `closePass` is the only way a fake pass ends.
 *
 * The optional fields are the book's own columns, which is why they are on this type at all: the desk
 * writes into the same array the gate reads, so a custody test and a tap test see one row. They are
 * absent on a pass opened straight through `issuePass`, which is the fake's version of a visit the book
 * wrote before it kept the document.
 */
export type FakeVisitorPass = {
  readonly id: string;
  readonly fullName: string;
  readonly host: string;
  readonly purpose: string;
  readonly rfidCardId: string;
  readonly validFrom: Date;
  readonly validUntil: Date;
  readonly status: VisitorPassStatus;
  readonly closedAt: Date | null;
  readonly issuedByName?: string | null;
  readonly closedByName?: string | null;
  readonly presentedIdType?: VisitorIdType | null;
  readonly presentedIdNumber?: string | null;
  readonly idReturnedAt?: Date | null;
  readonly idReturnedByName?: string | null;
};

export type FakeDeviceSeed = {
  readonly direction: CampusDirection;
  readonly name?: string;
  readonly location?: string | null;
  readonly dedupeSeconds?: number;
  /** The plaintext key; the fake stores only its digest, exactly as the register does. */
  readonly secret?: string;
};

/**
 * The gate in memory, answering with the same outcomes the SQL repository gives.
 *
 * The card is read from the RFID fake rather than a list of its own, so a test that tags a student
 * through the office's routes has already put that card in the gate's path: one register, two readers
 * of it. The resolution order - including the `visitor_pass` exemption and the expired-pass probe -
 * restates `resolve` in the repository decision for decision.
 *
 * What it cannot model is the transaction: no lock, no `transaction_timestamp()`, and a debounce
 * measured on `Date.now()` rather than the server's clock. Those belong to the PostgreSQL suite. The
 * window is keyed on `(deviceId, uid)` through a tap log of its own for the same reason the SQL probe
 * reads `campus_events.device_id` - the shared event row carries the door's name for the screen, not
 * its id.
 *
 * A heartbeat is kept one row per door because the table's primary key makes it so, and beaten on
 * `Date.now()` because no in-memory value can be the database's clock. The rule that makes the beat
 * trustworthy - `clock_timestamp()` taken at the statement, then the `GREATEST` merge that refuses to
 * move `last_seen_at` backwards - is a property of the upsert, so it is the PostgreSQL suite that
 * proves it.
 */
export class FakeCampusRepository implements CampusRepository {
  readonly devices: CampusDevice[] = [];
  readonly events: CampusEventRow[] = [];
  readonly visitors: FakeVisitorPass[] = [];
  /** One entry per reader that has beaten, keyed the way `campus_device_heartbeats.device_id` keys it. */
  readonly heartbeats = new Map<string, Date>();

  private readonly taps: { deviceId: string; uid: string; occurredAt: Date }[] = [];

  constructor(
    private readonly rfid: FakeRfidRepository,
    private readonly auth: FakeAuthRepository,
  ) {}

  /** Registers a door the way the CLI does: the caller keeps the plaintext, the table keeps the digest. */
  addDevice(seed: FakeDeviceSeed): { device: CampusDevice; secret: string } {
    const secret = seed.secret ?? randomUUID();

    const device: CampusDevice = {
      id: randomUUID(),
      name: seed.name ?? (seed.direction === 'in' ? 'Main Entrance' : 'Main Exit'),
      location: seed.location ?? null,
      direction: seed.direction,
      secretDigest: hashDeviceSecret(secret),
      dedupeSeconds: seed.dedupeSeconds ?? 10,
    };

    this.devices.push(device);
    return { device, secret };
  }

  /** Every pass the fake opens is open: `closePass` is the only way one ends, as the guard makes it. */
  issuePass(
    pass: Omit<FakeVisitorPass, 'id' | 'status' | 'closedAt'> & { id?: string },
  ): FakeVisitorPass {
    const row: FakeVisitorPass = {
      ...pass,
      id: pass.id ?? randomUUID(),
      status: 'active',
      closedAt: null,
    };
    this.visitors.push(row);
    return row;
  }

  /**
   * The desk hands a pass back or cancels it. The state and the moment go on the row together, because
   * `visitors_state_pairing` refuses a closed pass without one and a test that pinned the pairing by
   * hand would not be testing anything.
   */
  closePass(id: string, status: Exclude<VisitorPassStatus, 'active'>): FakeVisitorPass {
    const index = this.visitors.findIndex((pass) => pass.id === id);
    if (index === -1) throw new Error(`No fake visitor pass is numbered ${id}.`);

    const closed: FakeVisitorPass = { ...this.visitors[index]!, status, closedAt: new Date() };
    this.visitors[index] = closed;

    return closed;
  }

  /** Whether the erase would have anything to take out of the book - the same `EXISTS` the list reads. */
  bookedOn(cardId: string): boolean {
    return this.visitors.some((pass) => pass.rfidCardId === cardId);
  }

  /**
   * What the office holding the erasure ticket for one card means for this gate: the passes booked on
   * that plastic and the taps made with it are both the card's own rows, and both go with it.
   *
   * The events are found through the card's uid rather than a `card_id` because the shared in-memory
   * event row carries what the screen displays (the door's name, the plastic) and not the id the SQL
   * table joins on. That is safe only while the caller has not yet removed the card row - the register's
   * `purgeCard` erases its dependants first for exactly this reason.
   *
   * A tap made by an unknown card has no uid in the register to match, so it survives, which is also what
   * the SQL does: `campus_events.card_id` is null on that row and the `WHERE card_id = ?` leaves it alone.
   */
  eraseCard(cardId: string): { visitsErased: number; eventsErased: number } {
    const uid = this.rfid.cards.find((row) => row.id === cardId)?.uidNormalized;

    const keptPasses = this.visitors.filter((pass) => pass.rfidCardId !== cardId);
    const visitsErased = this.visitors.length - keptPasses.length;
    this.visitors.length = 0;
    this.visitors.push(...keptPasses);

    const keptEvents =
      uid === undefined ? this.events : this.events.filter((e) => e.uidNormalized !== uid);
    const eventsErased = this.events.length - keptEvents.length;
    this.events.length = 0;
    this.events.push(...keptEvents);

    return { visitsErased, eventsErased };
  }

  async findDevice(deviceId: string): Promise<CampusDevice | null> {
    return this.devices.find((device) => device.id === deviceId) ?? null;
  }

  /**
   * Files a beat, in the one row per door the primary key guarantees.
   *
   * A beat for a device the fake never registered throws, because the SQL reaches the same state through
   * the foreign key and a fake that accepted it would let a test file a reader that does not exist.
   * The time is `Date.now()`: the merge that stops an out-of-order write moving `last_seen_at` backwards
   * is a property of the statement, not of the value, and belongs to the PostgreSQL suite like the
   * server's clock does.
   */
  async beat(deviceId: string): Promise<void> {
    if (!this.devices.some((device) => device.id === deviceId)) {
      throw new Error(`No fake campus device is numbered ${deviceId}.`);
    }

    this.heartbeats.set(deviceId, new Date());
  }

  /**
   * The readers as the SQL read returns them: every registered door, the never-beaten ones included,
   * and the digest left behind.
   *
   * The order is the SQL's - name, then id - so a test that pins where a door sits in the list writes an
   * assertion the real read keeps. Collation is not a difference worth naming here: the fake compares code
   * points, and every device a test registers is ASCII.
   */
  async listDeviceStatus(): Promise<CampusDeviceState[]> {
    return this.devices
      .slice()
      .sort((a, b) => {
        if (a.name < b.name) return -1;
        if (a.name > b.name) return 1;
        if (a.id < b.id) return -1;
        return a.id > b.id ? 1 : 0;
      })
      .map((device) => ({
        id: device.id,
        name: device.name,
        direction: device.direction,
        location: device.location,
        lastSeenAt: this.heartbeats.get(device.id) ?? null,
      }));
  }

  async recordScan(input: ScanInput): Promise<ScanOutcome> {
    const { device, uid } = input;
    const now = new Date();

    const previous = this.taps
      .filter((tap) => tap.deviceId === device.id && tap.uid === uid)
      .filter((tap) => tap.occurredAt.getTime() > now.getTime() - device.dedupeSeconds * 1000)
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())[0];

    if (previous) return { kind: 'duplicate', previousOccurredAt: previous.occurredAt };

    const card = this.rfid.cards.find((row) => row.uidNormalized === uid);
    const resolution = this.resolve(card?.id, card?.stockStatus);

    const event: CampusEventRow = {
      id: randomUUID(),
      occurredAt: now,
      direction: device.direction,
      outcome: resolution.outcome,
      refusal: resolution.refusal,
      uidNormalized: uid,
      deviceName: device.name,
      deviceLocation: device.location,
      holder: resolution.holder,
    };

    this.events.push(event);
    this.taps.push({ deviceId: device.id, uid, occurredAt: now });

    return { kind: 'recorded', event };
  }

  async recentEvents(filter: EventListFilter): Promise<CampusEventRow[]> {
    return (
      this.events
        .filter((event) => filter.direction === undefined || event.direction === filter.direction)
        .filter((event) => filter.outcome === undefined || event.outcome === filter.outcome)
        .filter(
          (event) => filter.holderKind === undefined || event.holder?.kind === filter.holderKind,
        )
        .slice()
        // The same comparator the SQL uses, including its tiebreak: `id DESC` is not the order the taps
        // arrived in, it is *an* order that does not change between two refreshes a millisecond apart.
        // A polling screen whose two newest rows swap each poll is a screen that looks broken.
        .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || (a.id < b.id ? 1 : -1))
        .slice(0, filter.limit)
    );
  }

  /**
   * The gate log, asked of the same in-memory ledger the wall reads.
   *
   * The three search branches are the SQL's OR group in the same order and with the same indifference to
   * case: the card as it was filed, the number, the name. It matches on the holder the tap resolved to
   * rather than by re-joining `students`, because the event row already carries what the join would find
   * - and a test that renames a student between two taps is testing the ledger's snapshot, which the SQL
   * deliberately does not do here.
   *
   * `course` and `yearLevel` are the one place the fake reaches the roster for, since the printed sheet
   * names a class and the roster is where a class lives.
   */
  async timeline(filter: TimelineFilter): Promise<TimelineResult> {
    const term = filter.term.toLocaleLowerCase();
    const since = filter.since?.getTime() ?? Number.NEGATIVE_INFINITY;
    const until = filter.until?.getTime() ?? Number.POSITIVE_INFINITY;

    const matched = this.events
      .filter((event) => {
        const holder = event.holder;
        if (filter.uid !== null && event.uidNormalized === filter.uid) return true;
        if ((holder?.number ?? '').toLocaleLowerCase().includes(term)) return true;
        return (holder?.name ?? '').toLocaleLowerCase().includes(term);
      })
      .filter((event) => {
        const at = event.occurredAt.getTime();
        return at >= since && at < until;
      })
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || (a.id < b.id ? 1 : -1));

    const events = matched.slice(0, filter.limit).map((event) => {
      const student =
        event.holder?.kind === 'student'
          ? this.auth.students.find((row) => row.id === event.holder?.id)
          : undefined;

      return { ...event, course: student?.course ?? null, yearLevel: student?.yearLevel ?? null };
    });

    return { events, truncated: matched.length > filter.limit };
  }

  /**
   * The student's own log, with the same two doors the SQL opens and no third.
   *
   * The first is the holder the tap was filed against, which is the only door that can be true for an
   * accepted tap. The second is the plastic: the assignment of this card that was the newest one already
   * begun at the instant of the tap. That branch is what makes a refusal visible to the person it happened
   * to - `resolve` files a refused tap with no holder, exactly as `rejected()` nulls `student_id` in the
   * register, so the row is reachable only through the card it was refused for.
   *
   * Two exclusions follow from the shape rather than from a filter. A card that was handed to someone
   * *after* this tap does not answer for it, which is why the newest-begun rule needs the inner test at
   * all: without it a replacement's owner would read the previous holder's refusals. An unknown card
   * belongs to nobody, and here as in the SQL it is simply absent from the register, so its uid matches no
   * assignment and the row falls outside both doors.
   *
   * The third is the retirement the SQL excludes, read off the card as the register writes it: plastic
   * handed back to the office is tapped by somebody at the desk, not by the learner who returned it, so a
   * refusal after the card's `retiredAt` names no student. A *lost* card keeps its attribution - the office
   * still has the plastic but never stamped a retirement on it - and the refusal is about that learner's
   * card, which is the sentence they are reading the log for.
   *
   * `course` and `yearLevel` come from the holder and not from the subject being asked about, because the
   * SQL reads them through the same left join the office sheet uses - which is empty on a refused row.
   */
  async ownLog(filter: OwnLogFilter): Promise<TimelineResult> {
    const since = filter.since?.getTime() ?? Number.NEGATIVE_INFINITY;
    const until = filter.until?.getTime() ?? Number.POSITIVE_INFINITY;

    const matched = this.events
      .filter((event) => {
        if (event.holder?.kind === 'student' && event.holder.id === filter.studentId) return true;

        const card = this.rfid.cards.find((row) => row.uidNormalized === event.uidNormalized);
        if (card === undefined) return false;

        const at = event.occurredAt.getTime();

        // The SQL's third condition on the card rather than on the assignment, and for the register's
        // own reason: `retiredAt` is stamped when plastic comes back to the office, and left null by a
        // loss, so a refused tap on the learner's own lost card still belongs to their day.
        if ((card.retiredAt?.getTime() ?? Number.POSITIVE_INFINITY) <= at) return false;

        return this.rfid.assignments.some((held) => {
          if (held.rfidCardId !== card.id || held.studentId !== filter.studentId) return false;
          if (held.assignedAt.getTime() > at) return false;

          return !this.rfid.assignments.some(
            (later) =>
              later.rfidCardId === held.rfidCardId &&
              later.assignedAt.getTime() > held.assignedAt.getTime() &&
              later.assignedAt.getTime() <= at,
          );
        });
      })
      .filter((event) => {
        const at = event.occurredAt.getTime();
        return at >= since && at < until;
      })
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || (a.id < b.id ? 1 : -1));

    const events = matched.slice(0, filter.limit).map((event) => {
      const student =
        event.holder?.kind === 'student'
          ? this.auth.students.find((row) => row.id === event.holder?.id)
          : undefined;

      return { ...event, course: student?.course ?? null, yearLevel: student?.yearLevel ?? null };
    });

    return { events, truncated: matched.length > filter.limit };
  }

  /**
   * Whose card this is, if it is anyone's.
   *
   * `visitor_pass` is the one status the shared helper does not name - at the register it is shelf
   * plastic, at the gate the front desk's pass - and an `assigned` card whose student row is gone asks
   * the same question of `visitors`. A live student wins over a pass on the same plastic.
   *
   * The newest pass for the card is the one answered for, and it opens the gate only when it is both
   * un-closed and inside its window - the same three refusals, in the same order, as the SQL read.
   */
  private resolve(
    cardId: string | undefined,
    stockStatus: string | undefined,
  ): {
    outcome: CampusEventRow['outcome'];
    refusal: CampusEventRow['refusal'];
    holder: CampusHolder | null;
  } {
    if (cardId === undefined || stockStatus === undefined) {
      return { outcome: 'rejected', refusal: 'unknown_card', holder: null };
    }

    const gate = campusRefusalForStockStatus(stockStatus);
    if (gate === 'card_lost') return { outcome: 'rejected', refusal: 'card_lost', holder: null };
    if (gate !== null && stockStatus !== 'visitor_pass') {
      return { outcome: 'rejected', refusal: 'card_inactive', holder: null };
    }

    if (stockStatus === 'assigned') {
      const assignment = this.rfid.assignments.find(
        (row) => row.rfidCardId === cardId && row.status === 'assigned',
      );
      const student = assignment
        ? this.auth.students.find((row) => row.id === assignment.studentId)
        : undefined;

      if (student) return { outcome: 'accepted', refusal: null, holder: asStudent(student) };
    }

    const now = Date.now();
    const [pass] = this.visitors
      .filter((row) => row.rfidCardId === cardId)
      .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime());

    if (pass) {
      const window = classifyVisitorWindow(now, {
        fromMs: pass.validFrom.getTime(),
        untilMs: pass.validUntil.getTime(),
      });

      if (pass.status === 'active' && window === 'current') {
        return { outcome: 'accepted', refusal: null, holder: asVisitor(pass) };
      }
      if (pass.status !== 'active') {
        return { outcome: 'rejected', refusal: 'pass_closed', holder: null };
      }
      if (window === 'lapsed')
        return { outcome: 'rejected', refusal: 'pass_expired', holder: null };
    }

    return { outcome: 'rejected', refusal: 'no_holder', holder: null };
  }
}

function asStudent(student: FakeAuthRepository['students'][number]): CampusHolder {
  return {
    kind: 'student',
    id: student.id,
    name: [student.firstName, student.middleName, student.lastName].filter(Boolean).join(' '),
    number: student.studentNumber,
    hasPhotograph: student.profilePhoto !== null,
    host: null,
    purpose: null,
  };
}

function asVisitor(pass: FakeVisitorPass): CampusHolder {
  return {
    kind: 'visitor',
    id: pass.id,
    name: pass.fullName,
    number: null,
    hasPhotograph: false,
    host: pass.host,
    purpose: pass.purpose,
  };
}
