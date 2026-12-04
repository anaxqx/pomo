const { computeElapsedSeconds, formatDate } = require("./time-manager-service");

const WINDOW_DAYS = 30;
const MIN_ESTIMATE_SAMPLES = 5;
const MIN_FOCUS_WINDOW_DAYS = 3;
const DAY_MS = 86_400_000;
const ENERGY_FRESH_MS = 6 * 60 * 60 * 1000;
const FOCUS_WINDOWS = [[6, 12], [12, 17], [17, 22], [22, 6]];

/**
 * Derive a read-only planning view of existing timer and task history. A task's
 * saved estimate is mutable, and logged focus often covers only part of the
 * work. The summaries are evidence for a proposal, not calibration or edits.
 */
function buildPlanningMemory({ timeManager, now = timeManager.now() }) {
  const timeZone = timeManager.resolveTimeZone();
  const db = timeManager.store.db;
  const endAt = now.toISOString();
  const startAt = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString();
  const energyStartAt = new Date(now.getTime() - ENERGY_FRESH_MS).toISOString();
  const energy = db.prepare(`
    SELECT level, recorded_at AS checkedAt
    FROM energy_checkins
    WHERE source IN ('user', 'time_manager_ui') AND level IN ('low', 'medium', 'high')
      AND recorded_at BETWEEN ? AND ?
    ORDER BY recorded_at DESC, created_at DESC
    LIMIT 1
  `).get(energyStartAt, endAt);

  return {
    windowDays: WINDOW_DAYS,
    estimates: summarizeEstimates(db, startAt, endAt),
    focus: summarizeFocusStarts(db, startAt, endAt, timeZone),
    selfReportedEnergy: energy ? { ...energy } : null,
  };
}

function summarizeEstimates(db, startAt, endAt) {
  // Completion defines the cohort. Include earlier focus tied to those tasks
  // so a task that spans the window boundary is not treated as shorter.
  const samples = db.prepare(`
    SELECT task.estimated_minutes AS estimatedMinutes, SUM(MAX(
      0, ROUND((julianday(session.end_at) - julianday(session.start_at)) * 86400)
        - COALESCE(session.paused_seconds, 0)
    )) AS observedSeconds
    FROM tasks AS task
    INNER JOIN timer_sessions AS session ON session.task_id = task.id
    WHERE task.completed_at BETWEEN ? AND ?
      AND task.deleted_at IS NULL AND task.abandoned_at IS NULL
      AND task.estimated_minutes > 0
      AND session.mode = 'pomo' AND session.active = 0
      AND session.deleted_at IS NULL AND session.end_at <= task.completed_at
      AND NOT EXISTS (
        SELECT 1 FROM tasks AS child
        WHERE child.parent_task_id = task.id AND child.deleted_at IS NULL AND child.abandoned_at IS NULL
      )
    GROUP BY task.id
    HAVING observedSeconds > 0
  `).all(startAt, endAt);
  const sampleCount = samples.length;
  const usable = sampleCount >= MIN_ESTIMATE_SAMPLES;
  return {
    sampleCount,
    usable,
    medianEstimatedMinutes: usable ? median(samples.map((sample) => sample.estimatedMinutes), 1) : null,
    medianObservedMinutes: usable ? median(samples.map((sample) => sample.observedSeconds / 60), 1) : null,
    observedToEstimatedRatio: usable
      ? median(samples.map((sample) => sample.observedSeconds / 60 / sample.estimatedMinutes), 2)
      : null,
  };
}

function summarizeFocusStarts(db, startAt, endAt, timeZone) {
  const rows = db.prepare(`
    SELECT start_at, end_at, paused_seconds
    FROM timer_sessions
    WHERE start_at BETWEEN ? AND ? AND end_at <= ?
      AND mode = 'pomo' AND active = 0 AND deleted_at IS NULL
  `).all(startAt, endAt, endAt);
  const formatHour = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" });
  const days = new Set();
  const windows = FOCUS_WINDOWS.map(([startHour, endHour]) => ({
    startHour, endHour, sessionCount: 0, days: new Set(),
  }));
  let sessionCount = 0;
  for (const session of rows) {
    if (computeElapsedSeconds(session.start_at, session.end_at, session.paused_seconds) < 60) continue;
    const start = new Date(session.start_at);
    const hour = Number(formatHour.format(start));
    const day = formatDate(start, timeZone);
    const window = windows.find(({ startHour, endHour }) => startHour < endHour
      ? hour >= startHour && hour < endHour
      : hour >= startHour || hour < endHour);
    window.sessionCount += 1;
    window.days.add(day);
    days.add(day);
    sessionCount += 1;
  }
  return {
    sessionCount,
    dayCount: days.size,
    windows: windows
      .map(({ days, ...window }) => ({ ...window, dayCount: days.size }))
      .filter((window) => window.dayCount >= MIN_FOCUS_WINDOW_DAYS)
      .sort((a, b) => b.dayCount - a.dayCount || b.sessionCount - a.sessionCount || a.startHour - b.startHour),
  };
}

function median(values, precision) {
  values.sort((a, b) => a - b);
  const lower = values[Math.floor((values.length - 1) / 2)];
  const upper = values[Math.floor(values.length / 2)];
  return Number(((lower + upper) / 2).toFixed(precision));
}

module.exports = { buildPlanningMemory };
