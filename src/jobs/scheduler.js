const crypto = require("crypto");

const { run: runDailyRollup, yesterdayDate, todayDate } = require("./daily-rollup");
const { run: runEventDispatcher } = require("./events-dispatch");
const { run: runPatternsRecompute } = require("./patterns-recompute");
const { run: runGoalsSync } = require("./goals-sync");
const { run: runWeeklyRollup, lastCompletedIsoWeek } = require("./weekly-rollup");
const { run: runStandingChecks } = require("./standing-checks");
const { createWeatherCheckState, maybeRunScheduledWeatherCheck } = require("./weather-check");
const { emitDayWrapped } = require("../core/pet-events");
const { HealthService } = require("../services/health-service");
const { TimeManagerService } = require("../services/time-manager-service");
const { hasRecoverySignals } = require("../services/energy-overview");

/**
 * Start the in-process job scheduler.
 *
 * @param {object} config
 * @returns {{ stop(): void }}
 */
function startScheduler(config, {
  onAutoLoopCapped = null,
  weatherOutlookService = null,
  weatherRiskService = null,
  onWeatherRiskAccepted = null,
} = {}) {
  const timers = [];
  const timerExpiryService = new TimeManagerService({ config });
  const weatherCheckState = createWeatherCheckState();

  // Timed sessions expire independently of the browser. A one-second cadence
  // keeps auto-started breaks/pomos aligned with the visible countdown while
  // stop credit remains anchored to the exact planned end.
  timers.push(setInterval(() => {
    try {
      maybeAdvanceElapsedSession(config, { service: timerExpiryService, onAutoLoopCapped });
    } catch (error) {
      console.error("[cyberboss] scheduler: timer expiry error:", error);
    }
  }, 1_000));

  // Scheduled Mac-side weather checks (D56): a minute cadence is enough to hit
  // each slot inside its grace window.
  const runWeatherCheck = () => maybeRunScheduledWeatherCheck(config, {
    outlookService: weatherOutlookService,
    riskService: weatherRiskService,
    state: weatherCheckState,
    onNotification: onWeatherRiskAccepted,
  }).then((result) => {
    if (result.ran) {
      console.log(
        `[cyberboss] scheduler: weather check slot=${result.slot}`
        + ` horizon=${result.horizonHours}h risks=${result.risks.join(",") || "none"}`
      );
    }
  }).catch((error) => {
    console.error("[cyberboss] scheduler: weather check error:", error);
  });
  timers.push(setInterval(runWeatherCheck, 60_000));
  void runWeatherCheck();

  // Event dispatcher: every 30s
  timers.push(setInterval(() => {
    runEventDispatcher(config).catch((error) => {
      console.error("[cyberboss] scheduler: event dispatcher error:", error);
    });
  }, 30_000));

  // Daily rollup check: every 5 min
  timers.push(setInterval(() => {
    maybeRunDailyRollup(config).catch((error) => {
      console.error("[cyberboss] scheduler: daily rollup error:", error);
    });
  }, 5 * 60 * 1000));

  // Standing presence checks (bedtime / morning): every 5 min
  timers.push(setInterval(() => {
    try {
      runStandingChecks(config);
    } catch (error) {
      console.error("[cyberboss] scheduler: standing checks error:", error);
    }
  }, 5 * 60 * 1000));

  // Patterns recompute: every 6h
  timers.push(setInterval(() => {
    runPatternsRecompute(config).catch((error) => {
      console.error("[cyberboss] scheduler: patterns recompute error:", error);
    });
  }, 6 * 60 * 60 * 1000));

  // Goals sync: every 1h
  timers.push(setInterval(() => {
    runGoalsSync(config).catch((error) => {
      console.error("[cyberboss] scheduler: goals sync error:", error);
    });
  }, 60 * 60 * 1000));

  // Weekly rollup check: every 6h (checks if current week completed and summary missing)
  timers.push(setInterval(() => {
    maybeRunWeeklyRollup(config).catch((error) => {
      console.error("[cyberboss] scheduler: weekly rollup check error:", error);
    });
  }, 6 * 60 * 60 * 1000));

  // Daily summary repair: every 30 min, re-ask the agent for missing narratives.
  timers.push(setInterval(() => {
    maybeRunMissingDailyNarrativeEvents(config).catch((error) => {
      console.error("[cyberboss] scheduler: narrative repair error:", error);
    });
  }, 30 * 60 * 1000));

  // Health sync: hourly check; per-date freshness guards keep actual API calls
  // rare (today retries every ~45min only until its sleep/HRV/RHR settle).
  timers.push(setInterval(() => {
    maybeRunDailyHealthSync(config).catch((error) => {
      console.error("[cyberboss] scheduler: health sync error:", error);
    });
  }, 60 * 60 * 1000));

  // Stale session guard: every 10 min, auto-close forgotten timer sessions.
  timers.push(setInterval(() => {
    maybeAutoCloseStaleSession(config).catch((error) => {
      console.error("[cyberboss] scheduler: stale session guard error:", error);
    });
  }, 10 * 60 * 1000));

  // Run all jobs immediately on startup (non-blocking)
  void runEventDispatcher(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup dispatcher error:", error);
  });
  void maybeRunDailyRollup(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup rollup error:", error);
  });
  void runPatternsRecompute(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup patterns error:", error);
  });
  void runGoalsSync(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup goals sync error:", error);
  });
  void maybeRunWeeklyRollup(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup weekly rollup error:", error);
  });
  void maybeRunMissingDailyNarrativeEvents(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup narrative repair error:", error);
  });
  void maybeRunDailyHealthSync(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup health sync error:", error);
  });
  void maybeAutoCloseStaleSession(config).catch((error) => {
    console.error("[cyberboss] scheduler: startup stale session guard error:", error);
  });
  try {
    maybeAdvanceElapsedSession(config, { service: timerExpiryService });
  } catch (error) {
    console.error("[cyberboss] scheduler: startup timer expiry error:", error);
  }

  console.log("[cyberboss] scheduler started: timer-expiry=1s, dispatcher=30s, rollup-check=5min, standing-checks=5min, patterns=6h, goals=1h, weekly=6h, narrative-repair=30min, health-sync=1h, stale-session=10min, weather-check=1min");

  return {
    stop() {
      for (const timer of timers) {
        clearInterval(timer);
      }
      console.log("[cyberboss] scheduler stopped");
    },
  };
}

/**
 * Run daily rollup for yesterday if it hasn't been done yet.
 * Also triggers if it's after 23:55 local time and today's rollup is missing.
 */
async function maybeRunDailyRollup(config) {
  const service = new TimeManagerService({ config });
  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";

  // Always try yesterday first (covers startup case)
  const yesterday = yesterdayDate(timeZone);
  const existingYesterday = service.store.getDailySummaryRow(yesterday);

  if (!existingYesterday || !existingYesterday.rolled_up_at) {
    console.log(`[cyberboss] scheduler: running daily rollup for yesterday=${yesterday}`);
    const report = await runDailyRollup(config, { date: yesterday });
    console.log(`[cyberboss] scheduler: daily rollup done date=${report.date} focus=${report.focusMinutes}m pomos=${report.pomosCompleted}`);
    return;
  }

  // If it's after 23:55 local time, consider rolling up today
  const now = new Date();
  const localHour = Number(new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hour12: false,
  }).format(now));
  const localMinute = Number(new Intl.DateTimeFormat("en-US", {
    timeZone,
    minute: "numeric",
    hour12: false,
  }).format(now));

  const isLateNight = localHour === 23 && localMinute >= 55;
  if (isLateNight) {
    const today = todayDate(timeZone);
    const existingToday = service.store.getDailySummaryRow(today);
    if (!existingToday || !existingToday.rolled_up_at) {
      console.log(`[cyberboss] scheduler: running late-night daily rollup for today=${today}`);
      const report = await runDailyRollup(config, { date: today });
      console.log(`[cyberboss] scheduler: daily rollup done date=${report.date} focus=${report.focusMinutes}m pomos=${report.pomosCompleted}`);
      // The day's record is closed; the desktop pet tidies up alongside it
      // (D63). Only this end-of-day pass counts — the yesterday rollup above
      // is a startup catch-up that can run at any hour.
      emitDayWrapped({ date: report.date });
    }
  }
}

/**
 * Run weekly rollup for the last completed ISO week if it hasn't been done yet.
 */
async function maybeRunWeeklyRollup(config) {
  const service = new TimeManagerService({ config });
  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const isoWeek = lastCompletedIsoWeek(timeZone);

  const existing = service.store.db.prepare(
    "SELECT id FROM weekly_summaries WHERE iso_week = ?"
  ).get(isoWeek);

  if (!existing) {
    console.log(`[cyberboss] scheduler: running weekly rollup for ${isoWeek}`);
    const report = await runWeeklyRollup(config, { isoWeek });
    console.log(`[cyberboss] scheduler: weekly rollup done week=${report.isoWeek} focus=${report.totalFocusMinutes}m pomos=${report.totalPomos}`);
  }
}

async function maybeRunMissingDailyNarrativeEvents(config) {
  const service = new TimeManagerService({ config });
  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const nowIso = new Date().toISOString();
  const from = localDateOffset(timeZone, -6);
  const to = todayDate(timeZone);
  const rows = service.store.db.prepare(`
    SELECT date, focus_minutes, pomos_completed, tasks_completed
    FROM daily_summaries
    WHERE date >= ? AND date <= ?
      AND rolled_up_at IS NOT NULL
      AND COALESCE(TRIM(narrative), '') = ''
      AND (focus_minutes > 0 OR pomos_completed > 0 OR tasks_completed > 0 OR drift_minutes > 0 OR admin_minutes > 0 OR meal_minutes > 0)
    ORDER BY date DESC
    LIMIT 3
  `).all(from, to);

  let queued = 0;
  for (const row of rows) {
    const cooldownKey = `event:day_ended:narrative_retry:${row.date}`;
    if (service.store.isAgentEventCoolingDown(cooldownKey, nowIso, 12 * 60)) {
      continue;
    }
    service.store.insertAgentEvent({
      id: crypto.randomUUID(),
      kind: "event:day_ended",
      cooldownKey,
      payloadJson: JSON.stringify({
        date: row.date,
        focusMinutes: row.focus_minutes || 0,
        pomosCompleted: row.pomos_completed || 0,
        tasksCompleted: row.tasks_completed || 0,
        narrativeMissing: true,
      }),
      triggeredAt: nowIso,
      createdAt: nowIso,
    });
    queued += 1;
  }
  if (queued) {
    console.log(`[cyberboss] scheduler: queued ${queued} missing daily narrative event(s)`);
  }
  return { queued };
}

/**
 * Auto-close forgotten timer sessions so they can't linger for days:
 * - paused longer than timeManagerStalePausedMinutes → stop now (the paused
 *   tail is already excluded from actual time by paused_seconds);
 * - running unattended longer than timeManagerStaleRunningMinutes → stop and
 *   credit only the planned duration, since the real focus time is unknown.
 */
async function maybeAutoCloseStaleSession(config) {
  const service = new TimeManagerService({ config });
  const active = service.store.getActiveSession();
  if (!active) {
    return { closed: false };
  }

  const nowMs = Date.now();
  const stalePausedMs = Math.max(1, config.timeManagerStalePausedMinutes || 180) * 60 * 1000;
  const staleRunningMs = Math.max(1, config.timeManagerStaleRunningMinutes || 720) * 60 * 1000;

  if (active.paused_at) {
    const pausedForMs = nowMs - Date.parse(active.paused_at);
    if (pausedForMs < stalePausedMs) {
      return { closed: false };
    }
    const note = appendNote(active.note, "auto-closed: paused too long");
    const session = service.stopSession({ sessionId: active.id, note });
    console.log(`[cyberboss] scheduler: auto-closed paused session id=${active.id} pausedMinutes=${Math.round(pausedForMs / 60000)}`);
    return { closed: true, reason: "stale_paused", session };
  }

  const runningMs = nowMs - Date.parse(active.start_at) - (active.paused_seconds || 0) * 1000;
  if (runningMs < staleRunningMs) {
    return { closed: false };
  }
  const plannedMinutes = Math.max(active.planned_minutes || 0, 25);
  const endMs = Math.min(
    nowMs,
    Date.parse(active.start_at) + plannedMinutes * 60 * 1000 + (active.paused_seconds || 0) * 1000
  );
  const note = appendNote(active.note, "auto-closed: left running, credited planned duration");
  const session = service.stopSession({
    sessionId: active.id,
    endedAt: new Date(endMs).toISOString(),
    note,
  });
  console.log(`[cyberboss] scheduler: auto-closed running session id=${active.id} runningHours=${(runningMs / 3600000).toFixed(1)}`);
  return { closed: true, reason: "stale_running", session };
}

function maybeAdvanceElapsedSession(config, { service = null, onAutoLoopCapped = null } = {}) {
  const timeManager = service || new TimeManagerService({ config });
  const result = timeManager.advanceElapsedSession();
  if (result.transitioned) {
    console.log(
      `[cyberboss] scheduler: timer expired mode=${result.stopped?.mode || "?"}`
      + ` next=${result.started?.mode || "idle"}`
      + ` session=${result.stopped?.id || "?"}`
      + (result.autoLoopCapped ? " autoLoopCapped=true" : "")
    );
  }
  if (result.autoLoopCapped && typeof onAutoLoopCapped === "function") {
    Promise.resolve(onAutoLoopCapped(result)).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[cyberboss] auto-loop cap callback failed: ${message}`);
    });
  }
  return result;
}

function appendNote(existing, suffix) {
  const base = String(existing || "").trim();
  return base ? `${base} · ${suffix}` : suffix;
}

async function maybeRunDailyHealthSync(config) {
  const health = new HealthService({ config });
  if (!health.isConfigured()) {
    return { synced: false, reason: "not_configured" };
  }
  if (!health.isAuthorized()) {
    return { synced: false, reason: "not_authorized" };
  }

  const service = new TimeManagerService({ config });
  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const yesterday = yesterdayDate(timeZone);
  const today = todayDate(timeZone);
  const dates = localHealthHour(timeZone) >= 7 ? [today, yesterday] : [yesterday];
  const results = [];

  for (const date of dates) {
    const existing = service.getHealthLog(date);
    const ageMs = existing?.updated_at ? Date.now() - Date.parse(existing.updated_at) : Infinity;
    // Today's steps land in near-real-time but sleep/HRV/RHR only settle after
    // wake-up — a steps-only row is not "synced" for pacing purposes, so keep
    // retrying at a short interval until recovery signals arrive, then relax.
    const todayFreshMs = hasRecoverySignals(existing) ? 4 * 60 * 60 * 1000 : 45 * 60 * 1000;
    if ((date === yesterday && isUsefulHealthLog(existing)) || (date === today && ageMs < todayFreshMs)) {
      results.push({ synced: false, reason: "already_synced", date });
      continue;
    }

    const raw = await health.fetchDaySummary(date);
    const stored = service.upsertHealthLog({
      ...raw.parsed,
      source: "google_health",
    });
    const synced = raw.synced.length ? raw.synced.join(",") : "none";
    const errors = raw.errors.length ? ` errors=${raw.errors.length}` : "";
    console.log(`[cyberboss] scheduler: health sync done date=${date} synced=${synced}${errors}`);
    results.push({ synced: true, date, stored, errors: raw.errors });
  }

  return {
    synced: results.some((result) => result.synced),
    results,
  };
}

function isUsefulHealthLog(row) {
  if (!row) {
    return false;
  }
  const fields = [
    "sleep_start",
    "sleep_end",
    "deep_sleep_min",
    "light_sleep_min",
    "rem_sleep_min",
    "hrv",
    "rhr",
    "spo2",
    "steps",
    "active_zone_minutes",
    "active_energy_kcal",
  ];
  return fields.some((field) => row[field] !== null && row[field] !== undefined && row[field] !== "");
}

function localDateOffset(timeZone, offsetDays) {
  const date = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function localHealthHour(timeZone) {
  return Number(new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "America/New_York",
    hour: "2-digit",
    hourCycle: "h23",
  }).format(new Date()));
}

module.exports = {
  startScheduler,
  maybeRunDailyRollup,
  maybeRunWeeklyRollup,
  maybeRunMissingDailyNarrativeEvents,
  maybeRunDailyHealthSync,
  maybeAutoCloseStaleSession,
  maybeAdvanceElapsedSession,
};
