function buildEnergyOverview({ service, now = new Date(), days = 14 } = {}) {
  const timeZone = service.resolveTimeZone();
  const today = formatLocalDate(now, timeZone);
  const boundedDays = clampInteger(days, 7, 30, 14);
  const from = shiftDate(today, -(boundedDays - 1));
  const health = service.getHealthLogRange(from, today);
  const usefulHealth = health.filter(isUsefulHealthLog);
  // Steps sync in near-real-time but sleep/HRV/RHR settle after the day ends,
  // so a same-day steps-only row must not become "latest" and mask the most
  // recent day that has actual recovery signals.
  const recoveryRows = usefulHealth.filter(hasRecoverySignals);
  const latestHealth = recoveryRows.length ? recoveryRows[recoveryRows.length - 1] : null;
  const patterns = service.store.getAllPatterns();
  const peakHours = Array.isArray(patterns?.peak_hour?.top)
    ? patterns.peak_hour.top.filter((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23)
    : [];

  return {
    today,
    latestEnergy: service.getLatestEnergyCheckin(),
    recentEnergy: service.listEnergyCheckins({ limit: 12 }),
    recovery: buildRecoveryContext({ today, rows: recoveryRows, latest: latestHealth }),
    peakHours,
    health: usefulHealth,
  };
}

function buildRecoveryContext({ today, rows, latest }) {
  if (!latest) {
    return {
      status: "missing",
      date: null,
      sampleDays: 0,
      baselineReady: false,
      pacing: "unknown",
      signals: [],
    };
  }

  const ageDays = Math.max(0, dateDistanceDays(latest.date, today));
  const previous = rows.filter((row) => row.date < latest.date);
  const hrvBaseline = median(previous.map((row) => row.hrv).filter(isPositiveNumber));
  const rhrBaseline = median(previous.map((row) => row.rhr).filter(isPositiveNumber));
  const sleepMinutes = resolveSleepMinutes(latest);
  const baselineReady = previous.filter((row) => isPositiveNumber(row.hrv) || isPositiveNumber(row.rhr)).length >= 5;
  const signals = [];
  let pacing = "normal";

  if (isPositiveNumber(sleepMinutes)) {
    if (sleepMinutes < 360) {
      pacing = "lower";
      signals.push("sleep_under_6h");
    } else if (sleepMinutes < 420) {
      pacing = "moderate";
      signals.push("sleep_6_to_7h");
    }
  }

  if (baselineReady && isPositiveNumber(latest.hrv) && isPositiveNumber(hrvBaseline) && latest.hrv < hrvBaseline * 0.8) {
    pacing = lowerPacing(pacing);
    signals.push("hrv_below_baseline");
  }
  if (baselineReady && isPositiveNumber(latest.rhr) && isPositiveNumber(rhrBaseline) && latest.rhr >= rhrBaseline + 5) {
    pacing = lowerPacing(pacing);
    signals.push("rhr_above_baseline");
  }

  if (ageDays > 1) {
    pacing = "unknown";
    signals.push("stale_data");
  }

  return {
    status: ageDays === 0 ? "current" : ageDays === 1 ? "fallback" : "stale",
    date: latest.date,
    sampleDays: rows.length,
    baselineReady,
    pacing,
    signals,
    sleepMinutes: isPositiveNumber(sleepMinutes) ? Math.round(sleepMinutes) : null,
    hrv: isPositiveNumber(latest.hrv) ? Number(latest.hrv) : null,
    rhr: isPositiveNumber(latest.rhr) ? Number(latest.rhr) : null,
    spo2: isPositiveNumber(latest.spo2) ? Number(latest.spo2) : null,
    steps: isPositiveNumber(latest.steps) ? Math.round(latest.steps) : null,
    updatedAt: latest.updated_at || null,
    source: latest.source || "",
    hrvBaseline: baselineReady && isPositiveNumber(hrvBaseline) ? roundOne(hrvBaseline) : null,
    rhrBaseline: baselineReady && isPositiveNumber(rhrBaseline) ? roundOne(rhrBaseline) : null,
  };
}

function isUsefulHealthLog(row) {
  if (!row) return false;
  return [
    "sleep_start", "sleep_end", "deep_sleep_min", "light_sleep_min", "rem_sleep_min",
    "hrv", "rhr", "spo2", "steps", "active_zone_minutes", "active_energy_kcal",
  ].some((key) => row[key] !== null && row[key] !== undefined && row[key] !== "");
}

function hasRecoverySignals(row) {
  if (!row) return false;
  return [
    "sleep_start", "sleep_end", "deep_sleep_min", "light_sleep_min", "rem_sleep_min",
    "hrv", "rhr",
  ].some((key) => row[key] !== null && row[key] !== undefined && row[key] !== "");
}

function resolveSleepMinutes(row) {
  const stages = [row?.deep_sleep_min, row?.light_sleep_min, row?.rem_sleep_min]
    .map(Number)
    .filter((value) => Number.isFinite(value) && value >= 0);
  if (stages.length) {
    return stages.reduce((sum, value) => sum + value, 0);
  }
  const start = Date.parse(row?.sleep_start || "");
  const end = Date.parse(row?.sleep_end || "");
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? (end - start) / 60_000 : null;
}

function lowerPacing(value) {
  if (value === "lower") return value;
  return value === "moderate" ? "lower" : "moderate";
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function shiftDate(date, offsetDays) {
  const shifted = new Date(`${date}T12:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + offsetDays);
  return shifted.toISOString().slice(0, 10);
}

function dateDistanceDays(from, to) {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

function formatLocalDate(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function isPositiveNumber(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0;
}

function clampInteger(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function roundOne(value) {
  return Math.round(value * 10) / 10;
}

module.exports = {
  buildEnergyOverview,
  buildRecoveryContext,
  hasRecoverySignals,
  isUsefulHealthLog,
  resolveSleepMinutes,
};
