import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type PushEnvironment = "sandbox" | "production";
/** Which push service reaches the device: APNs for the iPhone app, FCM for Android. */
export type PushPlatform = "ios" | "android";
export type NotificationKind = "reminder" | "new_booking" | "cancelled" | "dibs_won";

export interface DeviceRow {
  token: string;
  objectId: string;
  /** Absent means "ios": every device registered before Android had push was an iPhone. */
  platform?: PushPlatform;
  /** APNs only; an Android device is stored as "production" and the value never read. */
  environment: PushEnvironment;
  enabled: boolean;
  alertMinutes: number | null;
  secondAlertMinutes: number | null;
  /**
   * Which notification titles the app build knows, as `PUSH_VERSION` in
   * `notifications.ts` counts them. 0 — or absent — is a build from before
   * the app said, which only knows the titles every build has.
   */
  pushVersion?: number;
}

/** One booked (timeslot, group) pair. Bookings are per group; notifications are per timeslot. */
export interface BookingRow {
  objectId: string;
  startAt: string;
  endAt: string;
  groupId: number;
  groupName: string | null;
  location: string | null;
  originToken: string | null;
  /** Set once the "new booking" fan-out has happened, so it only ever fires once. */
  announcedAt: number | null;
}

export interface OutboxRow {
  id: number;
  token: string;
  kind: NotificationKind;
  objectId: string;
  platform: PushPlatform;
  environment: PushEnvironment;
  startAt: string;
  endAt: string;
  groupIds: string;
  labels: string;
  offsetMinutes: number | null;
  fireAt: number;
  attempts: number;
}

/**
 * One object id queued on one (timeslot, group) somebody else holds. The row id
 * is the place in line: the lowest one on a slot is tried first when it frees.
 */
export interface DibsRow {
  id: number;
  objectId: string;
  startAt: string;
  endAt: string;
  groupId: number;
  originToken: string | null;
  createdAt: number;
}

/**
 * One timeslot in an object id's order of preference — a dibs or a booking
 * alike. `position` 0 is the one wanted most.
 */
export interface PriorityRow {
  objectId: string;
  startAt: string;
  endAt: string;
  position: number;
}

/** Everything a notification needs to render, resolved when the booking is recorded. */
export interface NotificationLabels {
  machines: string[];
  location: string;
  dayLabel: string;
  startTime: string;
  endTime: string;
  /** A dibs won by giving up another booking: when that one was, day and time. */
  replaced?: string;
  /** The same booking's start as ISO, for Android, which formats it in its own locale. */
  replacedStartAt?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  token                TEXT PRIMARY KEY,
  object_id            TEXT NOT NULL,
  platform             TEXT NOT NULL DEFAULT 'ios',
  environment          TEXT NOT NULL,
  enabled              INTEGER NOT NULL DEFAULT 1,
  alert_minutes        INTEGER,
  second_alert_minutes INTEGER,
  push_version         INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_object ON devices(object_id) WHERE enabled = 1;

CREATE TABLE IF NOT EXISTS bookings (
  object_id     TEXT NOT NULL,
  start_at      TEXT NOT NULL,
  end_at        TEXT NOT NULL,
  group_id      INTEGER NOT NULL,
  group_name    TEXT,
  location      TEXT,
  first_seen_at INTEGER NOT NULL,
  origin_token  TEXT,
  announced_at  INTEGER,
  PRIMARY KEY (object_id, start_at, group_id)
);
CREATE INDEX IF NOT EXISTS idx_bookings_object ON bookings(object_id);

-- Poll history per object id. Its only job is to tell a first-ever poll from a
-- later one: bookings found on the first poll already exist as far as the user
-- is concerned and must not be announced as new.
CREATE TABLE IF NOT EXISTS objects (
  object_id      TEXT PRIMARY KEY,
  first_polled_at INTEGER NOT NULL,
  last_polled_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  token          TEXT NOT NULL REFERENCES devices(token) ON DELETE CASCADE,
  kind           TEXT NOT NULL,
  object_id      TEXT NOT NULL,
  start_at       TEXT NOT NULL,
  end_at         TEXT NOT NULL,
  group_ids      TEXT NOT NULL,
  labels         TEXT NOT NULL,
  offset_minutes INTEGER,
  fire_at        INTEGER NOT NULL,
  sent_at        INTEGER,
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  UNIQUE (token, kind, start_at, group_ids, offset_minutes)
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(fire_at) WHERE sent_at IS NULL;

-- Dibs on a timeslot somebody else holds. AUTOINCREMENT on purpose: the id is
-- the place in line, and a reused id would jump a newcomer ahead of the queue.
CREATE TABLE IF NOT EXISTS dibs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  object_id    TEXT NOT NULL,
  start_at     TEXT NOT NULL,
  end_at       TEXT NOT NULL,
  group_id     INTEGER NOT NULL,
  origin_token TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE (object_id, start_at, group_id)
);
CREATE INDEX IF NOT EXISTS idx_dibs_slot ON dibs(start_at, group_id);

-- The order an object id wants its dibs and bookings in, one row per timeslot.
-- A booking missing from it is never given up for a dibs.
CREATE TABLE IF NOT EXISTS dibs_priority (
  object_id TEXT NOT NULL,
  start_at  TEXT NOT NULL,
  end_at    TEXT NOT NULL,
  position  INTEGER NOT NULL,
  PRIMARY KEY (object_id, start_at)
);
`;

export class Store {
  private readonly db: Database;

  constructor(path = process.env.DB_PATH ?? "./data/laundry.db") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after a table first shipped — `CREATE TABLE IF NOT EXISTS` never adds them. */
  private migrate(): void {
    const columns = this.db.query("PRAGMA table_info(devices)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "push_version")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN push_version INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((c) => c.name === "platform")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN platform TEXT NOT NULL DEFAULT 'ios'");
    }
  }

  close(): void {
    this.db.close();
  }

  // --- devices ---------------------------------------------------------

  upsertDevice(device: DeviceRow): void {
    const now = nowSeconds();
    // `environment` is left alone on a known token: a token never changes
    // environment, and the app repeats its own guess on every launch, which
    // would undo what `setDeviceEnvironment` learned from APNs.
    this.db
      .query(
        `INSERT INTO devices (token, object_id, platform, environment, enabled, alert_minutes, second_alert_minutes, push_version, created_at, updated_at)
         VALUES ($token, $objectId, $platform, $environment, $enabled, $alert, $second, $pushVersion, $now, $now)
         ON CONFLICT(token) DO UPDATE SET
           object_id            = excluded.object_id,
           platform             = excluded.platform,
           enabled              = excluded.enabled,
           alert_minutes        = excluded.alert_minutes,
           second_alert_minutes = excluded.second_alert_minutes,
           push_version         = excluded.push_version,
           updated_at           = excluded.updated_at`
      )
      .run({
        $token: device.token,
        $objectId: device.objectId,
        $platform: device.platform ?? "ios",
        $environment: device.environment,
        $enabled: device.enabled ? 1 : 0,
        $alert: device.alertMinutes,
        $second: device.secondAlertMinutes,
        $pushVersion: device.pushVersion ?? 0,
        $now: now
      });
  }

  setDeviceEnvironment(token: string, environment: PushEnvironment): void {
    this.db.query("UPDATE devices SET environment = ? WHERE token = ?").run(environment, token);
  }

  deleteDevice(token: string): void {
    this.db.query("DELETE FROM devices WHERE token = ?").run(token);
  }

  getDevice(token: string): DeviceRow | null {
    const row = this.db.query("SELECT * FROM devices WHERE token = ?").get(token) as
      | Record<string, unknown>
      | null;
    return row ? toDevice(row) : null;
  }

  /** Enabled devices for an object id — the audience for any push about it. */
  devicesForObject(objectId: string): DeviceRow[] {
    const rows = this.db
      .query("SELECT * FROM devices WHERE object_id = ? AND enabled = 1")
      .all(objectId) as Record<string, unknown>[];
    return rows.map(toDevice);
  }

  /** Object ids worth polling: those with at least one enabled device. */
  enabledObjectIds(): string[] {
    const rows = this.db
      .query("SELECT DISTINCT object_id FROM devices WHERE enabled = 1")
      .all() as { object_id: string }[];
    return rows.map((r) => r.object_id);
  }

  // --- bookings --------------------------------------------------------

  knownBookings(objectId: string): BookingRow[] {
    const rows = this.db
      .query("SELECT * FROM bookings WHERE object_id = ?")
      .all(objectId) as Record<string, unknown>[];
    return rows.map(toBooking);
  }

  insertBooking(booking: BookingRow): void {
    this.db
      .query(
        `INSERT INTO bookings (object_id, start_at, end_at, group_id, group_name, location, first_seen_at, origin_token, announced_at)
         VALUES ($objectId, $startAt, $endAt, $groupId, $groupName, $location, $now, $originToken, $announcedAt)
         ON CONFLICT(object_id, start_at, group_id) DO UPDATE SET
           end_at     = excluded.end_at,
           group_name = COALESCE(excluded.group_name, bookings.group_name),
           location   = COALESCE(excluded.location, bookings.location)`
      )
      .run({
        $objectId: booking.objectId,
        $startAt: booking.startAt,
        $endAt: booking.endAt,
        $groupId: booking.groupId,
        $groupName: booking.groupName,
        $location: booking.location,
        $now: nowSeconds(),
        $originToken: booking.originToken,
        $announcedAt: booking.announcedAt
      });
  }

  markAnnounced(objectId: string, startAt: string, groupId: number): void {
    this.db
      .query(
        "UPDATE bookings SET announced_at = ? WHERE object_id = ? AND start_at = ? AND group_id = ?"
      )
      .run(nowSeconds(), objectId, startAt, groupId);
  }

  /** True the first time an object id is polled — used to suppress the initial announce burst. */
  markPolled(objectId: string): boolean {
    const now = nowSeconds();
    const existing = this.db
      .query("SELECT object_id FROM objects WHERE object_id = ?")
      .get(objectId);
    if (existing) {
      this.db.query("UPDATE objects SET last_polled_at = ? WHERE object_id = ?").run(now, objectId);
      return false;
    }
    this.db
      .query("INSERT INTO objects (object_id, first_polled_at, last_polled_at) VALUES (?, ?, ?)")
      .run(objectId, now, now);
    return true;
  }

  hasPolled(objectId: string): boolean {
    return Boolean(this.db.query("SELECT object_id FROM objects WHERE object_id = ?").get(objectId));
  }

  deleteBooking(objectId: string, startAt: string, groupId: number): void {
    this.db
      .query("DELETE FROM bookings WHERE object_id = ? AND start_at = ? AND group_id = ?")
      .run(objectId, startAt, groupId);
  }

  /** Drops bookings whose timeslot has already ended, with their pushes. */
  pruneExpiredBookings(beforeIso: string): void {
    this.db.query("DELETE FROM bookings WHERE end_at < ?").run(beforeIso);
    // Sent rows go with them: past the end of the slot there is no delivered
    // notification left worth retracting, and nothing else reads them.
    this.db.query("DELETE FROM outbox WHERE end_at < ?").run(beforeIso);
  }

  // --- outbox ----------------------------------------------------------

  /**
   * Idempotent by (token, kind, start_at, group_ids, offset) so re-polling an
   * unchanged booking never re-notifies.
   */
  enqueue(entry: {
    token: string;
    kind: NotificationKind;
    objectId: string;
    startAt: string;
    endAt: string;
    groupIds: number[];
    labels: NotificationLabels;
    offsetMinutes: number | null;
    fireAt: number;
  }): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO outbox
           (token, kind, object_id, start_at, end_at, group_ids, labels, offset_minutes, fire_at)
         VALUES ($token, $kind, $objectId, $startAt, $endAt, $groupIds, $labels, $offset, $fireAt)`
      )
      .run({
        $token: entry.token,
        $kind: entry.kind,
        $objectId: entry.objectId,
        $startAt: entry.startAt,
        $endAt: entry.endAt,
        $groupIds: encodeGroupIds(entry.groupIds),
        $labels: JSON.stringify(entry.labels),
        $offset: entry.offsetMinutes,
        $fireAt: entry.fireAt
      });
  }

  dueNotifications(now = nowSeconds(), limit = 100): OutboxRow[] {
    const rows = this.db
      .query(
        `SELECT o.*, d.platform AS platform, d.environment AS environment
           FROM outbox o
           JOIN devices d ON d.token = o.token
          WHERE o.sent_at IS NULL AND o.fire_at <= ? AND d.enabled = 1
          ORDER BY o.fire_at
          LIMIT ?`
      )
      .all(now, limit) as Record<string, unknown>[];
    return rows.map(toOutbox);
  }

  markSent(id: number): void {
    this.db.query("UPDATE outbox SET sent_at = ? WHERE id = ?").run(nowSeconds(), id);
  }

  markFailed(id: number, error: string): void {
    this.db
      .query("UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?")
      .run(error.slice(0, 500), id);
  }

  dropNotification(id: number): void {
    this.db.query("DELETE FROM outbox WHERE id = ?").run(id);
  }

  /** Unsent pushes for one booking — used when it is cancelled or disappears. */
  deletePendingForBooking(objectId: string, startAt: string): void {
    this.db
      .query("DELETE FROM outbox WHERE sent_at IS NULL AND object_id = ? AND start_at = ?")
      .run(objectId, startAt);
  }

  /**
   * Pushes for one booking that already reached APNs, one row per device with
   * an enabled device still attached — the notifications a cancellation has to
   * take back. Retractions themselves are excluded, so retracting twice is a
   * no-op rather than a chain.
   */
  sentForBooking(objectId: string, startAt: string): OutboxRow[] {
    const rows = this.db
      .query(
        `SELECT o.*, d.platform AS platform, d.environment AS environment
           FROM outbox o
           JOIN devices d ON d.token = o.token
          WHERE o.sent_at IS NOT NULL AND o.kind <> 'cancelled'
            AND o.object_id = ? AND o.start_at = ? AND d.enabled = 1
          ORDER BY o.fire_at`
      )
      .all(objectId, startAt) as Record<string, unknown>[];
    return rows.map(toOutbox);
  }

  /** Forgets what was delivered for a booking, once its retraction is queued. */
  deleteSentForBooking(objectId: string, startAt: string): void {
    this.db
      .query("DELETE FROM outbox WHERE sent_at IS NOT NULL AND object_id = ? AND start_at = ?")
      .run(objectId, startAt);
  }

  /** Unsent reminders for one device — used when its alert offsets change. */
  deletePendingRemindersForDevice(token: string): void {
    this.db
      .query("DELETE FROM outbox WHERE sent_at IS NULL AND kind = 'reminder' AND token = ?")
      .run(token);
  }

  // --- dibs ------------------------------------------------------------

  /** Idempotent: calling dibs twice keeps the original place in line. */
  insertDibs(entry: Omit<DibsRow, "id" | "createdAt">): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO dibs (object_id, start_at, end_at, group_id, origin_token, created_at)
         VALUES ($objectId, $startAt, $endAt, $groupId, $originToken, $now)`
      )
      .run({
        $objectId: entry.objectId,
        $startAt: entry.startAt,
        $endAt: entry.endAt,
        $groupId: entry.groupId,
        $originToken: entry.originToken,
        $now: nowSeconds()
      });
  }

  deleteDibs(objectId: string, startAt: string, groupId: number): void {
    this.db
      .query("DELETE FROM dibs WHERE object_id = ? AND start_at = ? AND group_id = ?")
      .run(objectId, startAt, groupId);
  }

  /** Everyone's dibs on one (timeslot, group) — used once it has been claimed. */
  deleteDibsForSlot(startAt: string, groupId: number): void {
    this.db.query("DELETE FROM dibs WHERE start_at = ? AND group_id = ?").run(startAt, groupId);
  }

  dibsForObject(objectId: string): DibsRow[] {
    const rows = this.db
      .query("SELECT * FROM dibs WHERE object_id = ? ORDER BY id")
      .all(objectId) as Record<string, unknown>[];
    return rows.map(toDibs);
  }

  /** Every open dibs, in queue order. */
  openDibs(): DibsRow[] {
    const rows = this.db.query("SELECT * FROM dibs ORDER BY id").all() as Record<string, unknown>[];
    return rows.map(toDibs);
  }

  /** The queue on one (timeslot, group), first in line first. */
  dibsQueue(startAt: string, groupId: number): DibsRow[] {
    const rows = this.db
      .query("SELECT * FROM dibs WHERE start_at = ? AND group_id = ? ORDER BY id")
      .all(startAt, groupId) as Record<string, unknown>[];
    return rows.map(toDibs);
  }

  countDibs(objectId: string): number {
    const row = this.db
      .query("SELECT COUNT(DISTINCT start_at) AS n FROM dibs WHERE object_id = ?")
      .get(objectId) as { n: number };
    return row.n;
  }

  /** Drops dibs whose chance has gone: `cutoffIso` is compared with the start. */
  pruneDibsStartedBefore(cutoffIso: string): DibsRow[] {
    const rows = this.db
      .query("SELECT * FROM dibs WHERE start_at < ?")
      .all(cutoffIso) as Record<string, unknown>[];
    this.db.query("DELETE FROM dibs WHERE start_at < ?").run(cutoffIso);
    this.db.query("DELETE FROM dibs_priority WHERE start_at < ?").run(cutoffIso);
    return rows.map(toDibs);
  }

  /** Every dibs and the whole order of preference, for one object id. */
  deleteAllDibs(objectId: string): void {
    this.transaction(() => {
      this.db.query("DELETE FROM dibs WHERE object_id = ?").run(objectId);
      this.db.query("DELETE FROM dibs_priority WHERE object_id = ?").run(objectId);
    });
  }

  // --- priority ----------------------------------------------------------

  /** Most wanted first. */
  priorityForObject(objectId: string): PriorityRow[] {
    const rows = this.db
      .query("SELECT * FROM dibs_priority WHERE object_id = ? ORDER BY position")
      .all(objectId) as Record<string, unknown>[];
    return rows.map(toPriority);
  }

  /** Replaces the whole order, most wanted first. */
  setPriority(objectId: string, slots: { startAt: string; endAt: string }[]): void {
    this.transaction(() => {
      this.db.query("DELETE FROM dibs_priority WHERE object_id = ?").run(objectId);
      const insert = this.db.query(
        "INSERT OR IGNORE INTO dibs_priority (object_id, start_at, end_at, position) VALUES (?, ?, ?, ?)"
      );
      slots.forEach((slot, index) => insert.run(objectId, slot.startAt, slot.endAt, index));
    });
  }

  /** Puts a timeslot last — wanted least — unless it already has a place. */
  appendPriority(objectId: string, startAt: string, endAt: string): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO dibs_priority (object_id, start_at, end_at, position)
         VALUES ($objectId, $startAt, $endAt,
           (SELECT COALESCE(MAX(position), -1) + 1 FROM dibs_priority WHERE object_id = $objectId))`
      )
      .run({ $objectId: objectId, $startAt: startAt, $endAt: endAt });
  }

  deletePriority(objectId: string, startAt: string): void {
    this.db.query("DELETE FROM dibs_priority WHERE object_id = ? AND start_at = ?").run(objectId, startAt);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function encodeGroupIds(groupIds: number[]): string {
  return [...groupIds].sort((a, b) => a - b).join(",");
}

export function decodeGroupIds(raw: string): number[] {
  return raw
    .split(",")
    .filter(Boolean)
    .map(Number);
}

function toDevice(row: Record<string, unknown>): DeviceRow {
  return {
    token: row.token as string,
    objectId: row.object_id as string,
    platform: (row.platform as PushPlatform | null) ?? "ios",
    environment: row.environment as PushEnvironment,
    enabled: Boolean(row.enabled),
    alertMinutes: (row.alert_minutes as number | null) ?? null,
    secondAlertMinutes: (row.second_alert_minutes as number | null) ?? null,
    pushVersion: (row.push_version as number | null) ?? 0
  };
}

function toBooking(row: Record<string, unknown>): BookingRow {
  return {
    objectId: row.object_id as string,
    startAt: row.start_at as string,
    endAt: row.end_at as string,
    groupId: row.group_id as number,
    groupName: (row.group_name as string | null) ?? null,
    location: (row.location as string | null) ?? null,
    originToken: (row.origin_token as string | null) ?? null,
    announcedAt: (row.announced_at as number | null) ?? null
  };
}

function toDibs(row: Record<string, unknown>): DibsRow {
  return {
    id: row.id as number,
    objectId: row.object_id as string,
    startAt: row.start_at as string,
    endAt: row.end_at as string,
    groupId: row.group_id as number,
    originToken: (row.origin_token as string | null) ?? null,
    createdAt: row.created_at as number
  };
}

function toPriority(row: Record<string, unknown>): PriorityRow {
  return {
    objectId: row.object_id as string,
    startAt: row.start_at as string,
    endAt: row.end_at as string,
    position: row.position as number
  };
}

function toOutbox(row: Record<string, unknown>): OutboxRow {
  return {
    id: row.id as number,
    token: row.token as string,
    kind: row.kind as NotificationKind,
    objectId: row.object_id as string,
    platform: (row.platform as PushPlatform | null) ?? "ios",
    environment: row.environment as PushEnvironment,
    startAt: row.start_at as string,
    endAt: row.end_at as string,
    groupIds: row.group_ids as string,
    labels: row.labels as string,
    offsetMinutes: (row.offset_minutes as number | null) ?? null,
    fireAt: row.fire_at as number,
    attempts: row.attempts as number
  };
}
