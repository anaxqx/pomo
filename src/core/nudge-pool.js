const fs = require("fs");
const path = require("path");

// Agent-authored nudge message pool: the agent refreshes these variants
// weekly in its own voice (persona at zero marginal tokens), and the
// deterministic poller picks one at send time. Only the TEXT is pooled —
// buttons stay code-defined. Keys are "<rule>" or "<rule>:<tier>", values
// are arrays of strings with optional {reason} and {task} slots.
const MAX_VARIANTS_PER_KEY = 10;
const MAX_MESSAGE_LENGTH = 300;

class NudgePool {
  constructor({ filePath }) {
    this.filePath = filePath;
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return normalizePool(parsed);
    } catch {
      return { updatedAt: "", messages: {} };
    }
  }

  save({ messages, updatedAt = new Date().toISOString() } = {}) {
    const normalized = normalizePool({ messages, updatedAt });
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
    return normalized;
  }

  // Pick a variant for "<rule>:<tier>", falling back to "<rule>". Returns ""
  // when the pool has nothing, so callers keep their built-in template.
  pick({ rule, tier = "", slots = {}, random = Math.random }) {
    const pool = this.load();
    const keys = [tier ? `${rule}:${tier}` : "", rule].filter(Boolean);
    for (const key of keys) {
      const variants = pool.messages[key];
      if (Array.isArray(variants) && variants.length) {
        const template = variants[Math.floor(random() * variants.length) % variants.length];
        const filled = fillSlots(template, slots);
        // A pooled sentence with an unresolved slot is worse than the built-in
        // fallback: it displays unresolved placeholders such as "{task}".
        // Skip it and let the caller use a fully grounded template instead.
        if (!/\{\w+\}/.test(filled)) {
          return filled;
        }
      }
    }
    return "";
  }
}

function fillSlots(template, slots) {
  return String(template).replace(/\{(\w+)\}/g, (match, name) => {
    const value = slots[name];
    return value == null || value === "" ? match : String(value);
  });
}

function normalizePool(raw) {
  const messages = {};
  const source = raw && typeof raw.messages === "object" && !Array.isArray(raw.messages)
    ? raw.messages
    : {};
  for (const [key, value] of Object.entries(source)) {
    const normalizedKey = String(key || "").trim();
    if (!normalizedKey || !Array.isArray(value)) {
      continue;
    }
    const variants = value
      .map((entry) => String(entry ?? "").trim())
      .filter(Boolean)
      .map((entry) => entry.slice(0, MAX_MESSAGE_LENGTH))
      .slice(0, MAX_VARIANTS_PER_KEY);
    if (variants.length) {
      messages[normalizedKey] = variants;
    }
  }
  return {
    updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : "",
    messages,
  };
}

module.exports = { NudgePool, MAX_VARIANTS_PER_KEY, MAX_MESSAGE_LENGTH };
