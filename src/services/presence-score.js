// "Showing-up score" (出现分) — deterministic daily score rewarding presence
// and starting, not output. Design rules (docs/DECISIONS.md D21):
// - every component is something the user already wants to do;
// - starting counts more than duration (procrastination research: the unit of
//   victory for a procrastinator is the start);
// - streaks carry forgiveness (freeze tokens) so one bad day cannot collapse
//   the system;
// - the score is a mirror, not a whip: agents may celebrate it, never scold.

const GOOD_DAY_THRESHOLD = 60;
const FREEZE_EARN_EVERY_GOOD_DAYS = 5;
const FREEZE_CAP = 3;

// Component weights (sum 100)
const MORNING_POINTS = 25; // surfaced in the morning (message 05:00–10:59)
const EVENING_POINTS = 25; // wrapped up the night (message 20:00–01:59)
const START_POINTS = 30; // started at least one focus session
const SUSTAIN_HALF_POINTS = 10; // ≥25 focus minutes
const SUSTAIN_FULL_POINTS = 20; // ≥50 focus minutes or ≥2 session starts

const LEVELS = [
  { threshold: 0, title: "出现学徒" },
  { threshold: 300, title: "打卡见习" },
  { threshold: 800, title: "作息居民" },
  { threshold: 1500, title: "专注常客" },
  { threshold: 2500, title: "节律匠人" },
  { threshold: 4000, title: "自持师傅" },
  { threshold: 6000, title: "习惯本体" },
];

/**
 * @param {object} input
 * @param {Array<{local_date: string, local_minutes: number}>} input.presence
 *   Presence rows for the day AND the following day (for the 00:00–01:59
 *   late-night wrap-up attribution).
 * @param {string} input.date - local date "YYYY-MM-DD" being scored
 * @param {number} input.sessionStarts - timer sessions started on that date
 * @param {number} input.focusMinutes - focus minutes credited to that date
 */
function computeDayScore({ date, presence = [], sessionStarts = 0, focusMinutes = 0 } = {}) {
  const sameDay = presence.filter((row) => row.local_date === date);
  const nextDate = addDays(date, 1);
  const lateNight = presence.filter(
    (row) => row.local_date === nextDate && row.local_minutes < 2 * 60
  );

  const morning = sameDay.some((row) => row.local_minutes >= 5 * 60 && row.local_minutes < 11 * 60)
    ? MORNING_POINTS
    : 0;
  const evening = sameDay.some((row) => row.local_minutes >= 20 * 60) || lateNight.length
    ? EVENING_POINTS
    : 0;
  const start = sessionStarts >= 1 ? START_POINTS : 0;
  let sustain = 0;
  if (focusMinutes >= 50 || sessionStarts >= 2) {
    sustain = SUSTAIN_FULL_POINTS;
  } else if (focusMinutes >= 25) {
    sustain = SUSTAIN_HALF_POINTS;
  }

  return {
    date,
    total: morning + evening + start + sustain,
    goodDay: morning + evening + start + sustain >= GOOD_DAY_THRESHOLD,
    components: { morning, evening, start, sustain },
  };
}

/**
 * Walk day scores oldest-first, applying freeze tokens: every
 * FREEZE_EARN_EVERY_GOOD_DAYS good days earns one freeze (cap FREEZE_CAP);
 * a bad day consumes a freeze if available, otherwise resets the streak.
 *
 * @param {Array<{date: string, total: number}>} days - consecutive local
 *   dates, oldest first. Gaps are treated as bad days.
 */
function computeStreak(days = []) {
  let current = 0;
  let best = 0;
  let freezes = 0;
  let goodDays = 0;
  let earnCounter = 0;
  let totalScore = 0;
  let previousDate = "";

  for (const day of days) {
    if (previousDate) {
      let gapDate = addDays(previousDate, 1);
      while (gapDate < day.date) {
        ({ current, freezes } = applyBadDay(current, freezes));
        gapDate = addDays(gapDate, 1);
      }
    }
    totalScore += Math.max(0, Number(day.total) || 0);
    if ((Number(day.total) || 0) >= GOOD_DAY_THRESHOLD) {
      current += 1;
      goodDays += 1;
      earnCounter += 1;
      if (earnCounter >= FREEZE_EARN_EVERY_GOOD_DAYS) {
        earnCounter = 0;
        freezes = Math.min(FREEZE_CAP, freezes + 1);
      }
    } else {
      ({ current, freezes } = applyBadDay(current, freezes));
    }
    best = Math.max(best, current);
    previousDate = day.date;
  }

  return { current, best, freezes, goodDays, totalScore, level: resolveLevel(totalScore) };
}

function applyBadDay(current, freezes) {
  if (current > 0 && freezes > 0) {
    return { current, freezes: freezes - 1 }; // freeze consumed, streak survives
  }
  return { current: 0, freezes };
}

function resolveLevel(totalScore) {
  let level = 1;
  let title = LEVELS[0].title;
  let nextThreshold = null;
  for (let index = 0; index < LEVELS.length; index += 1) {
    if (totalScore >= LEVELS[index].threshold) {
      level = index + 1;
      title = LEVELS[index].title;
      nextThreshold = LEVELS[index + 1] ? LEVELS[index + 1].threshold : null;
    }
  }
  return { level, title, nextThreshold };
}

function addDays(date, days) {
  const parsed = new Date(`${date}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function localDateAndMinutes(at, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(at instanceof Date ? at : new Date(at));
  const byType = {};
  for (const part of parts) {
    byType[part.type] = part.value;
  }
  return {
    date: `${byType.year}-${byType.month}-${byType.day}`,
    minutes: (Number(byType.hour) % 24) * 60 + Number(byType.minute),
  };
}

module.exports = {
  computeDayScore,
  computeStreak,
  resolveLevel,
  localDateAndMinutes,
  addDays,
  GOOD_DAY_THRESHOLD,
  FREEZE_EARN_EVERY_GOOD_DAYS,
  FREEZE_CAP,
};
