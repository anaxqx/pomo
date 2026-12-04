const fs = require("fs");
const path = require("path");

const ALLOWED_RISKS = new Set(["rain_soon", "uv_protection", "overnight_rain"]);
const DEFAULT_COOLDOWNS_MS = {
  rain_soon: 3 * 60 * 60 * 1000,
  uv_protection: 12 * 60 * 60 * 1000,
  overnight_rain: 12 * 60 * 60 * 1000,
};

class WeatherRiskService {
  constructor({ filePath = "", now = () => new Date() } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.state = { schemaVersion: 1, lastSentAtByRisk: {} };
    this.ensureParentDirectory();
    this.load();
  }

  ensureParentDirectory() {
    if (this.filePath) fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      const source = parsed?.lastSentAtByRisk && typeof parsed.lastSentAtByRisk === "object"
        ? parsed.lastSentAtByRisk
        : {};
      this.state = { schemaVersion: 1, lastSentAtByRisk: {} };
      for (const risk of ALLOWED_RISKS) {
        const timestamp = normalizeIsoTime(source[risk]);
        if (timestamp) this.state.lastSentAtByRisk[risk] = timestamp;
      }
    } catch {
      this.state = { schemaVersion: 1, lastSentAtByRisk: {} };
    }
    return this.state;
  }

  // Rain timing details are optional and only ever supplied in-process by the
  // scheduled Mac-side check (D56). The HTTP ingest path never passes it, so
  // the phone's strict field contract is unchanged.
  accept({ risks, timestamp = "", details = null } = {}) {
    this.load();
    const sourceRisks = Array.isArray(risks) ? risks : [];
    const normalizedInput = sourceRisks.map((risk) => normalizeText(risk).toLowerCase());
    if (
      !normalizedInput.length
      || normalizedInput.length > ALLOWED_RISKS.size
      || normalizedInput.some((risk) => !ALLOWED_RISKS.has(risk))
    ) {
      throw new Error("risks must contain one to three allowed weather risk labels");
    }
    const normalizedRisks = Array.from(new Set(normalizedInput));
    const acceptedAt = normalizeIsoTime(timestamp) || this.now().toISOString();
    const acceptedMs = Date.parse(acceptedAt);
    const notifyRisks = normalizedRisks.filter((risk) => {
      const previousMs = Date.parse(this.state.lastSentAtByRisk[risk] || "");
      return !Number.isFinite(previousMs) || acceptedMs - previousMs >= DEFAULT_COOLDOWNS_MS[risk];
    });
    if (notifyRisks.length) {
      for (const risk of notifyRisks) this.state.lastSentAtByRisk[risk] = acceptedAt;
      this.save();
    }
    return {
      privacyMode: "risk_labels_only",
      acceptedRisks: normalizedRisks,
      notifyRisks,
      notificationText: buildNotificationText(notifyRisks, details),
      acceptedAt,
    };
  }

  save() {
    fs.writeFileSync(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
  }
}

function buildNotificationText(risks, details = null) {
  const set = new Set(Array.isArray(risks) ? risks : []);
  const rainClock = formatLocalClock(details?.rainAtLocal);
  const rainDuration = formatRainDuration(details?.rainDurationHours);
  const parts = [];
  if (set.has("rain_soon")) {
    parts.push(rainClock
      ? `${rainClock} 前后可能下雨${rainDuration ? `，预计持续${rainDuration}` : ""}，在家记得关窗，需要出门就带伞`
      : "未来一两小时可能下雨，在家记得关窗，需要出门就带伞");
  }
  if (set.has("uv_protection")) parts.push("紫外线达到需要防护的程度，记得防晒");
  if (set.has("overnight_rain")) {
    parts.push(rainClock ? `今晚 ${rainClock} 前后可能下雨，睡前记得关窗` : "今晚可能下雨，睡前记得关窗");
  }
  return parts.length ? `🌦️ ${parts.join("；")}。` : "";
}

// Open-Meteo returns local wall-clock stamps like "2026-08-18T17:00"; keep only
// HH:MM. Anything unexpected degrades to no time rather than a wrong one.
function formatLocalClock(value) {
  const match = /T([01]\d|2[0-3]):([0-5]\d)/.exec(normalizeText(value));
  return match ? `${match[1]}:${match[2]}` : "";
}

function formatRainDuration(value) {
  const hours = Number(value);
  if (!Number.isInteger(hours) || hours < 1 || hours > 24) return "";
  return `约 ${hours} 小时`;
}

function normalizeIsoTime(value) {
  const parsed = Date.parse(normalizeText(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { ALLOWED_RISKS, WeatherRiskService, buildNotificationText };
