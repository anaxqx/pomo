const crypto = require("crypto");

const { TimeManagerService } = require("../services/time-manager-service");

/**
 * Rolls up daily_summaries for a given ISO week into weekly_summaries.
 * Idempotent — safe to re-run.
 *
 * @param {object} config
 * @param {{ isoWeek?: string }} [options]  e.g. { isoWeek: "2026-W21" }
 * @returns {Promise<object>} RunReport
 */
async function run(config, { isoWeek } = {}) {
  const service = new TimeManagerService({ config });
  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";

  const targetWeek = isoWeek || lastCompletedIsoWeek(timeZone);
  const { weekStart, weekEnd } = isoWeekBounds(targetWeek);

  // Fetch daily summaries for the 7 days
  const summaries = service.store.getDailySummaryRange(weekStart, weekEnd);

  // Aggregate
  let totalFocusMinutes = 0;
  let totalDriftMinutes = 0;
  let totalPomos = 0;
  let focusRatioSum = 0;
  let focusRatioCount = 0;
  let bestDayDate = null;
  let bestDayMins = -1;
  let worstDayDate = null;
  let worstDayMins = Infinity;

  for (const day of summaries) {
    totalFocusMinutes += day.focus_minutes || 0;
    totalDriftMinutes += day.drift_minutes || 0;
    totalPomos += day.pomos_completed || 0;
    const fr = day.focus_ratio || 0;
    focusRatioSum += fr;
    focusRatioCount += 1;

    const fm = day.focus_minutes || 0;
    if (fm > bestDayMins) {
      bestDayMins = fm;
      bestDayDate = day.date;
    }
    if (fm > 0 && fm < worstDayMins) {
      worstDayMins = fm;
      worstDayDate = day.date;
    }
  }

  const avgFocusRatio = focusRatioCount > 0
    ? Math.round((focusRatioSum / focusRatioCount) * 1000) / 1000
    : 0;

  // top_projects_json: query timer_sessions for the week joined with tasks+projects
  const topProjectsJson = computeTopProjects(service, weekStart, weekEnd);

  // common_drift_hours_json: from patterns table
  const commonDriftHoursJson = computeCommonDriftHours(service);

  const rolledUpAt = new Date().toISOString();

  upsertWeeklySummary(service, {
    isoWeek: targetWeek,
    weekStartDate: weekStart,
    totalFocusMinutes,
    totalDriftMinutes,
    totalPomos,
    avgFocusRatio,
    bestDayDate,
    worstDayDate: worstDayMins === Infinity ? null : worstDayDate,
    topProjectsJson,
    commonDriftHoursJson,
    narrative: "",
    rolledUpAt,
  });

  // Emit event:week_ended (6-day cooldown per week)
  const cooldownKey = `event:week_ended:${targetWeek}`;
  const nowIso = rolledUpAt;
  if (!service.store.isAgentEventCoolingDown(cooldownKey, nowIso, 6 * 24 * 60)) {
    service.store.insertAgentEvent({
      id: crypto.randomUUID(),
      kind: "event:week_ended",
      cooldownKey,
      payloadJson: JSON.stringify({
        isoWeek: targetWeek,
        weekStart,
        totalFocusMinutes,
        totalPomos,
        avgFocusRatio,
      }),
      triggeredAt: nowIso,
      createdAt: nowIso,
    });
  }

  return {
    isoWeek: targetWeek,
    weekStart,
    weekEnd,
    totalFocusMinutes,
    totalDriftMinutes,
    totalPomos,
    avgFocusRatio,
    bestDayDate,
    worstDayDate: worstDayMins === Infinity ? null : worstDayDate,
    summaryDaysFound: summaries.length,
    rolledUpAt,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isoWeekBounds(isoWeek) {
  // isoWeek format: "2026-W21"
  const match = isoWeek.match(/^(\d{4})-W(\d{2})$/);
  if (!match) {
    throw new Error(`Invalid isoWeek format: ${isoWeek}. Expected YYYY-Www.`);
  }
  const year = Number(match[1]);
  const week = Number(match[2]);

  // ISO 8601: week 1 is the week containing the first Thursday
  // Monday of ISO week 1 of year Y:
  const jan4 = new Date(year, 0, 4); // Jan 4 is always in W1
  const jan4DayOfWeek = jan4.getDay() || 7; // 1=Mon ... 7=Sun
  const monday = new Date(jan4);
  monday.setDate(jan4.getDate() - (jan4DayOfWeek - 1) + (week - 1) * 7);

  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);

  const weekStart = formatDateYMD(monday);
  const weekEnd = formatDateYMD(sunday);

  return { weekStart, weekEnd };
}

function lastCompletedIsoWeek(timeZone) {
  const now = new Date();
  // Go back 7 days to ensure we get a completed week
  const lastWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  return dateToIsoWeek(lastWeek, timeZone);
}

function dateToIsoWeek(date, timeZone) {
  // Get the ISO week number for a date
  const tz = timeZone || "America/New_York";
  const localDate = new Date(date.toLocaleString("en-US", { timeZone: tz }));

  const jan4 = new Date(localDate.getFullYear(), 0, 4);
  const jan4DayOfWeek = jan4.getDay() || 7;
  const w1Monday = new Date(jan4);
  w1Monday.setDate(jan4.getDate() - (jan4DayOfWeek - 1));

  const dayOfWeek = localDate.getDay() || 7;
  const monday = new Date(localDate);
  monday.setDate(localDate.getDate() - (dayOfWeek - 1));

  const diffMs = monday.getTime() - w1Monday.getTime();
  const weekNum = Math.floor(diffMs / (7 * 24 * 60 * 60 * 1000)) + 1;

  let year = localDate.getFullYear();

  // Handle year boundary edge cases
  if (weekNum < 1) {
    year -= 1;
    return `${year}-W${String(isoWeeksInYear(year)).padStart(2, "0")}`;
  }
  if (weekNum > isoWeeksInYear(year)) {
    return `${year + 1}-W01`;
  }

  return `${year}-W${String(weekNum).padStart(2, "0")}`;
}

function isoWeeksInYear(year) {
  // A year has 53 ISO weeks if Dec 31 is Thu, or if it's a leap year and Dec 31 is Fri
  const dec31 = new Date(year, 11, 31);
  const dow = dec31.getDay() || 7;
  return dow === 4 || (isLeapYear(year) && dow === 5) ? 53 : 52;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function formatDateYMD(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function computeTopProjects(service, weekStart, weekEnd) {
  try {
    const rows = service.store.db.prepare(`
      SELECT p.id AS project_id, p.name,
        SUM(MAX(0, CAST((julianday(s.end_at) - julianday(s.start_at)) * 86400 AS INTEGER) - COALESCE(s.paused_seconds, 0))) AS minutes
      FROM timer_sessions s
      LEFT JOIN tasks t ON s.task_id = t.id
      LEFT JOIN projects p ON COALESCE(s.project_id, t.project_id) = p.id
      WHERE s.end_at IS NOT NULL
        AND s.deleted_at IS NULL
        AND s.start_at >= ? AND s.start_at <= ?
        AND (s.mode = 'pomo' OR s.mode = 'stopwatch')
        AND p.id IS NOT NULL
      GROUP BY p.id
      ORDER BY minutes DESC
      LIMIT 5
    `).all(`${weekStart}T00:00:00.000Z`, `${weekEnd}T23:59:59.999Z`);

    return JSON.stringify(rows.map((r) => ({
      projectId: r.project_id,
      name: r.name,
      minutes: Math.round(r.minutes / 60),
    })));
  } catch {
    return "[]";
  }
}

function computeCommonDriftHours(service) {
  try {
    const pattern = service.store.db.prepare("SELECT payload_json FROM patterns WHERE kind = 'drift_hotspot'").get();
    if (!pattern) {
      return "[]";
    }
    const payload = JSON.parse(pattern.payload_json || "{}");
    const byHour = Array.isArray(payload.byHour) ? payload.byHour : [];
    return JSON.stringify(byHour.map((h) => ({ hour: h.hour, frequency: h.count })));
  } catch {
    return "[]";
  }
}

function upsertWeeklySummary(service, {
  isoWeek, weekStartDate, totalFocusMinutes, totalDriftMinutes, totalPomos,
  avgFocusRatio, bestDayDate, worstDayDate, topProjectsJson, commonDriftHoursJson,
  narrative, rolledUpAt,
}) {
  const now = rolledUpAt;
  const existing = service.store.db.prepare("SELECT id FROM weekly_summaries WHERE iso_week = ?").get(isoWeek);
  if (existing) {
    service.store.db.prepare(`
      UPDATE weekly_summaries SET
        total_focus_minutes = ?, total_drift_minutes = ?, total_pomos = ?,
        avg_focus_ratio = ?, best_day_date = ?, worst_day_date = ?,
        top_projects_json = ?, common_drift_hours_json = ?,
        narrative = ?, rolled_up_at = ?, updated_at = ?
      WHERE iso_week = ?
    `).run(
      totalFocusMinutes, totalDriftMinutes, totalPomos,
      avgFocusRatio, bestDayDate || null, worstDayDate || null,
      topProjectsJson, commonDriftHoursJson,
      narrative || "", now, now, isoWeek
    );
  } else {
    service.store.db.prepare(`
      INSERT INTO weekly_summaries (
        id, iso_week, week_start_date, total_focus_minutes, total_drift_minutes, total_pomos,
        avg_focus_ratio, best_day_date, worst_day_date, top_projects_json, common_drift_hours_json,
        narrative, rolled_up_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(), isoWeek, weekStartDate,
      totalFocusMinutes, totalDriftMinutes, totalPomos,
      avgFocusRatio, bestDayDate || null, worstDayDate || null,
      topProjectsJson, commonDriftHoursJson,
      narrative || "", now, now, now
    );
  }
}

module.exports = { run, isoWeekBounds, lastCompletedIsoWeek, dateToIsoWeek };
