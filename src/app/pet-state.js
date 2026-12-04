// The payload behind GET /api/pet-state.
//
// This is the whole contract between the server and the macOS menu bar app
// (apps/menubar-pet). It exists so the menu bar stays a *display*: it renders
// what it is told and owns no state of its own.
//
// The timer half is the part that matters architecturally. D25 makes finite
// timer expiry server-owned and exact-end, so this endpoint hands out an
// absolute `endsAtMs` and the client interpolates the countdown between polls
// from that timestamp. A client that ran its own decrementing timer would be a
// second source of truth and would drift; one that stops hearing from the
// server shows a stale marker instead of a wrong number.

const { computeVitality, chooseBodyState } = require("../services/pet-vitality");

const VITALITY_HISTORY_DAYS = 14;
const POLL_SECONDS = 5;

// Mirrors FOCUS_SESSION_MODES in time-manager-service. A running break is a
// running session but not focus: the pet must not hold still and "concentrate
// alongside her" while she is deliberately away from the desk.
const FOCUS_MODES = new Set(["pomo", "stopwatch"]);

function buildPetState({ service, deviceObserver = null, now = () => new Date() } = {}) {
  const nowDate = now();
  const nowMs = nowDate.getTime();

  const status = safely(() => service.getStatus(), { state: "idle", active: null });
  const timer = buildTimer(status, nowMs);

  const presenceScore = safely(
    () => service.getPresenceScore({ historyDays: VITALITY_HISTORY_DAYS }),
    null
  );
  const vitality = computeVitality({
    recentDays: presenceScore?.recentDays || [],
    today: presenceScore?.date || "",
  });

  const observed = readObserver(deviceObserver, status);
  const focus = observed.focus || localFocusState(timer);
  const hasPlan = readHasPlan(service);
  const { body, reason } = chooseBodyState({
    vitality: vitality.level,
    presence: observed.presence.value,
    focus,
    hasPlan,
  });

  return {
    as_of: nowDate.toISOString(),
    body,
    body_reason: reason,
    vitality,
    presence: observed.presence,
    focus_state: focus,
    has_plan: hasPlan,
    timer,
    poll_after_seconds: POLL_SECONDS,
  };
}

/**
 * Whether today has a plan with anything in it. An empty plan row counts as no
 * plan: setting a plan and clearing it is not the same as having one.
 *
 * Returns null when the question cannot be answered (read failure), which
 * `chooseBodyState` treats as planned — a broken read must never make the pet
 * look asleep.
 */
function readHasPlan(service) {
  try {
    const daily = service.getDailyPlan({});
    const blocks = daily?.plan?.blocks;
    return Array.isArray(blocks) && blocks.length > 0;
  } catch {
    return null;
  }
}

/**
 * `remainingSeconds` is the server's answer; turning it into an absolute end
 * here (rather than shipping the raw seconds) is what lets the client redraw
 * every second without asking again, and without inventing its own clock.
 *
 * A paused session has no end time. Sending `endsAtMs: null` makes that
 * unrepresentable on the client instead of relying on it to remember not to
 * count down.
 */
function buildTimer(status, nowMs) {
  const active = status && typeof status === "object" ? status.active : null;
  if (!active) {
    return {
      state: "idle",
      label: "",
      mode: "",
      plannedMinutes: null,
      remainingSeconds: null,
      endsAtMs: null,
    };
  }
  const state = status.state === "paused" ? "paused" : "running";
  const remaining = toFiniteInt(active.remainingSeconds);
  return {
    state,
    label: sessionLabel(active),
    mode: typeof active.mode === "string" ? active.mode : "",
    plannedMinutes: toFiniteInt(active.plannedMinutes ?? active.planned_minutes),
    remainingSeconds: remaining,
    endsAtMs: state === "running" && remaining !== null ? nowMs + remaining * 1000 : null,
  };
}

/**
 * Fallback focus state when no observer is wired up. The estimator computes
 * this properly from the same timer status; this only has to agree with it.
 */
function localFocusState(timer) {
  if (timer.state !== "running") {
    return "none";
  }
  return FOCUS_MODES.has(timer.mode) ? "pomodoro_active" : "break_active";
}

/**
 * A short human label for the menu. Open-ended sessions have no planned end and
 * often no task, so an empty label is a normal outcome, not a missing value.
 */
function sessionLabel(active) {
  const candidates = [
    active?.task?.title,
    active?.taskTitle,
    active?.project?.name,
    active?.note,
    active?.mode,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, 60);
    }
  }
  return "";
}

/**
 * Presence is optional context, not a dependency. When no observer is wired up
 * the pet must not read as permanently asleep, so the absence of an observer is
 * reported as `unmonitored` and vitality decides the body on its own.
 */
function readObserver(deviceObserver, timerStatus) {
  if (!deviceObserver || typeof deviceObserver.buildAgentSummary !== "function") {
    return { presence: { value: "unmonitored", confidence: 0 }, focus: "" };
  }
  try {
    const summary = deviceObserver.buildAgentSummary({ timerStatus });
    const presence = summary?.presence || {};
    const hasDevices = Boolean(summary?.data_freshness?.devices?.length);
    if (!hasDevices) {
      return { presence: { value: "unmonitored", confidence: 0 }, focus: summary?.focus_state || "" };
    }
    return {
      presence: {
        value: typeof presence.value === "string" ? presence.value : "unknown",
        confidence: Number.isFinite(presence.confidence) ? presence.confidence : 0,
      },
      focus: summary?.focus_state || "",
    };
  } catch (error) {
    // An observer failure must never take the menu bar down with it.
    return {
      presence: { value: "unmonitored", confidence: 0, error: String(error?.message || error) },
      focus: "",
    };
  }
}

function safely(read, fallback) {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function toFiniteInt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

module.exports = {
  buildPetState,
  buildTimer,
  POLL_SECONDS,
};
