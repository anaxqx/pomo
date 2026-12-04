const crypto = require("crypto");
const fs = require("fs");

const { resolveChannelAccount } = require("../adapters/channel/resolve-account");
const { SessionStore } = require("../adapters/runtime/codex/session-store");
const { CheckinConfigStore, resolveDefaultCheckinRange } = require("../core/checkin-config-store");
const { resolvePreferredSenderId, resolvePreferredWorkspaceRoot } = require("../core/default-targets");
const { SystemMessageQueueStore } = require("../core/system-message-queue-store");
const { ProactiveContactStore } = require("../core/proactive-contact-store");
const { TimeManagerService } = require("../services/time-manager-service");

const INTERNAL_CHECKIN_TRIGGER_TEMPLATE = "%USER% comes to mind again.";

async function runSystemCheckinPoller(config) {
  const account = resolveChannelAccount(config);
  const queue = new SystemMessageQueueStore({ filePath: config.systemMessageQueueFile });
  const proactiveContactStore = new ProactiveContactStore({
    filePath: config.proactiveContactFile,
    maxUnanswered: config.proactiveMaxUnanswered,
    minIntervalMinutes: config.proactiveMinIntervalMinutes,
  });
  const checkinConfigStore = new CheckinConfigStore({ filePath: config.checkinConfigFile });
  const sessionStore = new SessionStore({ filePath: config.sessionsFile });
  const timeManagerService = new TimeManagerService({ config });
  let target = resolvePollerTarget({ config, account, sessionStore });
  const defaultRange = resolveDefaultCheckinRange();
  let currentConfig = checkinConfigStore.getConfig(defaultRange);

  console.log(`[cyberboss] checkin poller ready user=${target.senderId || "(unbound — waiting for first chat message)"} workspace=${target.workspaceRoot}`);
  console.log(`[cyberboss] checkin interval range ${formatRangeMinutes(currentConfig)}`);
  console.log(`[cyberboss] checkin quiet hours ${formatQuietHours(currentConfig)}`);

  while (true) {
    currentConfig = checkinConfigStore.getConfig(defaultRange);
    const delayMs = pickRandomDelayMs(currentConfig.minIntervalMs, currentConfig.maxIntervalMs);
    const wakeAt = formatLocalTime(Date.now() + delayMs, resolveTimeZone(config));
    console.log(`[cyberboss] next checkin in ${Math.round(delayMs / 60000)}m at ${wakeAt}`);
    await sleep(delayMs);

    const now = new Date();
    const timeZone = resolveTimeZone(config);
    if (isWithinQuietHours(now, currentConfig, timeZone)) {
      console.log(`[cyberboss] checkin skipped: quiet hours ${formatQuietHours(currentConfig)}`);
      continue;
    }

    if (hasActiveFocusTimer(timeManagerService)) {
      console.log("[cyberboss] checkin skipped: active focus timer");
      continue;
    }

    if (queue.hasPendingForAccount(account.accountId)) {
      console.log("[cyberboss] checkin skipped: pending system message still in queue");
      continue;
    }

    if (!target.senderId) {
      // Re-resolve: on a fresh channel the chat binds on the first inbound message.
      target = resolvePollerTarget({ config, account, sessionStore });
      if (!target.senderId) {
        console.log("[cyberboss] checkin skipped: no bound chat yet");
        continue;
      }
      console.log(`[cyberboss] checkin poller bound user=${target.senderId}`);
    }

    const followup = resolveCheckinFollowup(proactiveContactStore, {
      accountId: account.accountId,
      senderId: target.senderId,
    });
    if (!followup) {
      console.log("[cyberboss] checkin skipped: proactive retry limit or minimum interval");
      continue;
    }

    const queued = queue.enqueue({
      id: crypto.randomUUID(),
      accountId: account.accountId,
      senderId: target.senderId,
      workspaceRoot: target.workspaceRoot,
      text: buildCheckinTrigger(config, { pendingFollowup: followup.pendingFollowup }),
      createdAt: new Date().toISOString(),
    });
    proactiveContactStore.recordProactiveMessage({
      accountId: account.accountId,
      senderId: target.senderId,
      kind: followup.kind,
      context: followup.pendingFollowup?.lastProactiveContext || "general check-in",
      at: queued.createdAt,
    });
    console.log(`[cyberboss] checkin queued id=${queued.id}`);
  }
}

function resolvePollerTarget({ config, account, sessionStore }) {
  const senderId = resolvePreferredSenderId({
    config,
    accountId: account.accountId,
    explicitUser: process.env.CYBERBOSS_CHECKIN_USER_ID || "",
    sessionStore,
  });
  const workspaceRoot = resolvePreferredWorkspaceRoot({
    config,
    accountId: account.accountId,
    senderId,
    explicitWorkspace: process.env.CYBERBOSS_CHECKIN_WORKSPACE || "",
    sessionStore,
  });

  if (!workspaceRoot) {
    throw new Error("Cannot determine the workspace for the checkin poller. Set CYBERBOSS_WORKSPACE_ROOT first.");
  }

  // senderId may be empty on a fresh channel — the poll loop re-resolves it
  // once the user's first message binds the chat.
  return { senderId, workspaceRoot };
}

function pickRandomDelayMs(minIntervalMs, maxIntervalMs) {
  if (maxIntervalMs <= minIntervalMs) {
    return minIntervalMs;
  }
  return minIntervalMs + Math.floor(Math.random() * (maxIntervalMs - minIntervalMs + 1));
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatLocalTime(value, timeZone = getLocalTimeZone()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value || "");
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date).replace(/\//g, "-");
}

function formatRangeMinutes(range) {
  return `${Math.round(range.minIntervalMs / 60000)}m-${Math.round(range.maxIntervalMs / 60000)}m`;
}

function formatQuietHours(config) {
  const start = normalizeText(config?.quietHoursStart);
  const end = normalizeText(config?.quietHoursEnd);
  return start && end ? `${start}-${end}` : "disabled";
}

function isWithinQuietHours(value, config, timeZone = getLocalTimeZone()) {
  const start = parseClockMinutes(config?.quietHoursStart);
  const end = parseClockMinutes(config?.quietHoursEnd);
  if (start === null || end === null || start === end) {
    return false;
  }
  const now = localClockMinutes(value, timeZone);
  if (now === null) {
    return false;
  }
  return start < end
    ? now >= start && now < end
    : now >= start || now < end;
}

function hasActiveFocusTimer(service) {
  try {
    const active = service?.getStatus()?.active;
    return Boolean(active && !active.pausedAt && (active.mode === "pomo" || active.mode === "stopwatch"));
  } catch {
    return false;
  }
}

function parseClockMinutes(value) {
  const normalized = normalizeText(value);
  const match = normalized.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? Number.parseInt(match[1], 10) * 60 + Number.parseInt(match[2], 10) : null;
}

function localClockMinutes(value, timeZone) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(date);
  const hour = Number.parseInt(parts.find((part) => part.type === "hour")?.value || "", 10);
  const minute = Number.parseInt(parts.find((part) => part.type === "minute")?.value || "", 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
    return null;
  }
  return (hour % 24) * 60 + minute;
}

// Decides whether a scheduled check-in may go out and under which budget item.
// Follow-ups reuse the last proactive item's kind so unanswered nudges stay
// bounded, but once that item's budget is exhausted the check-in falls back to
// its own generic "checkin" budget (without re-nagging the exhausted item)
// instead of silencing all proactive contact for the rest of the day.
function resolveCheckinFollowup(proactiveContactStore, { accountId, senderId }) {
  const pendingFollowup = proactiveContactStore.getContact({ accountId, senderId });
  const followupKind = pendingFollowup?.lastProactiveKind || "checkin";
  if (proactiveContactStore.canSendProactive({ accountId, senderId, kind: followupKind })) {
    return { kind: followupKind, pendingFollowup };
  }
  if (followupKind !== "checkin"
    && proactiveContactStore.canSendProactive({ accountId, senderId, kind: "checkin" })) {
    return { kind: "checkin", pendingFollowup: null };
  }
  return null;
}

function buildCheckinTrigger(config, { pendingFollowup = null } = {}) {
  const userName = normalizeText(config?.userName) || "the user";
  const base = INTERNAL_CHECKIN_TRIGGER_TEMPLATE.replace("%USER%", userName);
  const timeZone = resolveTimeZone(config);
  const nowDate = new Date();
  const nowText = nowDate.toLocaleString("en-US", {
    timeZone,
    hour12: false,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  let contextLine = "";
  try {
    const contextFile = normalizeText(config?.activeContextFile);
    if (contextFile && fs.existsSync(contextFile)) {
      const raw = fs.readFileSync(contextFile, "utf8");
      const lines = raw
        .split("\n")
        .filter((line) => line.trim() && !line.startsWith("#") && !line.startsWith("---"))
        .slice(0, 4);
      if (lines.length) {
        contextLine = `\nActive context:\n${lines.join("\n")}`;
      }
    }
  } catch {
    // best effort
  }

  const maintenanceLine = buildDailyMaintenanceLine(nowDate, timeZone);
  const followupLine = buildPendingFollowupLine(pendingFollowup);

  return `${base}\nCurrent time: ${nowText} (${timeZone})${contextLine}${followupLine}${maintenanceLine}`;
}

function buildPendingFollowupLine(contact) {
  const count = Number(contact?.unansweredProactiveCount) || 0;
  const context = normalizeText(contact?.lastProactiveContext);
  if (!count || !context) {
    return "";
  }
  return `\nPending follow-up: the user has not replied after ${count} proactive attempt(s). The open item was: ${context}. Follow up naturally if it still matters; do not introduce an unrelated check-in.`;
}

function getLocalTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
}

function resolveTimeZone(config) {
  return normalizeText(config?.timeZone) || getLocalTimeZone();
}

function buildDailyMaintenanceLine(nowDate, timeZone) {
  const hourText = nowDate.toLocaleString("en-US", {
    timeZone,
    hour12: false,
    hour: "2-digit",
  });
  const hour = Number.parseInt(hourText, 10);
  if (!Number.isFinite(hour) || hour < 21) {
    return "";
  }
  return "\nAfter 21:00: ensure today's short Time Manager narrative exists if there was activity. Update active context only for real task, deadline, goal, or health changes; do not duplicate diary/timeline or send a message about maintenance alone.";
}

module.exports = {
  runSystemCheckinPoller,
  buildCheckinTrigger,
  resolveCheckinFollowup,
  hasActiveFocusTimer,
  isWithinQuietHours,
};
