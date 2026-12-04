const fs = require("fs");
const path = require("path");

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEAD_LETTER_MAX_ENTRIES = 200;

class OutboundDeliveryQueueStore {
  constructor({ filePath, maxAgeMs = DEFAULT_MAX_AGE_MS }) {
    this.filePath = filePath;
    this.deadLetterFilePath = path.join(path.dirname(filePath), "outbound-delivery-dead-letter.json");
    this.maxAgeMs = maxAgeMs;
    this.state = { messages: [] };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.state = {
        messages: (Array.isArray(parsed?.messages) ? parsed.messages : [])
          .map(normalizeMessage)
          .filter(Boolean)
          .sort(compareMessages),
      };
    } catch {
      this.state = { messages: [] };
    }
    this.pruneExpired();
  }

  save() {
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2));
  }

  enqueue(message) {
    this.load();
    const normalized = normalizeMessage(message);
    if (!normalized) {
      throw new Error("invalid outbound delivery");
    }
    if (!this.state.messages.some((entry) => entry.id === normalized.id)) {
      this.state.messages.push(normalized);
      this.state.messages.sort(compareMessages);
      this.save();
    }
    return normalized;
  }

  listDueForAccount(accountId, at = new Date(), limit = 10) {
    this.load();
    const account = normalizeText(accountId);
    const nowMs = parseTime(at);
    return this.state.messages
      .filter((message) => message.accountId === account && parseTime(message.nextAttemptAt) <= nowMs)
      .slice(0, normalizeLimit(limit));
  }

  hasPendingForAccount(accountId) {
    this.load();
    const account = normalizeText(accountId);
    return this.state.messages.some((message) => message.accountId === account);
  }

  peekNextDueAtMs(accountId) {
    this.load();
    const account = normalizeText(accountId);
    const next = this.state.messages.find((message) => message.accountId === account);
    return next ? parseTime(next.nextAttemptAt) : 0;
  }

  complete(id) {
    this.load();
    const normalizedId = normalizeText(id);
    const next = this.state.messages.filter((message) => message.id !== normalizedId);
    if (next.length === this.state.messages.length) {
      return false;
    }
    this.state.messages = next;
    this.save();
    return true;
  }

  retry(id, { error = "", nextAttemptAt = new Date(), maxAttempts = 50 } = {}) {
    this.load();
    const normalizedId = normalizeText(id);
    const index = this.state.messages.findIndex((message) => message.id === normalizedId);
    if (index < 0) {
      return null;
    }
    const current = this.state.messages[index];
    const attempts = current.attempts + 1;
    if (attempts >= maxAttempts) {
      this.deadLetter([{ ...current, attempts, lastError: normalizeText(error) }], "max_delivery_attempts");
      this.state.messages.splice(index, 1);
      this.save();
      return null;
    }
    const updated = {
      ...current,
      attempts,
      nextAttemptAt: normalizeIsoTime(nextAttemptAt) || new Date().toISOString(),
      lastError: normalizeText(error),
    };
    this.state.messages[index] = updated;
    this.state.messages.sort(compareMessages);
    this.save();
    return updated;
  }

  pruneExpired() {
    if (!Number.isFinite(this.maxAgeMs) || this.maxAgeMs <= 0) {
      return;
    }
    const cutoff = Date.now() - this.maxAgeMs;
    const expired = this.state.messages.filter((message) => parseTime(message.createdAt) < cutoff);
    if (!expired.length) {
      return;
    }
    const expiredIds = new Set(expired.map((message) => message.id));
    this.state.messages = this.state.messages.filter((message) => !expiredIds.has(message.id));
    this.deadLetter(expired, "expired");
    this.save();
  }

  deadLetter(messages, reason) {
    let existing = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.deadLetterFilePath, "utf8"));
      existing = Array.isArray(parsed?.messages) ? parsed.messages : [];
    } catch {
      existing = [];
    }
    const droppedAt = new Date().toISOString();
    const next = [
      ...existing,
      ...messages.map((message) => ({ ...message, deadLetterReason: reason, droppedAt })),
    ].slice(-DEAD_LETTER_MAX_ENTRIES);
    fs.writeFileSync(this.deadLetterFilePath, JSON.stringify({ messages: next }, null, 2));
  }
}

function normalizeMessage(message) {
  if (!message || typeof message !== "object") {
    return null;
  }
  const id = normalizeText(message.id);
  const accountId = normalizeText(message.accountId);
  const senderId = normalizeText(message.senderId);
  const text = normalizeText(message.text);
  if (!id || !accountId || !senderId || !text) {
    return null;
  }
  const createdAt = normalizeIsoTime(message.createdAt) || new Date().toISOString();
  const attempts = Number(message.attempts);
  return {
    id,
    accountId,
    senderId,
    text,
    preserveBlock: message.preserveBlock === true,
    kind: normalizeText(message.kind) || "plain_reply",
    threadId: normalizeText(message.threadId),
    createdAt,
    nextAttemptAt: normalizeIsoTime(message.nextAttemptAt) || createdAt,
    attempts: Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0,
    lastError: normalizeText(message.lastError),
  };
}

function compareMessages(left, right) {
  const timeDifference = parseTime(left?.nextAttemptAt) - parseTime(right?.nextAttemptAt);
  return timeDifference || String(left?.id || "").localeCompare(String(right?.id || ""));
}

function normalizeLimit(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : 10;
}

function normalizeIsoTime(value) {
  const time = parseTime(value);
  return time > 0 ? new Date(time).toISOString() : "";
}

function parseTime(value) {
  if (value instanceof Date) {
    return value.getTime();
  }
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { OutboundDeliveryQueueStore };
