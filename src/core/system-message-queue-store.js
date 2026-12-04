const fs = require("fs");
const path = require("path");

// Undeliverable messages must not block the queue head forever: expire them
// after MAX_AGE and move them to a dead-letter file next to the queue file.
const SYSTEM_MESSAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEAD_LETTER_MAX_ENTRIES = 200;

class SystemMessageQueueStore {
  constructor({ filePath, maxAgeMs = SYSTEM_MESSAGE_MAX_AGE_MS }) {
    this.filePath = filePath;
    this.deadLetterFilePath = path.join(path.dirname(filePath), "system-message-dead-letter.json");
    this.maxAgeMs = maxAgeMs;
    this.state = { messages: [] };
    this.ensureParentDirectory();
    this.load();
  }

  ensureParentDirectory() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      this.state = {
        messages: messages
          .map(normalizeSystemMessage)
          .filter(Boolean)
          .sort(compareSystemMessages),
      };
    } catch {
      this.state = { messages: [] };
    }
    this.pruneExpired();
  }

  pruneExpired() {
    if (!Number.isFinite(this.maxAgeMs) || this.maxAgeMs <= 0) {
      return;
    }
    const cutoff = Date.now() - this.maxAgeMs;
    const kept = [];
    const expired = [];
    for (const message of this.state.messages) {
      const createdMs = Date.parse(message.createdAt) || 0;
      if (createdMs < cutoff) {
        expired.push(message);
      } else {
        kept.push(message);
      }
    }
    if (expired.length) {
      this.state.messages = kept;
      this.deadLetter(expired, "expired");
      this.save();
      console.error(`[cyberboss] system message queue: expired ${expired.length} message(s) older than ${Math.round(this.maxAgeMs / 3600000)}h`);
    }
  }

  deadLetter(messages, reason) {
    const list = Array.isArray(messages) ? messages : [messages];
    let existing = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.deadLetterFilePath, "utf8"));
      existing = Array.isArray(parsed?.messages) ? parsed.messages : [];
    } catch {
      existing = [];
    }
    const droppedAt = new Date().toISOString();
    for (const message of list) {
      existing.push({ ...message, deadLetterReason: reason, droppedAt });
    }
    const trimmed = existing.slice(-DEAD_LETTER_MAX_ENTRIES);
    try {
      fs.writeFileSync(this.deadLetterFilePath, JSON.stringify({ messages: trimmed }, null, 2));
    } catch (error) {
      console.error("[cyberboss] system message dead-letter write failed:", error);
    }
  }

  save() {
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2));
  }

  enqueue(message) {
    this.load();
    const normalized = normalizeSystemMessage(message);
    if (!normalized) {
      throw new Error("invalid system message");
    }
    this.state.messages.push(normalized);
    this.state.messages.sort(compareSystemMessages);
    this.save();
    return normalized;
  }

  drainForAccount(accountId) {
    this.load();
    const normalizedAccountId = normalizeText(accountId);
    const drained = [];
    const pending = [];

    for (const message of this.state.messages) {
      if (message.accountId === normalizedAccountId) {
        drained.push(message);
      } else {
        pending.push(message);
      }
    }

    if (drained.length) {
      this.state.messages = pending;
      this.save();
    }

    return drained;
  }

  hasPendingForAccount(accountId) {
    this.load();
    const normalizedAccountId = normalizeText(accountId);
    return this.state.messages.some((message) => message.accountId === normalizedAccountId);
  }
}

function normalizeSystemMessage(message) {
  if (!message || typeof message !== "object") {
    return null;
  }

  const id = normalizeText(message.id);
  const accountId = normalizeText(message.accountId);
  const senderId = normalizeText(message.senderId);
  const workspaceRoot = normalizeText(message.workspaceRoot);
  const text = normalizeText(message.text);
  const createdAt = normalizeIsoTime(message.createdAt);

  if (!id || !accountId || !senderId || !workspaceRoot || !text) {
    return null;
  }

  const attempts = Number(message.attempts);
  return {
    id,
    accountId,
    senderId,
    workspaceRoot,
    text,
    createdAt: createdAt || new Date().toISOString(),
    attempts: Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0,
  };
}

function normalizeIsoTime(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    return "";
  }
  return new Date(parsed).toISOString();
}

function compareSystemMessages(left, right) {
  const leftTime = Date.parse(left?.createdAt || "") || 0;
  const rightTime = Date.parse(right?.createdAt || "") || 0;
  if (leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  return String(left?.id || "").localeCompare(String(right?.id || ""));
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { SystemMessageQueueStore };
