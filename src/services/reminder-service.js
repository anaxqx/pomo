const crypto = require("crypto");

const { resolveChannelAccount } = require("../adapters/channel/resolve-account");
const { loadPersistedContextTokens } = require("../adapters/channel/weixin/context-token-store");
const { ReminderQueueStore } = require("../adapters/channel/weixin/reminder-queue-store");
const { resolvePreferredSenderId } = require("../core/default-targets");
const { resolveBodyInput } = require("./text-input");

const DELAY_UNIT_MS = {
  s: 1_000,
  m: 60_000,
  h: 60 * 60_000,
  d: 24 * 60 * 60_000,
};

class ReminderService {
  constructor({ config, sessionStore }) {
    this.config = config;
    this.sessionStore = sessionStore;
    this.queue = new ReminderQueueStore({ filePath: config.reminderQueueFile });
  }

  async create({
    delay = "",
    delayMinutes = undefined,
    at = "",
    dueAt = "",
    text = "",
    textFile = "",
    userId = "",
  } = {}, context = {}) {
    const body = await resolveBodyInput({ text, textFile });
    if (!body) {
      throw new Error("Reminder text cannot be empty. Pass text or textFile.");
    }

    const dueAtMs = resolveDueAtMs({
      delay,
      delayMinutes,
      at,
      dueAt,
      timeZone: this.config.timeZone,
    });
    if (!Number.isFinite(dueAtMs) || dueAtMs <= Date.now()) {
      throw new Error("Missing a valid time. Use delayMinutes or an ISO dueAt with an offset.");
    }

    const delivery = this.resolveDelivery(context, userId);

    const reminder = this.queue.enqueue({
      id: crypto.randomUUID(),
      ...delivery,
      text: body,
      dueAtMs,
      createdAt: new Date().toISOString(),
    });
    return reminder;
  }

  preparePlanningReminders({ date = "", reminders = [] } = {}, context = {}) {
    const normalizedDate = normalizeDate(date);
    if (!normalizedDate) {
      throw new Error("Planning reminders require date in YYYY-MM-DD.");
    }
    const delivery = this.resolveDelivery(context);
    const prefix = `planning:${delivery.senderId}:${normalizedDate}:`;
    const keys = new Set();
    const prepared = (Array.isArray(reminders) ? reminders : []).map((item, index) => {
      const key = normalizeText(item?.key) || `reminder-${index + 1}`;
      if (keys.has(key)) {
        throw new Error(`Duplicate planning reminder key: ${key}`);
      }
      keys.add(key);
      const text = normalizeText(item?.text);
      const dueAtMs = parseAbsoluteTime(item?.at, this.config.timeZone);
      if (!text || !Number.isFinite(dueAtMs) || dueAtMs <= Date.now()) {
        throw new Error(`Invalid planning reminder: ${key}`);
      }
      return {
        id: crypto.randomUUID(),
        ...delivery,
        text,
        dueAtMs,
        createdAt: new Date().toISOString(),
        dedupeKey: `${prefix}${key}`,
      };
    });
    return { date: normalizedDate, prefix, reminders: prepared };
  }

  replacePlanningReminders(input = {}, context = {}) {
    const prepared = input?.prefix && Array.isArray(input?.reminders)
      ? input
      : this.preparePlanningReminders(input, context);
    return this.queue.replaceByDedupePrefix(prepared.prefix, prepared.reminders);
  }

  listPlanningReminders({ date = "" } = {}, context = {}) {
    const normalizedDate = normalizeDate(date);
    if (!normalizedDate) {
      throw new Error("Planning reminders require date in YYYY-MM-DD.");
    }
    const delivery = this.resolveDelivery(context);
    const prefix = `planning:${delivery.senderId}:${normalizedDate}:`;
    return this.queue.listByDedupePrefix(prefix);
  }

  resolveDelivery(context = {}, explicitUser = "") {
    if (this.config.channel === "offline") {
      return { accountId: "local-demo", senderId: "local-demo", contextToken: "fixture" };
    }
    const resolvedAccount = resolveChannelAccount(this.config);
    const accountId = normalizeText(context?.accountId) || resolvedAccount.accountId;
    const senderId = resolveReminderSenderId({
      config: this.config,
      accountId,
      explicitUser,
      context,
      sessionStore: this.sessionStore,
    });
    if (!senderId) {
      throw new Error("Cannot determine which chat should receive this reminder.");
    }
    const contextTokens = loadPersistedContextTokens(this.config, accountId);
    const contextToken = String(contextTokens[senderId] || "").trim();
    if (!contextToken) {
      throw new Error(`Cannot find a chat context token for ${senderId}. Let this user talk to the bot once first.`);
    }
    return { accountId, senderId, contextToken };
  }
}

function normalizeDate(value) {
  const normalized = normalizeText(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) && !Number.isNaN(Date.parse(`${normalized}T12:00:00Z`))
    ? normalized
    : "";
}

function resolveReminderSenderId({ config, accountId, explicitUser = "", context = {}, sessionStore = null }) {
  const explicit = normalizeText(explicitUser);
  if (explicit) {
    return explicit;
  }
  const contextual = normalizeText(context?.senderId);
  if (contextual) {
    return contextual;
  }
  return resolvePreferredSenderId({
    config,
    accountId,
    sessionStore,
  });
}

function resolveDueAtMs({
  delay = "",
  delayMinutes = undefined,
  at = "",
  dueAt = "",
  timeZone = "",
} = {}) {
  const delayMs = parseDelay(delay);
  const normalizedDelayMinutes = parseDelayMinutes(delayMinutes);
  const scheduledAtMs = parseAbsoluteTime(dueAt || at, timeZone);
  const timeSourceCount = [delayMs, normalizedDelayMinutes, scheduledAtMs].filter((value) => value > 0).length;
  if (timeSourceCount > 1) {
    throw new Error("Use only one of delay, delayMinutes, at, or dueAt.");
  }
  if (delayMs) {
    return Date.now() + delayMs;
  }
  if (normalizedDelayMinutes) {
    return Date.now() + normalizedDelayMinutes;
  }
  if (scheduledAtMs) {
    return scheduledAtMs;
  }
  return 0;
}

function parseDelayMinutes(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return 0;
  }
  const parsed = Number.parseInt(String(rawValue), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 60_000 : 0;
}

function parseDelay(rawValue) {
  const normalized = String(rawValue || "").trim().toLowerCase();
  if (!normalized) {
    return 0;
  }

  let totalMs = 0;
  let index = 0;
  while (index < normalized.length) {
    while (index < normalized.length && /\s/.test(normalized[index])) {
      index += 1;
    }
    if (index >= normalized.length) {
      break;
    }

    const match = normalized.slice(index).match(/^(\d+)\s*([smhd])/);
    if (!match) {
      return 0;
    }

    const amount = Number.parseInt(match[1], 10);
    const unitMs = DELAY_UNIT_MS[match[2]] || 0;
    if (!Number.isFinite(amount) || amount <= 0 || !unitMs) {
      return 0;
    }

    totalMs += amount * unitMs;
    index += match[0].length;
  }

  return totalMs > 0 ? totalMs : 0;
}

function parseAbsoluteTime(rawValue, timeZone = "") {
  const normalized = String(rawValue || "").trim();
  if (!normalized) {
    return 0;
  }

  const localParts = parseLocalDateTime(normalized);
  if (localParts && normalizeText(timeZone)) {
    return parseZonedLocalTime(localParts, timeZone);
  }

  const parsed = Date.parse(normalizeAbsoluteTimeString(normalized));
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeAbsoluteTimeString(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return "";
  }

  if (/([zZ]|[+-]\d{2}:\d{2})$/.test(normalized)) {
    return normalized.replace(" ", "T");
  }

  const dateTimeMatch = normalized.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
  if (dateTimeMatch) {
    return `${dateTimeMatch[1]}T${dateTimeMatch[2]}`;
  }

  const dateOnlyMatch = normalized.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnlyMatch) {
    return `${dateOnlyMatch[1]}T09:00:00`;
  }

  return normalized;
}

function parseLocalDateTime(value) {
  const normalized = String(value || "").trim();
  const match = normalized.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (!match) {
    return null;
  }
  const parts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: match[4] === undefined ? 9 : Number(match[4]),
    minute: match[5] === undefined ? 0 : Number(match[5]),
    second: match[6] === undefined ? 0 : Number(match[6]),
  };
  const utc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const normalizedDate = new Date(utc);
  if (
    normalizedDate.getUTCFullYear() !== parts.year
    || normalizedDate.getUTCMonth() + 1 !== parts.month
    || normalizedDate.getUTCDate() !== parts.day
    || normalizedDate.getUTCHours() !== parts.hour
    || normalizedDate.getUTCMinutes() !== parts.minute
    || normalizedDate.getUTCSeconds() !== parts.second
  ) {
    return null;
  }
  return parts;
}

function parseZonedLocalTime(parts, timeZone) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return 0;
  }

  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  let candidate = localAsUtc;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const represented = formatZonedParts(formatter, candidate);
    if (!represented) {
      return 0;
    }
    const representedAsUtc = Date.UTC(
      represented.year,
      represented.month - 1,
      represented.day,
      represented.hour,
      represented.minute,
      represented.second
    );
    const next = candidate + (localAsUtc - representedAsUtc);
    if (next === candidate) {
      break;
    }
    candidate = next;
  }

  const finalParts = formatZonedParts(formatter, candidate);
  return sameDateTimeParts(finalParts, parts) ? candidate : 0;
}

function formatZonedParts(formatter, timestampMs) {
  const values = {};
  for (const part of formatter.formatToParts(new Date(timestampMs))) {
    if (["year", "month", "day", "hour", "minute", "second"].includes(part.type)) {
      values[part.type] = Number(part.value);
    }
  }
  return Object.values(values).every(Number.isFinite) ? values : null;
}

function sameDateTimeParts(left, right) {
  return Boolean(left && right)
    && left.year === right.year
    && left.month === right.month
    && left.day === right.day
    && left.hour === right.hour
    && left.minute === right.minute
    && left.second === right.second;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  ReminderService,
  parseAbsoluteTime,
  parseDelay,
  parseDelayMinutes,
  resolveDueAtMs,
};
