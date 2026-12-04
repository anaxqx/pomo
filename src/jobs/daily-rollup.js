const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { TimeManagerService, formatDate } = require("../services/time-manager-service");

/**
 * Runs the daily rollup for a given date (defaults to yesterday in config.timeZone).
 * Idempotent — safe to re-run.
 *
 * @param {object} config
 * @param {{ date?: string }} [options]
 * @returns {Promise<object>} RunReport
 */
async function run(config, { date } = {}) {
  const service = new TimeManagerService({ config });
  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const targetDate = normalizeDate(date) || yesterdayDate(timeZone);

  const sessions = service.store.getSessionsForDate(targetDate, timeZone);

  let focusMinutes = 0;
  let driftMinutes = 0;
  let adminMinutes = 0;
  let mealMinutes = 0;
  let breakMinutes = 0;
  let pomosCompleted = 0;
  const focusByHour = {};

  for (const session of sessions) {
    if (!session.end_at) {
      continue;
    }
    const pausedSecs = session.paused_seconds || 0;
    const startMs = Date.parse(session.start_at);
    const endMs = Date.parse(session.end_at);
    const actualSecs = Math.max(0, Math.round((endMs - startMs) / 1000) - pausedSecs);
    const actualMins = Math.round(actualSecs / 60);
    const mode = session.mode;

    if (mode === "pomo" || mode === "stopwatch") {
      focusMinutes += actualMins;
      pomosCompleted += mode === "pomo" ? 1 : 0;
      // Track hour-of-day for peak_hour (TZ-aware)
      const startHour = getLocalHour(new Date(session.start_at), timeZone);
      focusByHour[startHour] = (focusByHour[startHour] || 0) + actualMins;
    } else if (mode === "drift") {
      driftMinutes += actualMins;
    } else if (mode === "admin") {
      adminMinutes += actualMins;
    } else if (mode === "meal") {
      mealMinutes += actualMins;
    } else if (mode === "short_break" || mode === "long_break") {
      breakMinutes += actualMins;
    }
  }

  // tasks_completed: tasks with completed_at in this date
  const allTasks = service.store.listTasks({ includeCompleted: true, includeHidden: true });
  let tasksCompleted = 0;
  for (const task of allTasks) {
    if (task.completed_at) {
      const localDate = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(task.completed_at));
      if (localDate === targetDate) {
        tasksCompleted += 1;
      }
    }
  }

  // tasks_planned and planned_minutes: read from daily_plans
  let tasksPlanned = 0;
  let plannedMinutes = 0;
  const planRow = service.store.getDailyPlan(targetDate);
  if (planRow) {
    let planData = {};
    try {
      planData = JSON.parse(planRow.plan_json || "{}");
    } catch {}
    const blocks = Array.isArray(planData.blocks) ? planData.blocks : [];
    for (const block of blocks) {
      const duration = (block.endMinute || 0) - (block.startMinute || 0);
      if (duration > 0) {
        plannedMinutes += duration;
      }
      if (block.taskId) {
        tasksPlanned += 1;
      }
    }
  }

  // focus_ratio
  const denominator = focusMinutes + driftMinutes + adminMinutes;
  const focusRatio = denominator > 0 ? focusMinutes / denominator : 0;

  // peak_hour: hour with most focus minutes
  let peakHour = null;
  let peakHourMins = 0;
  for (const [hourStr, mins] of Object.entries(focusByHour)) {
    if (mins > peakHourMins) {
      peakHourMins = mins;
      peakHour = Number(hourStr);
    }
  }

  // adherence_score
  let adherenceScore = null;
  if (plannedMinutes > 0) {
    const driftShare = denominator > 0 ? driftMinutes / denominator : 0;
    const coverage = Math.min(1, focusMinutes / plannedMinutes);
    adherenceScore = 0.6 * coverage + 0.4 * (1 - driftShare);
  }

  const rolledUpAt = new Date().toISOString();

  const summary = {
    date: targetDate,
    focusMinutes,
    driftMinutes,
    adminMinutes,
    mealMinutes,
    breakMinutes,
    pomosCompleted,
    tasksCompleted,
    tasksPlanned,
    plannedMinutes,
    focusRatio,
    peakHour,
    adherenceScore,
    narrative: "",
    rolledUpAt,
    updatedAt: rolledUpAt,
  };

  service.store.upsertDailySummary(summary);

  // Only touch the user's daily note if the day actually had activity.
  // Avoids appending a "all zeros" summary block when nothing happened.
  const hadActivity = focusMinutes > 0 || pomosCompleted > 0 || tasksCompleted > 0
    || driftMinutes > 0 || adminMinutes > 0;
  if (hadActivity) {
    writeDailySummaryToDailyNote(config, summary);
  }

  // Emit event:day_ended (only once per date — cooldown_key includes date,
  // so a 7-day window is just a guard against future re-runs of the same date).
  const cooldownKey = `event:day_ended:${targetDate}`;
  if (!service.store.isAgentEventCoolingDown(cooldownKey, rolledUpAt, 7 * 24 * 60)) {
    service.store.insertAgentEvent({
      id: crypto.randomUUID(),
      kind: "event:day_ended",
      cooldownKey,
      payloadJson: JSON.stringify({ date: targetDate, focusMinutes, pomosCompleted }),
      triggeredAt: rolledUpAt,
      createdAt: rolledUpAt,
    });
  }

  return {
    date: targetDate,
    focusMinutes,
    driftMinutes,
    adminMinutes,
    mealMinutes,
    breakMinutes,
    pomosCompleted,
    tasksCompleted,
    tasksPlanned,
    plannedMinutes,
    focusRatio,
    peakHour,
    adherenceScore,
  };
}

function getLocalHour(date, timeZone) {
  const hourStr = new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZone || "America/New_York",
    hour: "2-digit",
    hour12: false,
  }).format(date);
  const n = Number.parseInt(hourStr, 10);
  return Number.isFinite(n) ? n % 24 : date.getHours();
}

function yesterdayDate(timeZone) {
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(yesterday);
}

function todayDate(timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function normalizeDate(value) {
  const s = typeof value === "string" ? value.trim() : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function writeDailySummaryToDailyNote(config, summary) {
  const dailyNotesDir = resolveDailyNotesDir(config);
  if (!dailyNotesDir) {
    return false;
  }

  const filePath = path.join(dailyNotesDir, `${summary.date}.md`);
  const startMarker = "<!-- cyberboss-time-manager-summary:start -->";
  const endMarker = "<!-- cyberboss-time-manager-summary:end -->";
  const block = [
    "## Time Manager Summary",
    startMarker,
    `- Focus: ${summary.focusMinutes} min`,
    `- Break: ${summary.breakMinutes} min`,
    `- Drift: ${summary.driftMinutes} min`,
    `- Admin: ${summary.adminMinutes} min`,
    `- Meal: ${summary.mealMinutes} min`,
    `- Pomodoros: ${summary.pomosCompleted}`,
    `- Tasks completed: ${summary.tasksCompleted}`,
    `- Planned: ${summary.plannedMinutes} min across ${summary.tasksPlanned} task block${summary.tasksPlanned === 1 ? "" : "s"}`,
    `- Focus ratio: ${formatPercent(summary.focusRatio)}`,
    `- Adherence: ${summary.adherenceScore === null ? "n/a" : formatPercent(summary.adherenceScore)}`,
    `- Rolled up: ${summary.rolledUpAt}`,
    endMarker,
    "",
  ].join("\n");

  let current = "";
  const fileExists = fs.existsSync(filePath);
  if (!fileExists && !shouldCreateDailyNote(config, summary)) {
    return false;
  }
  if (fileExists) {
    current = fs.readFileSync(filePath, "utf8");
  }

  const startIndex = current.indexOf(startMarker);
  const endIndex = current.indexOf(endMarker);
  let next;
  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    const sectionStart = current.lastIndexOf("## Time Manager Summary", startIndex);
    const replaceStart = sectionStart === -1 ? startIndex : sectionStart;
    const replaceEnd = endIndex + endMarker.length;
    next = `${current.slice(0, replaceStart).trimEnd()}\n\n${block}${current.slice(replaceEnd).trimStart()}`.trimEnd() + "\n";
  } else {
    next = `${current.trimEnd()}\n\n${block}`.trimStart();
  }

  fs.writeFileSync(filePath, next, "utf8");
  return true;
}

function resolveDailyNotesDir(config) {
  const explicit = normalizePath(config && config.timeManagerDailyNotesDir);
  if (explicit) {
    fs.mkdirSync(explicit, { recursive: true });
    return explicit;
  }

  const workspaceRoot = normalizePath(config && config.workspaceRoot);
  if (!workspaceRoot) {
    return "";
  }

  const candidates = [
    path.join(workspaceRoot, "Daily Notes"),
    path.join(workspaceRoot, "Daily notes"),
    path.join(workspaceRoot, "04-journal"),
  ];

  if (path.basename(workspaceRoot) === "cyberboss") {
    const parent = path.dirname(workspaceRoot);
    candidates.push(path.join(parent, "Daily Notes"), path.join(parent, "Daily notes"), path.join(parent, "04-journal"));
  }

  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) || "";
}

function normalizePath(value) {
  const s = typeof value === "string" ? value.trim() : "";
  return s ? path.resolve(s) : "";
}

function shouldCreateDailyNote(config, summary) {
  if (normalizePath(config && config.timeManagerDailyNotesDir)) {
    return true;
  }
  const total = [
    summary.focusMinutes,
    summary.driftMinutes,
    summary.adminMinutes,
    summary.mealMinutes,
    summary.breakMinutes,
    summary.pomosCompleted,
    summary.tasksCompleted,
    summary.tasksPlanned,
    summary.plannedMinutes,
  ].reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
  return total > 0;
}

function formatPercent(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${Math.round(n * 100)}%` : "n/a";
}

module.exports = { run, yesterdayDate, todayDate, writeDailySummaryToDailyNote };
