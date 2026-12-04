const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { startSemanticLocationIngestServer } = require("../app/semantic-location-ingest-server");

const DEFAULT_PLACES = ["home", "work", "campus", "transit", "other", "unknown"];
const ACTIONS = new Set(["arrive", "leave", "update"]);

class SemanticLocationService {
  constructor({ config = {}, now = () => new Date() } = {}) {
    this.config = config;
    this.filePath = config.storeFile;
    this.historyLimit = normalizePositiveInt(config.historyLimit, 1000);
    this.transitionLimit = normalizePositiveInt(config.transitionLimit, 100);
    this.allowedPlaces = normalizeAllowedPlaces(config.allowedPlaces);
    this.timeZone = normalizeText(config.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    this.now = now;
    this.server = null;
    this.state = createEmptyState();
    this.ensureParentDirectory();
    this.load();
  }

  ensureParentDirectory() {
    if (this.filePath) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    }
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.state = normalizeState(parsed, {
        allowedPlaces: this.allowedPlaces,
        historyLimit: this.historyLimit,
        transitionLimit: this.transitionLimit,
      });
      if (containsPreciseLocation(parsed) || parsed?.privacyMode !== "semantic_places_only") {
        this.save();
      }
    } catch {
      this.state = createEmptyState();
    }
    return this.state;
  }

  save() {
    fs.writeFileSync(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
  }

  appendObservation(input = {}) {
    this.load();
    const placeTag = normalizePlaceTag(input.placeTag, this.allowedPlaces);
    const action = normalizeText(input.action).toLowerCase();
    if (!placeTag) {
      throw new Error("placeTag must be an allowed semantic place");
    }
    if (!ACTIONS.has(action)) {
      throw new Error("action must be arrive, leave, or update");
    }
    const timestamp = normalizeIsoTime(input.timestamp) || this.now().toISOString();
    const receivedAt = normalizeIsoTime(input.receivedAt) || this.now().toISOString();
    const point = {
      id: crypto.randomUUID(),
      placeTag,
      action,
      timestamp,
      receivedAt,
      trigger: `${action}_${placeTag}`,
    };

    let movementEvent = null;
    if (action === "leave") {
      movementEvent = this.transitionTo("transit", timestamp);
    } else {
      movementEvent = this.transitionTo(placeTag, timestamp);
    }
    this.save();
    return {
      point,
      currentStay: this.getCurrentStayForOutput({ reload: false }),
      movementEvent: movementEvent ? serializeTransition(movementEvent, this.timeZone) : null,
    };
  }

  transitionTo(placeTag, timestamp) {
    const current = this.state.currentStay;
    if (current?.placeTag === placeTag) {
      current.lastSeenAt = maxIso(current.lastSeenAt, timestamp);
      current.sampleCount += 1;
      return null;
    }

    const previousTag = current?.placeTag || "unknown";
    if (current) {
      const closed = { ...current, leftAt: timestamp, lastSeenAt: maxIso(current.lastSeenAt, timestamp) };
      this.state.recentStays.push(closed);
      this.state.recentStays = this.state.recentStays.slice(-this.historyLimit);
    }
    this.state.currentStay = {
      id: crypto.randomUUID(),
      placeTag,
      enteredAt: timestamp,
      lastSeenAt: timestamp,
      sampleCount: 1,
    };
    if (previousTag === placeTag) {
      return null;
    }
    const transition = {
      id: crypto.randomUUID(),
      fromPlaceTag: previousTag,
      toPlaceTag: placeTag,
      movedAt: timestamp,
    };
    this.state.recentMovementEvents.push(transition);
    this.state.recentMovementEvents = this.state.recentMovementEvents.slice(-this.transitionLimit);
    return transition;
  }

  getCurrentStay() {
    this.load();
    return this.state.currentStay ? { ...this.state.currentStay } : null;
  }

  listRecentStays({ limit = 20 } = {}) {
    this.load();
    return this.state.recentStays.slice(-normalizePositiveInt(limit, 20)).reverse().map((stay) => ({ ...stay }));
  }

  listRecentMovementEvents({ limit = 20 } = {}) {
    this.load();
    return this.state.recentMovementEvents.slice(-normalizePositiveInt(limit, 20)).reverse().map((event) => ({ ...event }));
  }

  getCurrentStayForOutput({ reload = true } = {}) {
    const stay = reload ? this.getCurrentStay() : this.state.currentStay;
    return stay ? serializeStay(stay, this.timeZone, this.now().toISOString()) : null;
  }

  getRecentStaysForOutput({ limit = 20 } = {}) {
    return {
      currentStay: this.getCurrentStayForOutput(),
      recentStays: this.listRecentStays({ limit }).map((stay) => serializeStay(stay, this.timeZone)),
    };
  }

  getRecentMovesForOutput({ limit = 20 } = {}) {
    return {
      currentStay: this.getCurrentStayForOutput(),
      recentMovementEvents: this.listRecentMovementEvents({ limit })
        .map((event) => serializeTransition(event, this.timeZone)),
    };
  }

  getSnapshot({ stayLimit = 5, moveLimit = 5 } = {}) {
    return {
      privacyMode: "semantic_places_only",
      currentStay: this.getCurrentStayForOutput(),
      recentStays: this.listRecentStays({ limit: stayLimit }).map((stay) => serializeStay(stay, this.timeZone)),
      recentMovementEvents: this.listRecentMovementEvents({ limit: moveLimit })
        .map((event) => serializeTransition(event, this.timeZone)),
    };
  }

  getSummary({ range = "day" } = {}) {
    const normalizedRange = ["day", "week", "month"].includes(normalizeText(range)) ? normalizeText(range) : "day";
    const windowMs = normalizedRange === "month" ? 30 * 86400000 : normalizedRange === "week" ? 7 * 86400000 : 86400000;
    const endMs = this.now().getTime();
    const startMs = endMs - windowMs;
    const currentStay = this.getCurrentStay();
    const stays = [currentStay, ...this.listRecentStays({ limit: this.historyLimit })]
      .filter(Boolean)
      .filter((stay) => overlaps(stay, startMs, endMs));
    const events = this.listRecentMovementEvents({ limit: this.transitionLimit })
      .filter((event) => {
        const at = Date.parse(event.movedAt || "");
        return Number.isFinite(at) && at >= startMs && at <= endMs;
      });
    const byPlace = new Map();
    for (const stay of stays) {
      const current = byPlace.get(stay.placeTag) || { placeTag: stay.placeTag, stayCount: 0, durationMs: 0 };
      current.stayCount += 1;
      current.durationMs += clippedDuration(stay, startMs, endMs);
      byPlace.set(stay.placeTag, current);
    }
    return {
      privacyMode: "semantic_places_only",
      range: normalizedRange,
      currentStay: currentStay ? serializeStay(currentStay, this.timeZone, this.now().toISOString()) : null,
      mobilityState: { state: currentStay?.placeTag === "transit" ? "moving" : currentStay ? "staying" : "unknown" },
      stayCount: stays.length,
      moveCount: events.length,
      knownPlaces: Array.from(byPlace.values()).map((entry) => ({
        placeTag: entry.placeTag,
        stayCount: entry.stayCount,
        durationMinutes: Math.round(entry.durationMs / 60000),
        durationText: formatDuration(entry.durationMs),
      })),
    };
  }

  async startServer({
    host,
    port,
    token,
    weatherRiskService = null,
    habitEventService = null,
    onAccepted,
    onWeatherRiskAccepted,
    onHabitEventAccepted,
  } = {}) {
    if (this.server) {
      return this.server;
    }
    const resolvedToken = normalizeText(token) || normalizeText(this.config.token);
    if (!resolvedToken) {
      throw new Error("CYBERBOSS_LOCATION_TOKEN is required");
    }
    this.server = await startSemanticLocationIngestServer({
      service: this,
      weatherRiskService,
      habitEventService,
      token: resolvedToken,
      host: normalizeText(host) || normalizeText(this.config.host) || "127.0.0.1",
      port: normalizePositiveInt(port, this.config.port || 4318),
      onAccepted,
      onWeatherRiskAccepted,
      onHabitEventAccepted,
    });
    return this.server;
  }

  async closeServer() {
    if (!this.server) {
      return;
    }
    const server = this.server;
    this.server = null;
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function createEmptyState() {
  return {
    schemaVersion: 2,
    privacyMode: "semantic_places_only",
    currentStay: null,
    recentStays: [],
    recentMovementEvents: [],
  };
}

function normalizeState(parsed, { allowedPlaces, historyLimit, transitionLimit }) {
  const state = createEmptyState();
  state.currentStay = normalizeStay(parsed?.currentStay, allowedPlaces);
  state.recentStays = (Array.isArray(parsed?.recentStays) ? parsed.recentStays : [])
    .map((stay) => normalizeStay(stay, allowedPlaces))
    .filter(Boolean)
    .slice(-historyLimit);
  state.recentMovementEvents = (Array.isArray(parsed?.recentMovementEvents) ? parsed.recentMovementEvents : [])
    .map((event) => normalizeTransition(event, allowedPlaces))
    .filter(Boolean)
    .slice(-transitionLimit);
  return state;
}

function normalizeStay(value, allowedPlaces) {
  if (!value || typeof value !== "object") return null;
  const placeTag = normalizePlaceTag(value.placeTag, allowedPlaces);
  const enteredAt = normalizeIsoTime(value.enteredAt);
  const lastSeenAt = normalizeIsoTime(value.lastSeenAt) || enteredAt;
  if (!placeTag || !enteredAt || !lastSeenAt) return null;
  const stay = {
    id: normalizeText(value.id) || crypto.randomUUID(),
    placeTag,
    enteredAt,
    lastSeenAt,
    sampleCount: normalizePositiveInt(value.sampleCount, 1),
  };
  const leftAt = normalizeIsoTime(value.leftAt);
  if (leftAt) stay.leftAt = leftAt;
  return stay;
}

function normalizeTransition(value, allowedPlaces) {
  if (!value || typeof value !== "object") return null;
  const fromPlaceTag = normalizePlaceTag(value.fromPlaceTag, allowedPlaces);
  const toPlaceTag = normalizePlaceTag(value.toPlaceTag, allowedPlaces);
  const movedAt = normalizeIsoTime(value.movedAt);
  if (!fromPlaceTag || !toPlaceTag || !movedAt) return null;
  return { id: normalizeText(value.id) || crypto.randomUUID(), fromPlaceTag, toPlaceTag, movedAt };
}

function serializeStay(stay, timeZone, currentTime = "") {
  const end = stay.leftAt || normalizeIsoTime(currentTime) || stay.lastSeenAt;
  const durationMs = Math.max(0, Date.parse(end) - Date.parse(stay.enteredAt));
  return {
    id: stay.id,
    placeTag: stay.placeTag,
    enteredAt: stay.enteredAt,
    enteredAtLocal: formatLocal(stay.enteredAt, timeZone),
    lastSeenAt: stay.lastSeenAt,
    lastSeenAtLocal: formatLocal(stay.lastSeenAt, timeZone),
    ...(stay.leftAt ? { leftAt: stay.leftAt, leftAtLocal: formatLocal(stay.leftAt, timeZone) } : {}),
    sampleCount: stay.sampleCount,
    durationMinutes: Math.round(durationMs / 60000),
    durationText: formatDuration(durationMs),
  };
}

function serializeTransition(event, timeZone) {
  return {
    id: event.id,
    fromPlaceTag: event.fromPlaceTag,
    toPlaceTag: event.toPlaceTag,
    movedAt: event.movedAt,
    movedAtLocal: formatLocal(event.movedAt, timeZone),
  };
}

function normalizeAllowedPlaces(value) {
  const items = Array.isArray(value) ? value : [];
  const normalized = items.map((item) => normalizeText(item).toLowerCase()).filter((item) => /^[a-z][a-z0-9_-]{0,31}$/.test(item));
  return new Set(normalized.length ? [...normalized, "transit", "other", "unknown"] : DEFAULT_PLACES);
}

function normalizePlaceTag(value, allowedPlaces) {
  const normalized = normalizeText(value).toLowerCase();
  return allowedPlaces.has(normalized) ? normalized : "";
}

function normalizeIsoTime(value) {
  const parsed = Date.parse(normalizeText(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

function maxIso(left, right) {
  return Date.parse(left || "") >= Date.parse(right || "") ? left : right;
}

function overlaps(stay, startMs, endMs) {
  const start = Date.parse(stay.enteredAt || "");
  const end = Date.parse(stay.leftAt || stay.lastSeenAt || "");
  return Number.isFinite(start) && Number.isFinite(end) && start <= endMs && end >= startMs;
}

function clippedDuration(stay, startMs, endMs) {
  const start = Math.max(startMs, Date.parse(stay.enteredAt || ""));
  const end = Math.min(endMs, Date.parse(stay.leftAt || stay.lastSeenAt || ""));
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
}

function formatLocal(value, timeZone) {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(value)).replace(/\//g, "-");
  } catch {
    return value;
  }
}

function formatDuration(durationMs) {
  const minutes = Math.max(0, Math.round((Number(durationMs) || 0) / 60000));
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return [hours ? `${hours}h` : "", remainder || !hours ? `${remainder}m` : ""].filter(Boolean).join(" ");
}

function normalizePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function containsPreciseLocation(value) {
  const forbidden = new Set([
    "latitude", "longitude", "lat", "lng", "lon", "address", "centerLat", "centerLng",
    "fromCenterLat", "fromCenterLng", "toCenterLat", "toCenterLng", "distanceMeters",
    "coordinates", "location", "postalAddress", "horizontalAccuracy", "horizontalAccuracyMeters",
    "accuracy", "altitude", "speed", "course", "floor", "region", "geohash",
    "remoteAddress", "userAgent", "deviceName", "shortcutName", "notes",
  ]);
  let found = false;
  const visit = (candidate) => {
    if (found || !candidate || typeof candidate !== "object") return;
    for (const [key, child] of Object.entries(candidate)) {
      if (forbidden.has(key)) {
        found = true;
        return;
      }
      visit(child);
    }
  };
  visit(value);
  return found;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { SemanticLocationService, DEFAULT_PLACES };
