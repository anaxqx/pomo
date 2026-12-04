// Maps cyberboss state onto Clawd on Desk's state vocabulary. This is the
// whole "behavior logic" of the desktop pet: Clawd owns the window, art, and
// animation; cyberboss decides only which state the creature is in (D61).
//
// Two kinds of mapping live here. The *mood* mapping is a pure function of the
// polled pet-state and is what the pet shows at rest. The *moment* mapping
// covers things that happen at an instant — the companion sent a message, the
// day got wrapped up, she switched tasks — and plays as a brief blip before
// the mood resumes (D62/D63).
//
// `error` and `dizzy` are never produced: they say "something is broken",
// which the pet has no way to be right about and no way to resolve. Everything
// else in Clawd's vocabulary is available. Low mood reads as drowsy, never as
// disappointed (D18/D21), and being gone reads as sleeping, never as "she
// left" (D60).

// Mirrors FOCUS_SESSION_MODES in time-manager-service / FOCUS_MODES in
// pet-state.js: a running break is a running session but not focus.
const FOCUS_MODES = new Set(["pomo", "stopwatch"]);

// While `perky` with no session running, the pet ambles: a roam burst every
// ROAM_EVERY_MS, idle in between. Derived from the clock so the mapping stays
// a pure function; tune the numbers if the pet reads as hyperactive.
const ROAM_EVERY_MS = 10 * 60 * 1000;
const ROAM_BURST_MS = 90 * 1000;

// The neutral event name. Clawd treats specific event names (PreToolUse,
// Stop, SessionStart, PermissionRequest, ...) as agent-lifecycle evidence for
// sessions, recap and permission matching; a name it does not recognize is
// carried as free-form bookkeeping and triggers none of those paths.
const CLAWD_EVENT = "CyberbossState";

/**
 * @param {object} petState payload from buildPetState()
 * @param {number} nowMs used only for the perky roam cadence
 * @returns {{state: string, event: string} | null} null means "say nothing"
 *   (post nothing; Clawd's own stale decay and mouse-idle sleep take over).
 */
function mapPetStateToClawd(petState, nowMs = Date.now()) {
  if (!petState || typeof petState !== "object") return null;

  const timer = petState.timer || {};
  if (timer.state === "running") {
    // A break is deliberate time away from the desk: the pet wanders instead
    // of "concentrating alongside her" (the long_break-as-focus defect class).
    return clawd(FOCUS_MODES.has(timer.mode) ? "working" : "roam");
  }
  if (timer.state === "paused") return clawd("idle");

  switch (petState.body) {
    case "perky":
      // Planned day, going well. `juggling` is the headphones groove — busy
      // and cheerful — with roam bursts so it still moves around the desk.
      return clawd(nowMs % ROAM_EVERY_MS < ROAM_BURST_MS ? "roam" : "juggling");
    case "normal":
      // Clawd rotates its own idle beats here (look around, bubble, reading).
      return clawd("idle");
    case "droopy":
      // No plan yet. `yawning` plays for ~3s and Clawd then settles it into
      // `dozing` on its own, so this reads as yawn-then-doze rather than a
      // held pose. The keep-alive repost re-yawns it occasionally, which is
      // the intended drowsy loop.
      return clawd("yawning");
    case "dozing":
      return clawd("sleeping");
    case "focused":
      // body says focused but the timer half disagrees (e.g. observer-derived
      // focus without a local session); keeping her company is still right.
      return clawd("working");
    default:
      return null;
  }
}

/**
 * A moment worth one brief animation, or null for "show nothing".
 *
 * @param {{type: string, alert?: boolean}} moment
 * @returns {{state: string, event: string, holdMs: number} | null}
 *   `holdMs` is how long the bridge should leave the blip alone before letting
 *   the mood mapping resume. Each value is matched to Clawd's own timing for
 *   that state so the two layers do not fight: a state Clawd auto-returns from
 *   is held just past its return, and a state it holds is held by us instead.
 */
function mapMomentToClawd(moment = {}) {
  switch (moment.type) {
    case "proactive_message":
      // The assistant sent a message. An alert — an escalated nudge, an explicit
      // reminder, a weather risk, a stopped runaway timer — is the one case
      // that should catch the eye, so it gets `attention` (Clawd returns from
      // it after 4s). Ordinary conversation gets `thinking`, which is quiet
      // and has no auto-return, so we hold it ourselves.
      return moment.alert
        ? { state: "attention", event: CLAWD_EVENT, holdMs: 5000 }
        : { state: "thinking", event: CLAWD_EVENT, holdMs: 10000 };
    case "day_wrapped":
      // The nightly rollup closed the day's record; the pet tidies up too.
      // Clawd enforces a 5.5s minimum display on `sweeping`.
      return { state: "sweeping", event: CLAWD_EVENT, holdMs: 6000 };
    case "task_switched":
      // Carrying the new task over. Clawd auto-returns after 3s.
      return { state: "carrying", event: CLAWD_EVENT, holdMs: 3500 };
    default:
      return null;
  }
}

function clawd(state) {
  return { state, event: CLAWD_EVENT };
}

module.exports = {
  mapPetStateToClawd,
  mapMomentToClawd,
  CLAWD_EVENT,
  ROAM_EVERY_MS,
  ROAM_BURST_MS,
};
