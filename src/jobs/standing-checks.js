const crypto = require("crypto");

const { TimeManagerService } = require("../services/time-manager-service");

// Deterministic daily presence checks (bedtime / morning), emitted by the
// scheduler instead of agent-requeued reminders so one failed maintenance
// turn cannot break the chain. Each check fires once per local date
// (cooldown key includes the date) and only within a bounded window after
// its target time, so a process restart at noon does not fire a stale
// bedtime check.
const FIRE_WINDOW_MINUTES = 90;

function run(config, { now = new Date() } = {}) {
  const checks = resolveDueChecks({
    now,
    timeZone: resolveTimeZone(config),
    bedtimeTime: config.standingBedtimeCheckTime,
    morningTime: config.standingMorningCheckTime,
    dailyPlanTime: config.dailyPlanCheckTime,
    dailyDiscoveryTime: config.dailyDiscoveryCheckTime,
    dailyReportTime: config.dailyReportCheckTime,
  });
  if (!checks.length) {
    return { emitted: 0 };
  }

  const service = new TimeManagerService({ config });
  const nowIso = now.toISOString();
  let emitted = 0;
  for (const check of checks) {
    if (service.store.isAgentEventCoolingDown(check.cooldownKey, nowIso, 7 * 24 * 60)) {
      continue;
    }
    service.store.insertAgentEvent({
      id: crypto.randomUUID(),
      kind: check.kind,
      cooldownKey: check.cooldownKey,
      payloadJson: JSON.stringify({ date: check.localDate, targetTime: check.targetTime }),
      triggeredAt: nowIso,
      createdAt: nowIso,
    });
    emitted += 1;
    console.log(`[cyberboss] scheduler: ${check.kind} emitted for ${check.localDate}`);
  }
  return { emitted };
}

// The bedtime/morning pair are judgement checks: the agent may decide silence
// is appropriate. The three configured daily slots must
// produce a message; `buildEventMessage` enforces that difference in wording.
const SLOT_KINDS = [
  { kind: "event:bedtime_check", timeKey: "bedtimeTime" },
  { kind: "event:morning_check", timeKey: "morningTime" },
  { kind: "event:daily_plan", timeKey: "dailyPlanTime" },
  { kind: "event:daily_discovery", timeKey: "dailyDiscoveryTime" },
  { kind: "event:daily_report", timeKey: "dailyReportTime" },
];

function resolveDueChecks({ now = new Date(), timeZone, ...times } = {}) {
  const local = localDateAndMinutes(now, timeZone);
  const due = [];
  for (const slot of SLOT_KINDS) {
    const target = parseTimeOfDay(times[slot.timeKey]);
    if (target === null || !isWithinFireWindow(local.minutes, target)) {
      continue;
    }
    due.push({
      kind: slot.kind,
      cooldownKey: `${slot.kind}:${local.date}`,
      localDate: local.date,
      targetTime: formatTimeOfDay(target),
    });
  }
  return due;
}

function isWithinFireWindow(nowMinutes, targetMinutes) {
  return nowMinutes >= targetMinutes && nowMinutes < targetMinutes + FIRE_WINDOW_MINUTES;
}

function parseTimeOfDay(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!text || text === "off" || text === "0" || text === "false" || text === "none") {
    return null;
  }
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) {
    return null;
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

function formatTimeOfDay(minutes) {
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  const mins = String(minutes % 60).padStart(2, "0");
  return `${hours}:${mins}`;
}

function localDateAndMinutes(now, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const byType = {};
  for (const part of parts) {
    byType[part.type] = part.value;
  }
  return {
    date: `${byType.year}-${byType.month}-${byType.day}`,
    minutes: (Number(byType.hour) % 24) * 60 + Number(byType.minute),
  };
}

function resolveTimeZone(config) {
  return config?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

module.exports = { run, resolveDueChecks, FIRE_WINDOW_MINUTES };
