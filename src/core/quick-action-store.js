const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MAX_ENTRIES = 100;
const ENTRY_TTL_MS = 24 * 60 * 60 * 1000;

// Maps short nudge ids (safe for Telegram's 64-byte callback_data) to the
// context needed to resolve a button tap deterministically later.
class QuickActionStore {
  constructor({ filePath }) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return parsed?.nudges && typeof parsed.nudges === "object" ? parsed.nudges : {};
    } catch {
      return {};
    }
  }

  save(nudges) {
    fs.writeFileSync(this.filePath, JSON.stringify({ nudges }, null, 2));
  }

  register(context = {}, now = new Date()) {
    const nudges = this.prune(this.load(), now);
    const id = crypto.randomBytes(4).toString("hex");
    nudges[id] = {
      ruleKey: normalizeText(context.ruleKey),
      cooldownKey: normalizeText(context.cooldownKey),
      tier: normalizeText(context.tier),
      taskId: normalizeText(context.taskId),
      sessionId: normalizeText(context.sessionId),
      reason: normalizeText(context.reason).slice(0, 500),
      createdAt: now.toISOString(),
    };
    this.save(nudges);
    return id;
  }

  get(id, now = new Date()) {
    const nudges = this.load();
    const entry = nudges[normalizeText(id)];
    if (!entry) {
      return null;
    }
    const createdMs = Date.parse(entry.createdAt || "");
    if (Number.isFinite(createdMs) && now.getTime() - createdMs > ENTRY_TTL_MS) {
      return null;
    }
    return entry;
  }

  prune(nudges, now = new Date()) {
    const entries = Object.entries(nudges)
      .filter(([, entry]) => {
        const createdMs = Date.parse(entry?.createdAt || "");
        return Number.isFinite(createdMs) && now.getTime() - createdMs <= ENTRY_TTL_MS;
      })
      .sort(([, a], [, b]) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    while (entries.length >= MAX_ENTRIES) {
      entries.shift();
    }
    return Object.fromEntries(entries);
  }
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { QuickActionStore };
