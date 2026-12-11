import type { Knex } from 'knex';

import {
  campusRefusalForStockStatus,
  type CampusDirection,
  type CampusHolderKind,
  type CampusOutcome,
  type CampusRefusal,
  type RfidCardStockStatus,
  type VisitorPassStatus,
  type VisitorWindowState,
} from '@rh-sti/shared';

/**
 * The gate's data layer: one read of the device, one transaction per tap, one append - and one
 * disposable row per beat, which is the only write in this file that a later write is allowed to erase.
 *
 * A scan runs inside a single transaction, and that is the whole design. The answer the reader gets and
 * the row the monitor shows must describe the same card: a tap resolved against plastic the office
 * retired a millisecond earlier is not a slightly stale feed entry, it is a stranger walking in on a
 * credential the register says was closed. So the card, its live assignment and the visitor pass behind
 * it are read under a lock, and the event is written into that same transaction with
 * `transaction_timestamp()` as its time.
 *
 * The one lock is `FOR SHARE` on `rfid_cards` - the row whose status decides the answer. The register's
 * writers take `FOR UPDATE` on it through the ruled ladder (card, then student), so a scan queues
 * behind a retirement instead of racing it, and two doors scanning two different cards never queue at
 * all. Nothing here writes to `rfid_cards` or `rfid_assignments`: the gate reads the register and
 * appends to its own ledger, which is what keeps this module out of the RFID workflow.
 *
 * The debounce probe needs no lock of its own. It is keyed on `(device_id, uid_normalized)`, and one
 * reader is a single-threaded board that answers one tap at a time, so the only way to write the same
 * pair twice at once is two rows in `campus_devices` for one door - which the CLI, not a request, makes.
 *
 * Refusal words come from the shared vocabulary and never from a local string:
 * `campusRefusalForStockStatus` is the single place that decides which plastic opens a gate, so the
 * register and the gate cannot drift apart about what `disabled` means.
 */

export type CampusDevice = {
  readonly id: string;
  readonly name: string;
  readonly location: string | null;
  readonly direction: CampusDirection;
  /** The SHA-256 of the key, and the closest thing to a secret any read of this table can reach. */
  readonly secretDigest: string;
  readonly dedupeSeconds: number;
};

/** The holder an accepted tap names: who they are, and what the screen has to draw. */
export type CampusHolder = {
  readonly kind: CampusHolderKind;
  readonly id: string;
  readonly name: string;
  /** A student number for a learner; a visitor is not numbered. */
  readonly number: string | null;
  readonly hasPhotograph: boolean;
  /** Who a visitor came to see, and why - the two facts a desk monitor is read for. */
  readonly host: string | null;
  readonly purpose: string | null;
};

/** One event as the feed reads it: the ledger row plus the name behind its foreign key. */
export type CampusEventRow = {
  readonly id: string;
  readonly occurredAt: Date;
  readonly direction: CampusDirection;
  readonly outcome: CampusOutcome;
  readonly refusal: CampusRefusal | null;
  readonly uidNormalized: string;
  readonly deviceName: string;
  readonly deviceLocation: string | null;
  readonly holder: CampusHolder | null;
};

export type ScanInput = {
  readonly device: CampusDevice;
  /** Already canonical, because the service runs the one normaliser before asking for anything. */
  readonly uid: string;
};

export type ScanOutcome =
  | { readonly kind: 'recorded'; readonly event: CampusEventRow }
  /**
   * The window's answer, and the only outcome that writes nothing. `previousOccurredAt` is the tap this
   * one repeats, so the reader can say "already recorded" with the time that counts.
   */
  | { readonly kind: 'duplicate'; readonly previousOccurredAt: Date };

export type EventListFilter = {
  readonly direction?: CampusDirection;
  readonly outcome?: CampusOutcome;
  readonly holderKind?: CampusHolderKind;
  readonly limit: number;
};

/**
 * One person's passages: what the free-text search was read as, and the window it runs inside.
 *
 * `uid` is present only when the typed query normalises to a card number at all, so a name never
 * searches the UID column; `term` is always the query, searched as a name and a number. Both dates are
 * already the office's midnights, and `until` is the midnight *after* the last day included.
 */
export type TimelineFilter = {
  readonly uid: string | null;
  readonly term: string;
  readonly since?: Date;
  readonly until?: Date;
  readonly limit: number;
};

/** A log row, plus the one roster fact a printed identity block needs beside the name. */
export type TimelineEventRow = CampusEventRow & {
  readonly course: string | null;
  readonly yearLevel: string | null;
};

export type TimelineResult = {
  readonly events: TimelineEventRow[];
  /** True when the ceiling cut the list short, so the sheet says so instead of implying it is all. */
  readonly truncated: boolean;
};

/**
 * One learner's own passages, and the two things that make this read unlike the office's.
 *
 * There is no term and no UID to match, because there is nothing to find: the subject is the student id
 * the signed-in token resolved to, and it reaches the SQL as a bound value on a column of the ledger, not
 * as text compared against a name. `since` and `until` are the same local midnights the service already
 * builds for the office's window.
 */
export type OwnLogFilter = {
  readonly studentId: string;
  readonly since?: Date;
  readonly until?: Date;
  readonly limit: number;
};

/**
 * One reader as the status panel reads it: the door the office registered, and the last moment the
 * school heard from it.
 *
 * The nullable time is the point of the type. A door that has never beaten once is a fact the office
 * acts on - a board that was not flashed, or cannot reach the API - so the row is returned with
 * `lastSeenAt: null` rather than left out, and the panel prints the word for it. Turning this moment
 * into that word is `classifyCampusDevice` in `@rh-sti/shared`, which the API and a test can both drive
 * from a reference instant; nothing here calls it, because a repository that classified would be a
 * second ruler for one length.
 *
 * The name says `state` and not `status` deliberately: `CampusDeviceStatus` is already the shared
 * classification, and reusing it for the row is how a screen ends up printing "offline" from data that
 * only ever said when it was last seen.
 */
export type CampusDeviceState = {
  readonly id: string;
  readonly name: string;
  readonly direction: CampusDirection;
  readonly location: string | null;
  /** The server's record of the newest beat, or null where the table holds no row for this reader. */
  readonly lastSeenAt: Date | null;
};

export type CampusRepository = {
  findDevice(deviceId: string): Promise<CampusDevice | null>;
  /**
   * Files one beat for one reader. There is no time to pass: the moment is the database's, and the
   * reader's clock is the one clock in this system nobody can set.
   */
  beat(deviceId: string): Promise<void>;
  /** Every registered reader, beaten or not, with the beat the panel classifies. */
  listDeviceStatus(): Promise<CampusDeviceState[]>;
  recordScan(input: ScanInput): Promise<ScanOutcome>;
  recentEvents(filter: EventListFilter): Promise<CampusEventRow[]>;
  timeline(filter: TimelineFilter): Promise<TimelineResult>;
  ownLog(filter: OwnLogFilter): Promise<TimelineResult>;
};

type DeviceDbRow = {
  id: string;
  name: string;
  location: string | null;
  direction: string;
  secret_digest: string;
  dedupe_seconds: number;
};

/**
 * The status read, column for column: four from `campus_devices`, one from the heartbeat row the left
 * join may not find. `secret_digest` is absent here in the same sense the table's own comment states it
 * from - the panel that draws this list is a screen a browser refreshes, and a digest on a beat list
 * would be a device key's hash served to every signed-in office account.
 */
type DeviceStateDbRow = {
  id: string;
  name: string;
  location: string | null;
  direction: string;
  last_seen_at: Date | null;
};

/** The two columns a tap is decided on, and nothing else. */
type CardDbRow = { id: string; stock_status: string };

type AssignmentDbRow = {
  student_id: string;
  student_number: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  profile_photo_key: string | null;
};

/**
 * The desk's booking for a piece of plastic, and the two facts the gate reads off it: whether the office
 * has ended the visit (`status`), and whether the clock is inside its window (`window_state`). Both are
 * classified by `transaction_timestamp()` in the read itself, so the answer and the event row it is
 * written into agree on one moment.
 */
type PassDbRow = {
  id: string;
  full_name: string;
  host: string;
  purpose: string;
  status: VisitorPassStatus;
  window_state: VisitorWindowState;
};

type EventDbRow = {
  id: string;
  occurred_at: Date;
  direction: string;
  outcome: string;
  refusal: string | null;
  uid_normalized: string;
  device_name: string;
  device_location: string | null;
  holder_kind: string | null;
  holder_id: string | null;
  holder_name: string | null;
  holder_number: string | null;
  holder_host: string | null;
  holder_purpose: string | null;
  holder_photo: string | null;
  /** Selected by the gate log only: the roster's class, for the identity block on a printed sheet. */
  holder_course?: string | null;
  holder_year_level?: string | null;
};

/**
 * What `resolve` decided, in the shape the insert needs.
 *
 * A rejected event carries no holder, which is the same rule `campus_events_accepted_has_holder` states
 * from the other side: the write and the constraint describe one decision, and if they ever disagree the
 * transaction fails rather than the monitor lying.
 */
type Resolution = {
  readonly outcome: CampusOutcome;
  readonly refusal: CampusRefusal | null;
  readonly holderKind: CampusHolderKind | null;
  readonly studentId: string | null;
  readonly visitorId: string | null;
  readonly holder: CampusHolder | null;
};

function rejected(refusal: CampusRefusal): Resolution {
  return {
    outcome: 'rejected',
    refusal,
    holderKind: null,
    studentId: null,
    visitorId: null,
    holder: null,
  };
}

function fullName(row: {
  first_name: string;
  middle_name: string | null;
  last_name: string;
}): string {
  return [row.first_name, row.middle_name, row.last_name].filter(Boolean).join(' ');
}

function asStudent(row: AssignmentDbRow): Resolution {
  const holder: CampusHolder = {
    kind: 'student',
    id: row.student_id,
    name: fullName(row),
    number: row.student_number,
    hasPhotograph: row.profile_photo_key !== null,
    host: null,
    purpose: null,
  };

  return {
    outcome: 'accepted',
    refusal: null,
    holderKind: 'student',
    studentId: row.student_id,
    visitorId: null,
    holder,
  };
}

function asVisitor(row: PassDbRow): Resolution {
  const holder: CampusHolder = {
    kind: 'visitor',
    id: row.id,
    name: row.full_name,
    number: null,
    hasPhotograph: false,
    host: row.host,
    purpose: row.purpose,
  };

  return {
    outcome: 'accepted',
    refusal: null,
    holderKind: 'visitor',
    studentId: null,
    visitorId: row.id,
    holder,
  };
}

function toDevice(row: DeviceDbRow): CampusDevice {
  return {
    id: row.id,
    name: row.name,
    location: row.location,
    direction: row.direction as CampusDirection,
    secretDigest: row.secret_digest,
    dedupeSeconds: Number(row.dedupe_seconds),
  };
}

/**
 * A beat read from a `timestamptz` is already an instant, and a missing row is not an instant at all:
 * the null is carried across as itself, because it is the only evidence `never` has.
 */
function toDeviceState(row: DeviceStateDbRow): CampusDeviceState {
  return {
    id: row.id,
    name: row.name,
    direction: row.direction as CampusDirection,
    location: row.location,
    lastSeenAt: row.last_seen_at === null ? null : new Date(row.last_seen_at),
  };
}

function toEvent(row: EventDbRow): CampusEventRow {
  const holder =
    row.holder_kind === null || row.holder_id === null
      ? null
      : {
          kind: row.holder_kind as CampusHolderKind,
          id: row.holder_id,
          name: row.holder_name ?? '',
          number: row.holder_number,
          hasPhotograph: row.holder_photo !== null,
          host: row.holder_host,
          purpose: row.holder_purpose,
        };

  return {
    id: row.id,
    occurredAt: new Date(row.occurred_at),
    direction: row.direction as CampusDirection,
    outcome: row.outcome as CampusOutcome,
    refusal: row.refusal as CampusRefusal,
    uidNormalized: row.uid_normalized,
    deviceName: row.device_name,
    deviceLocation: row.device_location,
    holder,
  };
}

/** The same row the feed would draw, with the class the printed sheet's identity block asks for. */
function toTimelineEvent(row: EventDbRow): TimelineEventRow {
  return {
    ...toEvent(row),
    course: row.holder_course ?? null,
    yearLevel: row.holder_year_level ?? null,
  };
}

/**
 * The feed's one statement.
 *
 * Both holder joins are `LEFT` and the display columns are collapsed into one set, because a feed row is
 * "whoever this names" to the screen rather than two tables the client has to branch over. An event keeps
 * the name it resolved against even when the roster later withdraws it: the ledger is evidence about a
 * moment at a door, not a current view of a student, so nothing here filters on `deleted_at`.
 *
 * `btrim(concat_ws(' ', ...))` and the ordering follow the card ledger's own list, and `id DESC` after
 * `occurred_at DESC` is what makes a page stable when a busy gate answers two taps in one second. The
 * `NULLIF(..., '')` is what makes a visitor row carry a name at all: `concat_ws` skips nulls and returns
 * the empty string when it skips all three, and a student join that reached no row gives exactly that, so
 * a plain `COALESCE` would find a non-null `''` and never ask `visitors.full_name`.
 *
 * The three expressions are `db.raw`, the other columns plain strings, and the split is knex's rather than
 * taste: a string in a select list that contains ` as ` is taken apart and re-quoted as an identifier, so
 * `'COALESCE(a, b) as c'` reaches PostgreSQL as one quoted column name and the query fails with 42P01.
 */
function eventColumns(db: Knex): (string | Knex.Raw)[] {
  return [
    'campus_events.id',
    'campus_events.occurred_at',
    'campus_events.direction',
    'campus_events.outcome',
    'campus_events.refusal',
    'campus_events.uid_normalized',
    'campus_devices.name as device_name',
    'campus_devices.location as device_location',
    'campus_events.holder_kind',
    db.raw('COALESCE(campus_events.student_id, campus_events.visitor_id) as holder_id'),
    db.raw(
      "COALESCE(NULLIF(btrim(concat_ws(' ', students.first_name, students.middle_name, students.last_name)), ''), visitors.full_name) as holder_name",
    ),
    'students.student_number as holder_number',
    'visitors.host as holder_host',
    'visitors.purpose as holder_purpose',
    'students.profile_photo_key as holder_photo',
  ];
}

export function createCampusRepository(db: Knex): CampusRepository {
  async function findDevice(deviceId: string): Promise<CampusDevice | null> {
    const row = await db('campus_devices').where({ id: deviceId }).first<DeviceDbRow | undefined>();

    return row ? toDevice(row) : null;
  }

  /**
   * One beat from one door, written as one statement.
   *
   * The conflict is resolved on `campus_device_heartbeats_pkey` - the primary key the table is built on
   * - which is what makes two rows for one reader unrepresentable rather than merely unlikely. No
   * read-before-write, so no window in which two first-ever beats both decide to insert.
   *
   * Two rules about the moment, and the second is the one a reasonable first attempt gets wrong.
   *
   * - **`clock_timestamp()`, not `transaction_timestamp()`.** The latter is fixed when the transaction
   *   starts, so a beat whose transaction opened early carries a time older than a beat that opened
   *   after it and committed first. `clock_timestamp()` advances with the statement, so the value is
   *   read when the upsert actually runs. Neither function is the reason the column is trustworthy
   *   though - a value taken from the server's clock is what makes an ESP32 with no time source unable
   *   to file itself as seen in 2020 or in 2035.
   * - **`GREATEST` over the row that is already there.** `clock_timestamp()` fixes the instant the
   *   statement takes; it does not fix the order the statements land. Two concurrent beats on one door
   *   serialize on the target row: T1 computes its `VALUES` (older), blocks behind T2's lock, and T2
   *   writes a newer time. A plain `SET last_seen_at = EXCLUDED.last_seen_at` then lets the *queued*,
   *   older value overwrite the newer one - the row moves backwards, and a door that is talking reads
   *   as dead for as long as the gap. The merge makes the column monotonic in the write order it
   *   actually has: an out-of-order beat can only ever leave the row where it was, and the next beat
   *   thirty seconds later replaces it. Telemetry is allowed to drop an update; attendance is not,
   *   which is exactly why this table is not the ledger.
   *
   * An id with no device row fails on the foreign key rather than filing an orphan beat. Nothing else
   * is written: no `campus_events` row, no change to `campus_devices`, and no read of its digest - a
   * beat proves a door by the same credential as a tap, and the register is not consulted again here.
   */
  async function beat(deviceId: string): Promise<void> {
    await db.raw(
      `INSERT INTO campus_device_heartbeats (device_id, last_seen_at)
            VALUES (?, clock_timestamp())
       ON CONFLICT (device_id)
        DO UPDATE
           SET last_seen_at = GREATEST(campus_device_heartbeats.last_seen_at,
                                       EXCLUDED.last_seen_at)`,
      [deviceId],
    );
  }

  /**
   * Every reader the office has registered, whether or not it has ever spoken.
   *
   * The join is `LEFT`, and that single word is the requirement: a door with no heartbeat row is the
   * news the panel exists to show, so an inner join would hide precisely the readers that are broken.
   * Their `last_seen_at` comes back null, which is all the word `never` has ever been built on.
   *
   * Nothing here buys liveness from a tap. The nearest proxy - the newest `campus_events.occurred_at` -
   * is wrong in both directions, since a quiet-but-working gate looks dead and a gate that died with its
   * batteries full of cached taps looks alive; the beat is the only statement a reader makes about
   * itself.
   *
   * Ordered by name and not by the beat. This list refreshes under a polling screen, and a column that
   * moves every thirty seconds re-shuffles the doors while someone is looking for one of them; recency
   * belongs on the chip, not on the row's position. `id` breaks a tie between two readers named alike,
   * as it does in every other list read here.
   */
  async function listDeviceStatus(): Promise<CampusDeviceState[]> {
    const rows = await db('campus_devices')
      .leftJoin(
        'campus_device_heartbeats',
        'campus_device_heartbeats.device_id',
        'campus_devices.id',
      )
      .select<DeviceStateDbRow[]>(
        'campus_devices.id',
        'campus_devices.name',
        'campus_devices.location',
        'campus_devices.direction',
        'campus_device_heartbeats.last_seen_at',
      )
      .orderBy('campus_devices.name', 'asc')
      .orderBy('campus_devices.id', 'asc');

    return rows.map(toDeviceState);
  }

  async function recordScan(input: ScanInput): Promise<ScanOutcome> {
    const { device, uid } = input;

    return db.transaction(async (trx) => {
      // The window is measured on the server's clock against the server's clock: a reader whose time is
      // wrong - which, until the firmware picks a time source, is the expected case - cannot widen or
      // narrow its own debounce by being early or late.
      const repeated = await trx.raw<{ rows: { occurred_at: Date }[] }>(
        `SELECT occurred_at
           FROM campus_events
          WHERE device_id = ?
            AND uid_normalized = ?
            AND occurred_at > transaction_timestamp() - make_interval(secs => ?)
          ORDER BY occurred_at DESC
          LIMIT 1`,
        [device.id, uid, device.dedupeSeconds],
      );

      const previous = repeated.rows[0];
      if (previous)
        return { kind: 'duplicate', previousOccurredAt: new Date(previous.occurred_at) };

      const [card] = await trx('rfid_cards')
        .where({ uid_normalized: uid })
        .select('id', 'stock_status')
        .forShare()
        .then((rows) => rows as CardDbRow[]);

      const resolution = await resolve(trx, card);

      const [inserted] = await trx('campus_events')
        .insert({
          occurred_at: trx.raw('transaction_timestamp()'),
          device_id: device.id,
          direction: device.direction,
          outcome: resolution.outcome,
          refusal: resolution.refusal,
          uid_normalized: uid,
          card_id: card?.id ?? null,
          holder_kind: resolution.holderKind,
          student_id: resolution.studentId,
          visitor_id: resolution.visitorId,
        })
        .returning('*')
        .then((rows) => rows as (EventDbRow & { card_id: string | null })[]);

      if (!inserted) throw new Error('Campus event insert returned no row.');

      // The holder's name and the picture flag came from the same locked reads that decided the answer,
      // so the event is assembled from them rather than re-queried: a second read would describe a later
      // moment than the row's own timestamp.
      return {
        kind: 'recorded',
        event: {
          id: inserted.id,
          occurredAt: new Date(inserted.occurred_at),
          direction: device.direction,
          outcome: resolution.outcome,
          refusal: resolution.refusal,
          uidNormalized: uid,
          deviceName: device.name,
          deviceLocation: device.location,
          holder: resolution.holder,
        },
      };
    });
  }

  /**
   * Whose card this is, if it is anyone's.
   *
   * `lost` is plastic somebody reported missing and the four statuses that are not in a holder's hands
   * (`in_stock`, `disabled`, `retired`, `voided`) are a card the gate has no business opening - all five
   * come out of the shared helper. `visitor_pass` is the one status the helper deliberately does not
   * name, because at the register it means unissued shelf plastic and at the gate it means the front
   * desk's pass: the question worth asking about it is `visitors`, which is the same question an
   * `assigned` card asks when no student holds it.
   *
   * A live student row wins over a pass on the same card, because the register is the stronger claim on
   * the plastic and a pass written over a student's card is the office's mistake to notice, not the
   * gate's to guess about.
   *
   * A pass opens the gate on two conditions and not one: the desk has not closed it, and the clock is
   * inside its window. `20261126000001` could only ask the second question, because the book had no
   * answer to the first.
   */
  async function resolve(trx: Knex.Transaction, card: CardDbRow | undefined): Promise<Resolution> {
    if (!card) return rejected('unknown_card');

    const status = card.stock_status as RfidCardStockStatus;
    const gate = campusRefusalForStockStatus(status);

    if (gate === 'card_lost') return rejected('card_lost');
    if (gate !== null && status !== 'visitor_pass') return rejected('card_inactive');

    if (status === 'assigned') {
      const [held] = await trx('rfid_assignments')
        .join('students', 'students.id', 'rfid_assignments.student_id')
        .where('rfid_assignments.rfid_card_id', card.id)
        .where('rfid_assignments.status', 'assigned')
        .select(
          'rfid_assignments.student_id',
          'students.student_number',
          'students.first_name',
          'students.middle_name',
          'students.last_name',
          'students.profile_photo_key',
        )
        .then((rows) => rows as AssignmentDbRow[]);

      if (held) return asStudent(held);
    }

    // The desk's booking for this plastic, read newest-first. `visitors_one_active_per_card` is what
    // makes one row enough: a second open pass cannot exist behind the newest one, so the newest pass is
    // the only pass the gate can be answering for, and an older row still in its window is not a second
    // claim to choose between - it is a row the office already closed.
    const [pass] = await trx('visitors')
      .where({ rfid_card_id: card.id })
      .orderBy('valid_from', 'desc')
      .limit(1)
      .select(
        'id',
        'full_name',
        'host',
        'purpose',
        'status',
        trx.raw(`
          CASE
            WHEN valid_from <= transaction_timestamp()
                 AND transaction_timestamp() < valid_until THEN 'current'
            WHEN valid_until <= transaction_timestamp() THEN 'lapsed'
            ELSE 'future'
          END AS window_state
        `),
      )
      .then((rows) => rows as PassDbRow[]);

    if (pass && pass.status === 'active' && pass.window_state === 'current') {
      return asVisitor(pass);
    }

    // Three refusals, and the book tells them apart. A pass the office closed is a decision already
    // taken, so the desk is sent to the book; a pass still open past its window is a visit that overran,
    // so the desk is sent to the person who signed it out. `no_holder` is left for plastic the book has
    // never named, and for a booking that has not opened yet - the vocabulary has no word for a visit
    // that is merely early, and refusing it is the gate's job, not its opinion.
    if (pass && pass.status !== 'active') return rejected('pass_closed');
    if (pass && pass.window_state === 'lapsed') return rejected('pass_expired');

    return rejected('no_holder');
  }

  async function recentEvents(filter: EventListFilter): Promise<CampusEventRow[]> {
    const base = db('campus_events');

    if (filter.direction) void base.where('campus_events.direction', filter.direction);
    if (filter.outcome) void base.where('campus_events.outcome', filter.outcome);
    if (filter.holderKind) void base.where('campus_events.holder_kind', filter.holderKind);

    const rows = await base
      .join('campus_devices', 'campus_devices.id', 'campus_events.device_id')
      .leftJoin('students', 'students.id', 'campus_events.student_id')
      .leftJoin('visitors', 'visitors.id', 'campus_events.visitor_id')
      .select<EventDbRow[]>(...eventColumns(db))
      .orderBy('campus_events.occurred_at', 'desc')
      .orderBy('campus_events.id', 'desc')
      .limit(filter.limit);

    return rows.map(toEvent);
  }

  /**
   * The gate log: every tap that names this person, newest first.
   *
   * The search is one OR group across the three ways the office knows a holder - the card as the gate
   * filed it, the student number, and the name the feed itself prints - against the same two holder joins
   * the feed uses, so a log row and a wall row cannot disagree about who a tap belonged to. `concat_ws`
   * and escaped `ILIKE` follow the assignments ledger and the print desk: a student with no middle name
   * still has a full name, and a search box is not a way to look for a row containing a percent sign.
   *
   * The refused taps are in the answer because they are the reason for asking. A card the gate would not
   * open still says its number on the plastic, and `uid_normalized` lives on the event rather than behind
   * a holder join, so the UID branch reaches an unknown card, a lost card and a closed pass exactly as it
   * reaches a student. Nothing filters on `deleted_at` either: a passage is evidence about a moment at a
   * door, and the office that wants to know when someone last came in may be asking about a learner whose
   * account has since left.
   *
   * The ceiling, the day window and the roster columns are {@link logRows}'s, which is what lets the
   * office's sheet and a student's sheet be the same document about the same taps.
   */
  async function timeline(filter: TimelineFilter): Promise<TimelineResult> {
    const pattern = `%${filter.term.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;

    return logRows(
      (query) =>
        query.where(function buildSearch(this: Knex.QueryBuilder) {
          void this.where('students.student_number', 'ILIKE', pattern).orWhereRaw(
            "btrim(concat_ws(' ', students.first_name, students.middle_name, students.last_name)) ILIKE ?",
            [pattern],
          );
          if (filter.uid) void this.orWhere('campus_events.uid_normalized', filter.uid);
          void this.orWhere('visitors.full_name', 'ILIKE', pattern);
        }),
      filter,
    );
  }

  /**
   * A learner's own passages, and the one attribution a search box could never make.
   *
   * Two branches, OR'd, because the ledger names a person in only one of the two ways this page has to
   * account for:
   *
   * - **`student_id`** - the holder the gate resolved when it let the tap through. It is a snapshot taken
   *   at the moment of the passage, so plastic later re-cut onto a different card keeps the passages that
   *   were theirs and gains none of the next holder's.
   * - **the card behind a refusal.** `campus_events_accepted_has_holder` means a refused tap has no
   *   `student_id` at all: the gate answered the plastic, not a person. So "the door would not open for my
   *   card" is only findable through `rfid_assignments` - and through the assignment that was the newest one
   *   already begun at the instant of the tap. Plastic reported lost, found and worn by somebody else is not
   *   a refusal this learner was part of, and printing it would put a passage in a student's log that they
   *   never stood at a door to make.
   *
   * The one end that does not cut the branch is the end the refusal is about. A card reported lost is
   * still the learner's plastic being tapped, and the sentence they need is "This card is reported lost."
   * Plastic *retired* into the office's drawer is not - so the branch asks the register the question the
   * register already answers, and refuses an assignment whose card had its `retired_at` written before the
   * tap. That column is exactly this fact and nothing else: `moveCard` stamps it on a retirement and on
   * the predecessor card of a replacement, and deliberately leaves a loss and a void unmarked.
   *
   * An `unknown_card` refusal falls outside both branches, as it should: no card row, nobody's plastic, and
   * the only honest statement about that tap belongs to the office's log rather than to anybody's.
   *
   * Nothing is reachable except through this student's id or this student's assignment, which is what makes
   * the read safe to hand to a token - there is no parameter in it that could name somebody else. The ledger
   * keeps the timeline's indifference to `deleted_at` for the timeline's reason, and `campus_events_student_idx`
   * plus the assignments' own card index are what the two branches run on.
   */
  async function ownLog(filter: OwnLogFilter): Promise<TimelineResult> {
    return logRows(
      (query) =>
        query.where(function namesThisStudent(this: Knex.QueryBuilder) {
          void this.where('campus_events.student_id', filter.studentId).orWhereExists(
            db('rfid_assignments as held')
              .join('rfid_cards as worn', 'worn.id', 'held.rfid_card_id')
              .whereRaw('held.rfid_card_id = campus_events.card_id')
              .andWhere('held.student_id', filter.studentId)
              .andWhereRaw('held.assigned_at <= campus_events.occurred_at')
              .andWhereRaw(
                '(worn.retired_at IS NULL OR worn.retired_at > campus_events.occurred_at)',
              )
              .whereNotExists(
                db('rfid_assignments as later')
                  .whereRaw('later.rfid_card_id = held.rfid_card_id')
                  .andWhereRaw('later.assigned_at > held.assigned_at')
                  .andWhereRaw('later.assigned_at <= campus_events.occurred_at'),
              )
              .select(db.raw('1')),
          );
        }),
      filter,
    );
  }

  /**
   * The statement both log reads share: the ledger joined to its door and to both holders, narrowed by the
   * caller, run to one row past the ceiling.
   *
   * `narrow` is the only difference between the office's question and a student's, and keeping it a callback
   * is what stops the two reads drifting on everything that is not a question - the joins, the two roster
   * columns the identity block asks for, the order, and the ceiling that reports itself.
   *
   * One row past the ceiling is read, and thrown away. That is how `truncated` is known without a second
   * query, and it is what lets a sheet say the oldest passages fell outside it instead of presenting a
   * partial log as a complete one. The window is `>= since` and `< until`, with `until` already the next
   * midnight, so a day is included whole - applied here rather than by either caller, because a day bounded
   * by the office and a day bounded at home have to be the same day for the two sheets to agree.
   *
   * Two roster columns ride along here and not on the feed: a printed sheet names the class as well as the
   * student, and the wall's four-second poll has no use for either. No index serves the office's name search
   * - the name branch cannot use one without a trigram index, and an OR across three columns is a scan of the
   * ledger whichever way it is written - which is the same bargain every other search box in this system
   * struck, on a table that grows by two taps a minute at most.
   */
  async function logRows(
    narrow: (query: Knex.QueryBuilder) => Knex.QueryBuilder,
    filter: { readonly since?: Date; readonly until?: Date; readonly limit: number },
  ): Promise<TimelineResult> {
    const query = narrow(
      db('campus_events')
        .join('campus_devices', 'campus_devices.id', 'campus_events.device_id')
        .leftJoin('students', 'students.id', 'campus_events.student_id')
        .leftJoin('visitors', 'visitors.id', 'campus_events.visitor_id'),
    );

    if (filter.since) void query.where('campus_events.occurred_at', '>=', filter.since);
    if (filter.until) void query.where('campus_events.occurred_at', '<', filter.until);

    const rows = await query
      .select<EventDbRow[]>(
        ...eventColumns(db),
        'students.course as holder_course',
        'students.year_level as holder_year_level',
      )
      .orderBy('campus_events.occurred_at', 'desc')
      .orderBy('campus_events.id', 'desc')
      .limit(filter.limit + 1);

    return {
      events: rows.slice(0, filter.limit).map(toTimelineEvent),
      truncated: rows.length > filter.limit,
    };
  }

  return { findDevice, beat, listDeviceStatus, recordScan, recentEvents, timeline, ownLog };
}
