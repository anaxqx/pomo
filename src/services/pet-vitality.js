// Slow-moving pet mood, derived from the existing showing-up score.
//
// The pet needs a variable whose time constant is *days*, not seconds. Every
// other signal in the system is instantaneous (presence, focus,
// interruptibility), so "it is less lively because nothing has happened for
// three days" has nowhere to come from today.
//
// Two rules make this safe to render, and both come from D18/D21:
//
// 1. It reuses `presence-score` rather than inventing a parallel scoring
//    system. There is one definition of "she showed up and started something",
//    and this is a read of it.
// 2. It can go flat, never accusatory. Low vitality renders as sleepy — lower
//    posture, slower breathing, fewer movements — and the pet has no mouth, so
//    it cannot say why. A day spent present but not working still lands in the
//    normal band; only a stretch of total absence reaches `low`. The showing-up
//    score reflects recorded presence and session starts.

// The point ceilings from presence-score.computeDayScore: morning 25 +
// evening 25 = 50 for being around, start 30 + sustain 20 = 50 for working.
const PRESENCE_POINTS_MAX = 50;
const FOCUS_POINTS_MAX = 50;

// Focus has a higher weight so recent timer use affects the display. An all-chat, no-timer day scores
// 0.35 (bottom of `normal`); the same day with one 25-minute session scores
// 0.87 (`high`). Absence is what reaches `low`, not idleness.
const PRESENCE_WEIGHT = 0.35;
const FOCUS_WEIGHT = 0.65;

// Half-life in days for the exponential moving average. 2.5 days means a good
// day still shows three days later and a bad one is not permanent.
const HALF_LIFE_DAYS = 2.5;

const HIGH_THRESHOLD = 0.6;
const NORMAL_THRESHOLD = 0.3;

const LEVELS = ["low", "normal", "high"];
const BODY_STATES = ["perky", "normal", "droopy", "dozing", "focused"];

/**
 * Per-day liveliness in [0, 1] from one `presence-score` day row.
 */
function dayLiveliness(day) {
  const components = day && typeof day === "object" ? day.components || {} : {};
  const presence = clamp01(
    (toPoints(components.morning) + toPoints(components.evening)) / PRESENCE_POINTS_MAX
  );
  const focus = clamp01(
    (toPoints(components.start) + toPoints(components.sustain)) / FOCUS_POINTS_MAX
  );
  return clamp01(PRESENCE_WEIGHT * presence + FOCUS_WEIGHT * focus);
}

/**
 * Vitality from a `getPresenceScore()` result.
 *
 * `recentDays` is oldest-first and ends with today. Today is deliberately kept
 * out of the average and allowed only to raise the result: at 09:00 today's
 * score is near zero by construction, and a pet that sags every morning and
 * recovers every evening is reporting the clock, not the week.
 */
function computeVitality({ recentDays = [], today = "" } = {}) {
  const days = Array.isArray(recentDays) ? recentDays.filter((day) => day && day.date) : [];
  if (!days.length) {
    return {
      level: "normal",
      score: null,
      evidence: ["no_history"],
    };
  }

  const todayDate = String(today || days[days.length - 1].date);
  const completed = days.filter((day) => day.date < todayDate);
  const todayRow = days.find((day) => day.date === todayDate) || null;
  const todayValue = todayRow ? dayLiveliness(todayRow) : 0;

  if (!completed.length) {
    // First day of history. Seed from today rather than declaring her flat.
    return {
      level: resolveLevel(Math.max(todayValue, NORMAL_THRESHOLD)),
      score: round2(Math.max(todayValue, NORMAL_THRESHOLD)),
      evidence: ["first_day", `today:${round2(todayValue)}`],
    };
  }

  const alpha = 1 - Math.pow(0.5, 1 / HALF_LIFE_DAYS);
  let ema = dayLiveliness(completed[0]);
  for (let index = 1; index < completed.length; index += 1) {
    ema += alpha * (dayLiveliness(completed[index]) - ema);
  }

  const score = clamp01(Math.max(ema, todayValue));
  const evidence = [
    `days:${completed.length}`,
    `avg:${round2(ema)}`,
  ];
  if (todayValue > ema) {
    evidence.push(`today_lifted:${round2(todayValue)}`);
  }
  const daysSinceFocus = countDaysSinceFocus(completed);
  if (daysSinceFocus > 0) {
    evidence.push(`days_since_focus:${daysSinceFocus}`);
  }

  return { level: resolveLevel(score), score: round2(score), evidence };
}

/**
 * Which body the menu bar should draw.
 *
 * A focus session outranks vitality: while a timer runs the pet holds still and
 * keeps her company, whatever kind of week it has been.
 *
 * A presence gap reads as `dozing`, never as "she left". During a commute the
 * laptop is closed and off the network, so snapshots stop arriving and the
 * estimator correctly reports `unknown`. The honest drawing for "I cannot see
 * you" is a sleeping animal, not an empty chair.
 *
 * `unmonitored` is a different thing from `unknown` and must not collapse into
 * it: it means no observer is configured at all, so presence is not a signal
 * here and vitality alone decides. Without this split, anyone running the menu
 * bar without the observer would see a permanently asleep pet.
 */
/**
 * The body ladder, most specific first. The order is the design:
 *
 * A focus session outranks everything — she is working, and that is what the
 * pet should show. Then the two ways of being *gone*: a device-presence gap
 * (minutes: "I cannot see you") and sustained absence across days (the
 * vitality floor). Both render as the deepest sleep, because both mean the
 * same thing at a glance and neither is an accusation (D18/D21).
 *
 * `hasPlan` sits above vitality:high deliberately. An unplanned day reads as
 * drowsy even on a streak, so the prompt to plan is visible when it is still
 * useful, and the liveliest body is reserved for a day that is both planned
 * and going well. Note the consequence: before she plans, mornings are drowsy
 * by construction. That is intended — it is a nudge to plan, not a verdict on
 * the day — but it is the one place this ladder reports the clock.
 *
 * `hasPlan: null` means "not known" (no planning surface wired up) and is
 * treated as planned, so a missing signal never makes the pet look asleep.
 */
function chooseBodyState({ vitality = "normal", presence = "unknown", focus = "none", hasPlan = null } = {}) {
  if (focus === "pomodoro_active") {
    return { body: "focused", reason: "focus_session_active" };
  }
  if (presence === "away" || presence === "possibly_away" || presence === "unknown") {
    return { body: "dozing", reason: `presence:${presence}` };
  }
  if (vitality === "low") {
    return { body: "dozing", reason: "vitality:low" };
  }
  if (hasPlan === false) {
    return { body: "droopy", reason: "no_plan_today" };
  }
  if (vitality === "high") {
    return { body: "perky", reason: "vitality:high" };
  }
  return { body: "normal", reason: `vitality:${vitality}` };
}

function countDaysSinceFocus(completed) {
  let count = 0;
  for (let index = completed.length - 1; index >= 0; index -= 1) {
    const components = completed[index].components || {};
    if (toPoints(components.start) > 0) {
      return count;
    }
    count += 1;
  }
  return count;
}

function resolveLevel(score) {
  if (score >= HIGH_THRESHOLD) {
    return "high";
  }
  if (score >= NORMAL_THRESHOLD) {
    return "normal";
  }
  return "low";
}

function toPoints(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function clamp01(value) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

module.exports = {
  computeVitality,
  chooseBodyState,
  dayLiveliness,
  resolveLevel,
  BODY_STATES,
  LEVELS,
  HALF_LIFE_DAYS,
  HIGH_THRESHOLD,
  NORMAL_THRESHOLD,
};
