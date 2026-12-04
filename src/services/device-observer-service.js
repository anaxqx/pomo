// Local store for macOS observer snapshots (docs/DESIGN-desktop-presence.md).
//
// This deliberately uses its own SQLite file rather than time-manager.sqlite:
// snapshots are high-frequency, disposable, and privacy-scoped, while the time
// manager DB is the authoritative planning record. Keeping them apart means
// retention pruning here can never touch task/session truth, and the whole
// observer can later be extracted if the native semantic-location boundary
// proves that a separate package is operationally useful.
//
// Only the low-sensitivity signal set defined in the design doc is accepted.
// Unknown fields are dropped at ingest, not stored "just in case".

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const { aggregateUserState, buildExplanation } = require("./presence-estimator");

const SCHEMA_VERSION = 1;
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_SUMMARY_WINDOW_MINUTES = 120;
const MAX_SNAPSHOT_SKEW_MS = 5 * 60 * 1000;

const DISPLAY_STATES = new Set(["on", "off", "unknown"]);
const NETWORK_CONTEXTS = new Set(["home", "campus", "mobile", "unknown"]);
const POWER_SOURCES = new Set(["ac", "battery", "unknown"]);
const DEVICE_KINDS = new Set(["mac", "unknown"]);

class DeviceObserverStore {
  constructor({ filePath }) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.initialize();
  }

  initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS observer_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        device_kind TEXT NOT NULL DEFAULT 'unknown',
        observer_version TEXT NOT NULL DEFAULT '',
        display_name TEXT NOT NULL DEFAULT '',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        idle_seconds INTEGER,
        screen_locked INTEGER,
        display_state TEXT NOT NULL DEFAULT 'unknown',
        audio_active INTEGER,
        power_source TEXT NOT NULL DEFAULT 'unknown',
        battery_percent INTEGER,
        network_context TEXT NOT NULL DEFAULT 'unknown',
        activity_category TEXT NOT NULL DEFAULT 'unknown',
        remote_session INTEGER
      );

      CREATE INDEX IF NOT EXISTS device_snapshots_captured_idx
        ON device_snapshots(captured_at);
      CREATE INDEX IF NOT EXISTS device_snapshots_device_idx
        ON device_snapshots(device_id, captured_at);
    `);
    this.ensureDeviceColumns();
    this.ensureSnapshotColumns();
    this.db.prepare(
      "INSERT OR IGNORE INTO observer_migrations (version, applied_at) VALUES (?, datetime('now'))"
    ).run(SCHEMA_VERSION);
  }

  ensureSnapshotColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(device_snapshots)").all().map((column) => column.name));
    if (!columns.has("remote_session")) {
      this.db.exec("ALTER TABLE device_snapshots ADD COLUMN remote_session INTEGER");
    }
  }

  ensureDeviceColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(devices)").all().map((column) => column.name));
    if (!columns.has("display_name")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN display_name TEXT NOT NULL DEFAULT ''");
    }
  }

  upsertDevice({ deviceId, deviceKind, observerVersion, displayName, seenAt }) {
    this.db.prepare(`
      INSERT INTO devices (device_id, device_kind, observer_version, display_name, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        device_kind = excluded.device_kind,
        observer_version = excluded.observer_version,
        display_name = CASE WHEN excluded.display_name = '' THEN devices.display_name ELSE excluded.display_name END,
        last_seen_at = excluded.last_seen_at
    `).run(deviceId, deviceKind, observerVersion, displayName, seenAt, seenAt);
  }

  insertSnapshot(row) {
    this.db.prepare(`
      INSERT INTO device_snapshots (
        device_id, captured_at, received_at, idle_seconds, screen_locked,
        display_state, audio_active, power_source, battery_percent,
        network_context, activity_category, remote_session
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.deviceId,
      row.capturedAt,
      row.receivedAt,
      row.idleSeconds,
      row.screenLocked,
      row.displayState,
      row.audioActive,
      row.powerSource,
      row.batteryPercent,
      row.networkContext,
      row.activityCategory,
      row.remoteSession
    );
  }

  listSnapshotsSince(sinceIso) {
    return this.db.prepare(`
      SELECT * FROM device_snapshots
      WHERE captured_at >= ?
      ORDER BY captured_at ASC
    `).all(sinceIso);
  }

  listDevices() {
    return this.db.prepare("SELECT * FROM devices ORDER BY last_seen_at DESC").all();
  }

  pruneBefore(cutoffIso) {
    const result = this.db.prepare("DELETE FROM device_snapshots WHERE captured_at < ?").run(cutoffIso);
    return Number(result?.changes || 0);
  }

  close() {
    this.db.close();
  }
}

class DeviceObserverService {
  constructor({ config, store = null, now = () => new Date() }) {
    this.config = config || {};
    this.now = now;
    this.retentionDays = normalizePositiveInt(this.config.deviceObserverRetentionDays, DEFAULT_RETENTION_DAYS);
    this.summaryWindowMinutes = normalizePositiveInt(
      this.config.deviceObserverSummaryWindowMinutes,
      DEFAULT_SUMMARY_WINDOW_MINUTES
    );
    this.store = store || new DeviceObserverStore({
      filePath: this.config.deviceObserverDbFile
        || path.join(this.config.stateDir || ".", "device-observer", "device-observer.sqlite"),
    });
    this.lastPruneMs = 0;
  }

  /**
   * Validate and persist one observer snapshot. Throws on anything that is not
   * a well-formed, in-policy payload — an observer that starts sending richer
   * data than the design allows should fail loudly, not be silently stored.
   */
  ingest(payload) {
    const now = this.now();
    const nowMs = now.getTime();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("snapshot must be a JSON object");
    }
    const schemaVersion = Number(payload.schemaVersion ?? payload.schema_version ?? SCHEMA_VERSION);
    if (schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`unsupported snapshot schema_version: ${schemaVersion}`);
    }
    const deviceId = normalizeDeviceId(payload.deviceId ?? payload.device_id);
    if (!deviceId) {
      throw new Error("device_id is required (lowercase letters, digits, dash, max 40 chars)");
    }
    const capturedMs = Date.parse(String(payload.capturedAt ?? payload.captured_at ?? ""));
    if (!Number.isFinite(capturedMs)) {
      throw new Error("captured_at must be an ISO-8601 timestamp");
    }
    if (capturedMs > nowMs + MAX_SNAPSHOT_SKEW_MS) {
      throw new Error("captured_at is too far in the future");
    }
    const signals = payload.signals && typeof payload.signals === "object" ? payload.signals : {};
    const row = {
      deviceId,
      capturedAt: new Date(capturedMs).toISOString(),
      receivedAt: now.toISOString(),
      idleSeconds: normalizeNonNegativeInt(signals.idleSeconds ?? signals.idle_seconds),
      screenLocked: normalizeBoolInt(signals.screenLocked ?? signals.screen_locked),
      displayState: normalizeEnum(signals.displayState ?? signals.display_state, DISPLAY_STATES, "unknown"),
      audioActive: normalizeBoolInt(signals.audioActive ?? signals.audio_active),
      powerSource: normalizeEnum(signals.powerSource ?? signals.power_source, POWER_SOURCES, "unknown"),
      batteryPercent: normalizePercent(signals.batteryPercent ?? signals.battery_percent),
      networkContext: normalizeEnum(signals.networkContext ?? signals.network_context, NETWORK_CONTEXTS, "unknown"),
      // Phase 1 observers do not classify applications; the column exists so the
      // category rollout does not need a migration, and it stays 'unknown' until
      // the user turns category collection on.
      activityCategory: "unknown",
      remoteSession: normalizeBoolInt(signals.remoteSession ?? signals.remote_session),
    };

    this.store.upsertDevice({
      deviceId,
      deviceKind: normalizeEnum(payload.deviceKind ?? payload.device_kind, DEVICE_KINDS, "unknown"),
      observerVersion: normalizeShortText(payload.observerVersion ?? payload.observer_version),
      // A rename must never re-key history, so the label is stored beside the
      // stable id rather than replacing it.
      displayName: normalizeDeviceId(payload.displayName ?? payload.display_name),
      seenAt: row.receivedAt,
    });
    this.store.insertSnapshot(row);
    this.maybePrune(nowMs);
    return { ok: true, deviceId, capturedAt: row.capturedAt, receivedAt: row.receivedAt };
  }

  /**
   * Deterministic user-level state. `timerStatus` is passed in rather than read
   * here so the estimator stays a pure function of its inputs and the observer
   * never depends on the time manager's schema.
   */
  summarize({ timerStatus = null, windowMinutes = 0 } = {}) {
    const now = this.now();
    const window = normalizePositiveInt(windowMinutes, this.summaryWindowMinutes);
    const sinceIso = new Date(now.getTime() - window * 60000).toISOString();
    const snapshots = this.store.listSnapshotsSince(sinceIso).map(mapSnapshotRow);
    return aggregateUserState({
      snapshots,
      timerStatus,
      now,
      options: {
        ...(this.config.deviceObserverThresholds || {}),
        locationAuthorityDevice: this.config.deviceObserverLocationDevice || "",
      },
    });
  }

  /**
   * The compressed shape that is allowed to leave the machine (into the model's
   * context). Nothing here identifies an app, a file, a URL, or a network name.
   */
  buildAgentSummary({ timerStatus = null } = {}) {
    const summary = this.applyDeviceLabels(this.summarize({ timerStatus }));
    return {
      as_of: summary.asOf,
      presence: compress(summary.presence),
      focus_state: summary.focusState.value,
      break_state: summary.breakState.value,
      activity_category: summary.activityCategory.value,
      continuous_activity_minutes: summary.continuousActivity.value,
      present_minutes_recent: summary.recentPresence.value,
      present_window_minutes: summary.recentPresence.windowMinutes,
      sustained_audio_minutes: summary.sustainedAudio.value,
      audio_density_percent: summary.audioDensity.value,
      audio_input_busy: summary.audioDensity.inputBusy,
      interruptibility: compress(summary.interruptibility),
      possible_fatigue: compress(summary.possibleFatigue),
      location_context: summary.locationContext.value,
      primary_active_device: summary.primaryActiveDevice,
      data_freshness: {
        newest_snapshot_age_seconds: summary.dataFreshness.newestSnapshotAgeSeconds,
        devices: summary.dataFreshness.devices.map((device) => ({
          device_id: device.deviceId,
          age_seconds: device.ageSeconds,
          state: device.state,
        })),
      },
      suspected_abandoned_timer: summary.suspectedAbandonedTimer,
    };
  }

  /**
   * Human-readable trace for calibration. Kept off the agent path on purpose:
   * prose in model context costs tokens and invites arguing with a
   * deterministic result rather than acting on it.
   */
  explain({ timerStatus = null, windowMinutes = 0 } = {}) {
    return buildExplanation(this.applyDeviceLabels(this.summarize({ timerStatus, windowMinutes })));
  }

  /**
   * Swap stable internal ids for the machine's display name everywhere they
   * appear, including inside evidence strings. Ids stay the storage key so a
   * rename never re-keys history, but nothing outside the store should have to
   * read `dev_7f2c91…`. Labels are slug-normalized at ingest, so a serialized
   * substitution cannot corrupt the JSON.
   */
  applyDeviceLabels(summary) {
    const labels = new Map(
      this.store.listDevices()
        .filter((row) => row.display_name && row.display_name !== row.device_id)
        .map((row) => [row.device_id, row.display_name])
    );
    if (!labels.size) {
      return summary;
    }
    let serialized = JSON.stringify(summary);
    for (const [deviceId, label] of labels) {
      serialized = serialized.split(deviceId).join(label);
    }
    return JSON.parse(serialized);
  }

  listDevices() {
    return this.store.listDevices().map((row) => ({
      deviceId: row.device_id,
      displayName: row.display_name || row.device_id,
      deviceKind: row.device_kind,
      observerVersion: row.observer_version,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
    }));
  }

  maybePrune(nowMs) {
    if (nowMs - this.lastPruneMs < 60 * 60 * 1000) {
      return 0;
    }
    this.lastPruneMs = nowMs;
    const cutoff = new Date(nowMs - this.retentionDays * 24 * 60 * 60 * 1000).toISOString();
    return this.store.pruneBefore(cutoff);
  }
}

function mapSnapshotRow(row) {
  return {
    deviceId: row.device_id,
    capturedAt: row.captured_at,
    signals: {
      idleSeconds: row.idle_seconds,
      screenLocked: row.screen_locked === null ? null : row.screen_locked === 1,
      displayState: row.display_state,
      audioActive: row.audio_active === null ? null : row.audio_active === 1,
      powerSource: row.power_source,
      batteryPercent: row.battery_percent,
      networkContext: row.network_context,
      activityCategory: row.activity_category,
      remoteSession: row.remote_session === null ? null : row.remote_session === 1,
    },
  };
}

function compress(entry) {
  if (!entry || typeof entry !== "object") {
    return { value: "unknown", confidence: 0 };
  }
  return {
    value: entry.value,
    confidence: entry.confidence,
    evidence: entry.evidence,
  };
}

function normalizeDeviceId(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(text) ? text : "";
}

function normalizeShortText(value) {
  return typeof value === "string" ? value.trim().slice(0, 40) : "";
}

function normalizeEnum(value, allowed, fallback) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return allowed.has(text) ? text : fallback;
}

function normalizeBoolInt(value) {
  if (value === true) {
    return 1;
  }
  if (value === false) {
    return 0;
  }
  return null;
}

function normalizeNonNegativeInt(value) {
  // Missing must stay missing: Number(null) is 0, which would read as "idle for
  // zero seconds", i.e. a fabricated active state.
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null;
  }
  return Math.round(numeric);
}

function normalizePercent(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) {
    return null;
  }
  return Math.round(numeric);
}

function normalizePositiveInt(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : fallback;
}

module.exports = {
  DeviceObserverService,
  DeviceObserverStore,
  SCHEMA_VERSION,
};
