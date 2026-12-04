// Pairs subjective energy check-ins with daily focus output so the stats page
// can compare reported energy and recorded focus. The recommender handles pacing separately.

const LEVEL_VALUES = { low: 1, medium: 2, high: 3 };
const VALUE_LEVELS = { 1: "low", 2: "medium", 3: "high" };

/**
 * @param {Array<{level: string, recordedAt: string}>} checkins
 * @param {Array<{date: string, focusMinutes: number}>} dailyFocus
 * @param {(at: Date) => string} toLocalDate - maps a timestamp to local YYYY-MM-DD
 */
function buildEnergyFocusInsight({ checkins = [], dailyFocus = [], toLocalDate }) {
  const focusByDate = new Map();
  for (const row of dailyFocus) {
    if (row && row.date) {
      focusByDate.set(row.date, Math.max(0, Number(row.focusMinutes) || 0));
    }
  }

  const levelsByDate = new Map();
  for (const checkin of checkins) {
    const value = LEVEL_VALUES[String(checkin?.level || "").toLowerCase()];
    if (!value || !checkin.recordedAt) {
      continue;
    }
    const date = toLocalDate(new Date(checkin.recordedAt));
    if (!levelsByDate.has(date)) {
      levelsByDate.set(date, []);
    }
    levelsByDate.get(date).push(value);
  }

  const perDay = [];
  for (const [date, values] of [...levelsByDate.entries()].sort()) {
    if (!focusByDate.has(date)) {
      continue;
    }
    const average = values.reduce((sum, value) => sum + value, 0) / values.length;
    const level = VALUE_LEVELS[Math.min(3, Math.max(1, Math.round(average)))];
    perDay.push({ date, level, checkins: values.length, focusMinutes: focusByDate.get(date) });
  }

  const byLevel = {};
  for (const level of ["low", "medium", "high"]) {
    const rows = perDay.filter((day) => day.level === level);
    byLevel[level] = {
      days: rows.length,
      avgFocusMinutes: rows.length
        ? Math.round(rows.reduce((sum, day) => sum + day.focusMinutes, 0) / rows.length)
        : null,
    };
  }

  return { perDay, byLevel, pairedDays: perDay.length };
}

module.exports = { buildEnergyFocusInsight };
