const fs = require("fs");
const path = require("path");
const { emitProactiveMessage } = require("./pet-events");

class ProactiveContactStore {
  constructor({ filePath, maxUnanswered = 3, minIntervalMinutes = 45 }) {
    this.filePath = filePath;
    this.maxUnanswered = normalizePositiveInteger(maxUnanswered, 3);
    this.minIntervalMs = normalizeNonNegativeNumber(minIntervalMinutes, 45) * 60_000;
    this.state = { contacts: {} };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.state = {
        contacts: parsed?.contacts && typeof parsed.contacts === "object" ? parsed.contacts : {},
      };
    } catch {
      this.state = { contacts: {} };
    }
  }

  save() {
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2));
  }

  recordUserMessage({ accountId, senderId, at = new Date() }) {
    return this.updateContact(accountId, senderId, {
      lastUserMessageAt: normalizeIsoTime(at),
      unansweredProactiveCount: 0,
      pendingItems: {},
    });
  }

  // `alert` is carried for the pet surface only (D63): it marks a message that
  // needs her now, as opposed to ambient conversation. It has no effect on
  // spacing, budgets, or any other behavior in this store.
  recordProactiveMessage({ accountId, senderId, kind = "checkin", context = "", at = new Date(), alert = false }) {
    this.load();
    const current = this.state.contacts[buildContactKey(accountId, senderId)] || {};
    const normalizedKind = normalizeText(kind) || "checkin";
    const item = resolvePendingItem(current, normalizedKind);
    const samePendingItem = parseTime(item.lastProactiveMessageAt)
      && parseTime(current.lastUserMessageAt) <= parseTime(item.lastProactiveMessageAt);
    const unansweredCount = samePendingItem ? resolveUnansweredCount(item) : 0;
    const proactiveAt = normalizeIsoTime(at);
    const proactiveContext = normalizeText(context)
      || normalizeText(item.lastProactiveContext)
      || normalizeText(current.lastProactiveContext);
    // Every proactive contact, from any store instance, is one pet event: the
    // desktop pet may mirror the message that was just sent (D62).
    emitProactiveMessage({ kind: normalizedKind, alert });
    return this.updateContact(accountId, senderId, {
      lastProactiveMessageAt: proactiveAt,
      lastProactiveKind: normalizedKind,
      lastProactiveContext: proactiveContext,
      unansweredProactiveCount: unansweredCount + 1,
      pendingItems: {
        ...normalizePendingItems(current.pendingItems),
        [normalizedKind]: {
          lastProactiveMessageAt: proactiveAt,
          lastProactiveContext: proactiveContext,
          unansweredProactiveCount: unansweredCount + 1,
        },
      },
    });
  }

  getContact({ accountId, senderId }) {
    this.load();
    const contact = this.state.contacts[buildContactKey(accountId, senderId)];
    return contact ? { ...contact, unansweredProactiveCount: resolveUnansweredCount(contact) } : null;
  }

  /**
   * `minIntervalMinutesOverride` lets a genuinely tighter case run on its own
   * clock (D31). The ambient 45-minute floor exists so "you came to mind"
   * messages do not crowd each other; use the shorter interval only when the user
   * asked to be held to and then walked back from. The unanswered budget is
   * NOT overridable: if she has stopped replying entirely, every kind stops.
   */
  canSendProactive({ accountId, senderId, kind = "", at = new Date(), minIntervalMinutesOverride = 0 }) {
    this.load();
    const contact = this.state.contacts[buildContactKey(accountId, senderId)] || {};
    const normalizedKind = normalizeText(kind) || "checkin";
    const lastProactive = parseTime(contact.lastProactiveMessageAt);
    const override = Number(minIntervalMinutesOverride);
    const minIntervalMs = Number.isFinite(override) && override > 0
      ? Math.min(this.minIntervalMs, override * 60 * 1000)
      : this.minIntervalMs;
    if (!lastProactive) {
      return true;
    }
    if (parseTime(contact.lastUserMessageAt) > lastProactive) {
      return true;
    }
    if (parseTime(at) - lastProactive < minIntervalMs) {
      return false;
    }
    return resolveUnansweredCount(resolvePendingItem(contact, normalizedKind)) < this.maxUnanswered;
  }

  updateContact(accountId, senderId, patch) {
    this.load();
    const key = buildContactKey(accountId, senderId);
    if (!key) {
      return null;
    }
    this.state.contacts[key] = {
      ...(this.state.contacts[key] || {}),
      ...patch,
    };
    this.save();
    return { ...this.state.contacts[key] };
  }
}

function buildContactKey(accountId, senderId) {
  const account = normalizeText(accountId);
  const sender = normalizeText(senderId);
  return account && sender ? `${account}:${sender}` : "";
}

function normalizeIsoTime(value) {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function parseTime(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  const parsed = Date.parse(normalizeText(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveUnansweredCount(contact) {
  const stored = Number(contact?.unansweredProactiveCount);
  if (Number.isFinite(stored) && stored >= 0) {
    return Math.floor(stored);
  }
  const lastProactive = parseTime(contact?.lastProactiveMessageAt);
  return lastProactive && parseTime(contact?.lastUserMessageAt) <= lastProactive ? 1 : 0;
}

function resolvePendingItem(contact, kind) {
  const normalizedKind = normalizeText(kind) || "checkin";
  const items = normalizePendingItems(contact?.pendingItems);
  if (items[normalizedKind]) {
    return items[normalizedKind];
  }
  if (normalizeText(contact?.lastProactiveKind) === normalizedKind) {
    return {
      lastProactiveMessageAt: contact.lastProactiveMessageAt,
      lastProactiveContext: contact.lastProactiveContext,
      unansweredProactiveCount: resolveUnansweredCount(contact),
    };
  }
  return {};
}

function normalizePendingItems(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizePositiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function normalizeNonNegativeNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { ProactiveContactStore };
