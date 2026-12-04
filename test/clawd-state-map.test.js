const test = require("node:test");
const assert = require("node:assert/strict");

const {
  mapPetStateToClawd,
  mapMomentToClawd,
  CLAWD_EVENT,
  ROAM_EVERY_MS,
  ROAM_BURST_MS,
} = require("../src/services/clawd-state-map");

// The resting vocabulary: what the pet may show when nothing just happened.
// Moments (D63) add brief blips on top and are asserted separately.
const MOOD_STATES = new Set(["working", "roam", "juggling", "idle", "yawning", "sleeping"]);

// Never produced by anything, mood or moment. `error`/`dizzy` say "something
// is broken", which the pet has no way to be right about and no way to
// resolve (D63).
const FORBIDDEN = new Set(["error", "dizzy"]);

function petState({ body = "normal", timerState = "idle", mode = "" } = {}) {
  return {
    body,
    vitality: { level: "normal", score: 0.4 },
    presence: { value: "active", confidence: 0.9 },
    timer: { state: timerState, mode, label: "", plannedMinutes: null, remainingSeconds: null, endsAtMs: null },
  };
}

// Mid-burst and mid-quiet instants of the perky roam cadence.
const ROAMING_NOW = Math.floor(ROAM_BURST_MS / 2);
const QUIET_NOW = ROAM_BURST_MS + Math.floor((ROAM_EVERY_MS - ROAM_BURST_MS) / 2);

test("a running focus session is working, for both focus modes", () => {
  for (const mode of ["pomo", "stopwatch"]) {
    const result = mapPetStateToClawd(petState({ body: "focused", timerState: "running", mode }));
    assert.deepEqual(result, { state: "working", event: CLAWD_EVENT });
  }
});

test("a running break roams instead of working (the long_break defect class)", () => {
  for (const mode of ["break", "long_break"]) {
    const result = mapPetStateToClawd(petState({ body: "normal", timerState: "running", mode }));
    assert.equal(result.state, "roam");
  }
});

test("a paused session is idle, not working", () => {
  assert.equal(mapPetStateToClawd(petState({ timerState: "paused", mode: "pomo" })).state, "idle");
});

test("perky grooves, with roam bursts so it still moves around", () => {
  const perky = petState({ body: "perky" });
  assert.equal(mapPetStateToClawd(perky, ROAMING_NOW).state, "roam");
  assert.equal(mapPetStateToClawd(perky, QUIET_NOW).state, "juggling");
});

test("normal is idle, droopy is yawning (sleepy, never disappointed), dozing sleeps", () => {
  assert.equal(mapPetStateToClawd(petState({ body: "normal" })).state, "idle");
  assert.equal(mapPetStateToClawd(petState({ body: "droopy" })).state, "yawning");
  assert.equal(mapPetStateToClawd(petState({ body: "dozing" })).state, "sleeping");
});

test("focused body without a running timer still keeps her company", () => {
  assert.equal(mapPetStateToClawd(petState({ body: "focused" })).state, "working");
});

test("an unknown body or a broken payload says nothing", () => {
  assert.equal(mapPetStateToClawd(petState({ body: "surprise" })), null);
  assert.equal(mapPetStateToClawd(null), null);
  assert.equal(mapPetStateToClawd({}), null);
});

test("every reachable mood output stays inside the resting vocabulary", () => {
  const bodies = ["perky", "normal", "droopy", "dozing", "focused"];
  const timers = [
    { timerState: "idle", mode: "" },
    { timerState: "paused", mode: "pomo" },
    { timerState: "running", mode: "pomo" },
    { timerState: "running", mode: "stopwatch" },
    { timerState: "running", mode: "break" },
    { timerState: "running", mode: "long_break" },
  ];
  for (const body of bodies) {
    for (const timer of timers) {
      for (const nowMs of [ROAMING_NOW, QUIET_NOW]) {
        const result = mapPetStateToClawd(petState({ body, ...timer }), nowMs);
        assert.ok(result && MOOD_STATES.has(result.state),
          `body=${body} timer=${timer.timerState}/${timer.mode} produced ${result?.state}`);
        assert.ok(!FORBIDDEN.has(result.state));
        assert.equal(result.event, CLAWD_EVENT);
      }
    }
  }
});

// `unmonitored` never reaches this layer as `dozing` — chooseBodyState falls
// through to vitality (covered in pet-vitality.test.js). What this layer must
// guarantee: it maps the *body*, so an unmonitored machine with normal
// vitality reads idle, not sleeping.
test("unmonitored presence with a normal body stays idle, not asleep", () => {
  const state = petState({ body: "normal" });
  state.presence = { value: "unmonitored", confidence: 0 };
  assert.equal(mapPetStateToClawd(state).state, "idle");
});

// --- moments (D63) ---

test("an alert catches the eye; ordinary conversation stays quiet", () => {
  const alert = mapMomentToClawd({ type: "proactive_message", alert: true });
  assert.equal(alert.state, "attention");
  const ambient = mapMomentToClawd({ type: "proactive_message", alert: false });
  assert.equal(ambient.state, "thinking");
  // Absent `alert` must default to the quiet one, never the loud one.
  assert.equal(mapMomentToClawd({ type: "proactive_message" }).state, "thinking");
});

test("wrapping up the day sweeps, switching tasks carries", () => {
  assert.equal(mapMomentToClawd({ type: "day_wrapped" }).state, "sweeping");
  assert.equal(mapMomentToClawd({ type: "task_switched" }).state, "carrying");
});

test("an unknown moment shows nothing", () => {
  assert.equal(mapMomentToClawd({ type: "surprise" }), null);
  assert.equal(mapMomentToClawd({}), null);
  assert.equal(mapMomentToClawd(), null);
});

test("every moment holds long enough to be seen and is never forbidden", () => {
  const moments = [
    { type: "proactive_message", alert: true },
    { type: "proactive_message", alert: false },
    { type: "day_wrapped" },
    { type: "task_switched" },
  ];
  for (const moment of moments) {
    const result = mapMomentToClawd(moment);
    assert.ok(!FORBIDDEN.has(result.state), `${moment.type} produced ${result.state}`);
    assert.equal(result.event, CLAWD_EVENT);
    // Long enough to register, short enough to stay a blip rather than a mood.
    assert.ok(result.holdMs >= 3000 && result.holdMs <= 15000,
      `${moment.type} holdMs=${result.holdMs}`);
  }
});
