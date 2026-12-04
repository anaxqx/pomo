const crypto = require("crypto");

const { TimeManagerService } = require("../services/time-manager-service");

const STOPWORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "have", "will", "been", "when", "what", "your", "their", "they", "then", "than", "into", "over", "also", "some", "just", "more", "task", "work"]);

/**
 * Recomputes behavioral patterns from trailing 30-day window.
 *
 * @param {object} config
 * @returns {Promise<object>} RunReport
 */
async function run(config, { now = new Date() } = {}) {
  const service = new TimeManagerService({ config });
  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const windowStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const windowStartIso = windowStart.toISOString();
  const nowIso = now.toISOString();
  const computedAt = nowIso;

  // --- Fetch sessions in window ---
  const sessions = service.store.db.prepare(`
    SELECT * FROM timer_sessions
    WHERE end_at IS NOT NULL
      AND deleted_at IS NULL
      AND start_at >= ?
    ORDER BY start_at ASC
  `).all(windowStartIso);

  // --- peak_hour pattern ---
  const peakHour = computePeakHour(sessions, timeZone);

  // --- drift_hotspot pattern ---
  const driftHotspot = computeDriftHotspot(sessions, timeZone);

  // --- overestimate_ratio pattern ---
  const overestimateRatio = computeOverestimateRatio(service, windowStartIso);

  // --- abandoned_task_signature pattern ---
  const abandonedTaskSignature = computeAbandonedTaskSignature(service, windowStartIso, nowIso);

  // Upsert all patterns
  upsertPattern(service, "peak_hour", 30, peakHour, computedAt);
  upsertPattern(service, "drift_hotspot", 30, driftHotspot, computedAt);
  upsertPattern(service, "overestimate_ratio", 30, overestimateRatio, computedAt);
  upsertPattern(service, "abandoned_task_signature", 30, abandonedTaskSignature, computedAt);

  // Check for notable thresholds and emit events
  checkNotableThresholds(service, { peakHour, driftHotspot, overestimateRatio }, nowIso);

  return {
    computedAt,
    windowDays: 30,
    sessionCount: sessions.length,
    patterns: {
      peak_hour: peakHour,
      drift_hotspot: driftHotspot,
      overestimate_ratio: overestimateRatio,
      abandoned_task_signature: abandonedTaskSignature,
    },
  };
}

function computePeakHour(sessions, timeZone) {
  const pomosByHour = {};
  const hoursObserved = new Set();

  for (const session of sessions) {
    if (!session.end_at) {
      continue;
    }
    const startHour = getLocalHour(session.start_at, timeZone);
    hoursObserved.add(startHour);

    if (session.mode === "pomo") {
      pomosByHour[startHour] = (pomosByHour[startHour] || 0) + 1;
    }
  }

  const totalWallHours = hoursObserved.size || 1;
  const byHour = Object.entries(pomosByHour).map(([hourStr, pomos]) => {
    const hour = Number(hourStr);
    return {
      hour,
      pomos,
      focusRatio: Math.round((pomos / totalWallHours) * 100) / 100,
    };
  }).sort((a, b) => b.focusRatio - a.focusRatio);

  const top = byHour.slice(0, 3).map((entry) => entry.hour);

  return { byHour, top };
}

function computeDriftHotspot(sessions, timeZone) {
  const driftByHour = {};

  for (const session of sessions) {
    if (!session.end_at || session.mode !== "drift") {
      continue;
    }
    const startHour = getLocalHour(session.start_at, timeZone);
    driftByHour[startHour] = (driftByHour[startHour] || 0) + 1;
  }

  const byHour = Object.entries(driftByHour).map(([hourStr, count]) => ({
    hour: Number(hourStr),
    count,
  })).sort((a, b) => b.count - a.count);

  const top = byHour.slice(0, 3).map((entry) => entry.hour);

  return { byHour, top };
}

function computeOverestimateRatio(service, windowStartIso) {
  // Tasks completed in window with both estimated and actual data
  const completedTasks = service.store.db.prepare(`
    SELECT t.id, t.title, t.estimated_minutes, t.completed_at,
      COALESCE(SUM(
        CASE WHEN s.end_at IS NOT NULL AND s.mode = 'pomo'
          THEN MAX(0, CAST((julianday(s.end_at) - julianday(s.start_at)) * 86400 AS INTEGER) - COALESCE(s.paused_seconds, 0))
        ELSE 0 END
      ), 0) AS actual_seconds
    FROM tasks t
    LEFT JOIN timer_sessions s ON s.task_id = t.id AND s.end_at IS NOT NULL AND s.deleted_at IS NULL
    WHERE t.completed_at >= ?
      AND t.deleted_at IS NULL
      AND t.estimated_minutes > 0
      AND NOT EXISTS (
        SELECT 1 FROM tasks child
        WHERE child.parent_task_id = t.id AND child.deleted_at IS NULL AND child.abandoned_at IS NULL
      )
    GROUP BY t.id
  `).all(windowStartIso);

  if (!completedTasks.length) {
    return { globalRatio: 1.0, taskCount: 0, byKeyword: [] };
  }

  const tasksWithData = completedTasks.filter((task) => task.actual_seconds > 0);

  if (!tasksWithData.length) {
    return { globalRatio: 1.0, taskCount: 0, byKeyword: [] };
  }

  // Global ratio
  const totalActualMinutes = tasksWithData.reduce((sum, t) => sum + t.actual_seconds / 60, 0);
  const totalEstimatedMinutes = tasksWithData.reduce((sum, t) => sum + t.estimated_minutes, 0);
  const globalRatio = totalEstimatedMinutes > 0
    ? Math.round((totalActualMinutes / totalEstimatedMinutes) * 100) / 100
    : 1.0;

  // By keyword
  const keywordMap = {};
  for (const task of tasksWithData) {
    const keywords = extractKeywords(task.title);
    const ratio = task.actual_seconds / 60 / task.estimated_minutes;
    for (const kw of keywords) {
      if (!keywordMap[kw]) {
        keywordMap[kw] = { ratioSum: 0, samples: 0 };
      }
      keywordMap[kw].ratioSum += ratio;
      keywordMap[kw].samples += 1;
    }
  }

  const byKeyword = Object.entries(keywordMap)
    .filter(([, data]) => data.samples >= 2)
    .map(([keyword, data]) => ({
      keyword,
      ratio: Math.round((data.ratioSum / data.samples) * 100) / 100,
      samples: data.samples,
    }))
    .sort((a, b) => b.samples - a.samples)
    .slice(0, 10);

  return {
    globalRatio,
    taskCount: tasksWithData.length,
    byKeyword,
  };
}

function computeAbandonedTaskSignature(service, windowStartIso, nowIso) {
  const sevenDaysAgo = new Date(Date.parse(nowIso) - 7 * 24 * 60 * 60 * 1000).toISOString();

  const candidates = service.store.db.prepare(`
    SELECT id, title, abandoned_at, completed_at, updated_at, created_at
    FROM tasks
    WHERE created_at >= ?
      AND deleted_at IS NULL
  `).all(windowStartIso);

  const keywordMap = {};
  for (const task of candidates) {
    const isAbandoned = task.abandoned_at != null
      || (task.completed_at == null && task.updated_at < sevenDaysAgo);

    const keywords = extractKeywords(task.title);
    for (const kw of keywords) {
      if (!keywordMap[kw]) {
        keywordMap[kw] = { abandoned: 0, total: 0 };
      }
      keywordMap[kw].total += 1;
      if (isAbandoned) {
        keywordMap[kw].abandoned += 1;
      }
    }
  }

  const result = Object.entries(keywordMap)
    .filter(([, data]) => data.total >= 2)
    .map(([keyword, data]) => ({
      keyword,
      abandonmentRate: Math.round((data.abandoned / data.total) * 100) / 100,
      samples: data.total,
    }))
    .filter((entry) => entry.abandonmentRate > 0)
    .sort((a, b) => b.abandonmentRate - a.abandonmentRate)
    .slice(0, 10);

  return result;
}

function upsertPattern(service, kind, windowDays, payload, computedAt) {
  const payloadJson = JSON.stringify(payload);
  const existing = service.store.db.prepare("SELECT kind FROM patterns WHERE kind = ?").get(kind);
  if (existing) {
    service.store.db.prepare(`
      UPDATE patterns SET window_days = ?, payload_json = ?, computed_at = ?
      WHERE kind = ?
    `).run(windowDays, payloadJson, computedAt, kind);
  } else {
    service.store.db.prepare(`
      INSERT INTO patterns (kind, window_days, payload_json, computed_at)
      VALUES (?, ?, ?, ?)
    `).run(kind, windowDays, payloadJson, computedAt);
  }
}

function checkNotableThresholds(service, { peakHour, driftHotspot, overestimateRatio }, nowIso) {
  const events = [];

  // peak_hour: focusRatio > 0.6
  if (peakHour.byHour.some((h) => h.focusRatio > 0.6)) {
    events.push({ kind: "peak_hour", cooldownKey: "event:pattern_detected:peak_hour", payload: { kind: "peak_hour", top: peakHour.top } });
  }

  // drift_hotspot: count > 5
  if (driftHotspot.byHour.some((h) => h.count > 5)) {
    events.push({ kind: "drift_hotspot", cooldownKey: "event:pattern_detected:drift_hotspot", payload: { kind: "drift_hotspot", top: driftHotspot.top } });
  }

  // overestimate_ratio: globalRatio > 1.5
  if (overestimateRatio.globalRatio > 1.5) {
    events.push({ kind: "overestimate_ratio", cooldownKey: "event:pattern_detected:overestimate_ratio", payload: { kind: "overestimate_ratio", globalRatio: overestimateRatio.globalRatio } });
  }

  const cooldownDays = 7;
  for (const event of events) {
    if (!service.store.isAgentEventCoolingDown(event.cooldownKey, nowIso, cooldownDays * 24 * 60)) {
      service.store.insertAgentEvent({
        id: crypto.randomUUID(),
        kind: "event:pattern_detected",
        cooldownKey: event.cooldownKey,
        payloadJson: JSON.stringify(event.payload),
        triggeredAt: nowIso,
        createdAt: nowIso,
      });
    }
  }
}

function getLocalHour(isoString, timeZone) {
  const date = new Date(isoString);
  return Number(new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "America/New_York",
    hour: "numeric",
    hour12: false,
  }).format(date));
}

function extractKeywords(title) {
  if (!title || typeof title !== "string") {
    return [];
  }
  return title
    .toLowerCase()
    .split(/\W+/)
    .filter((word) => word.length >= 4 && !STOPWORDS.has(word));
}

module.exports = { run };
