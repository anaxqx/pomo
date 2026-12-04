const test = require("node:test");
const assert = require("node:assert/strict");

const {
  computeVitality,
  chooseBodyState,
  dayLiveliness,
} = require("../src/services/pet-vitality");
const { buildTimer, buildPetState } = require("../src/app/pet-state");

// presence-score.computeDayScore point ceilings.
const FULL = { morning: 25, evening: 25, start: 30, sustain: 20 };
const CHAT_ONLY = { morning: 25, evening: 25, start: 0, sustain: 0 };
const NOTHING = { morning: 0, evening: 0, start: 0, sustain: 0 };

function days(count, components, startDate = "2026-09-01") {
  const out = [];
  const base = new Date(`${startDate}T00:00:00Z`);
  for (let index = 0; index < count; index += 1) {
    const date = new Date(base.getTime() + index * 86400000).toISOString().slice(0, 10);
    out.push({ date, components: { ...components } });
  }
  return out;
}

test("no history reads as normal, never as flat", () => {
  const result = computeVitality({ recentDays: [], today: "2026-09-07" });
  assert.equal(result.level, "normal");
  assert.equal(result.score, null);
  assert.deepEqual(result.evidence, ["no_history"]);
});

test("a week of focus sessions reads as high", () => {
  const recentDays = days(8, FULL);
  const result = computeVitality({ recentDays, today: recentDays.at(-1).date });
  assert.equal(result.level, "high");
  assert.equal(result.score, 1);
});

test("present every day but never starting a timer lands in normal, not low", () => {
  // The whole point of D21: not working is not a punishable offence. Only
  // absence reaches `low`.
  const recentDays = days(8, CHAT_ONLY);
  const result = computeVitality({ recentDays, today: recentDays.at(-1).date });
  assert.equal(result.level, "normal");
  assert.equal(result.score, 0.35);
});

test("a stretch of total absence reaches low", () => {
  const recentDays = days(8, NOTHING);
  const result = computeVitality({ recentDays, today: recentDays.at(-1).date });
  assert.equal(result.level, "low");
  assert.equal(result.score, 0);
});

test("today cannot drag vitality down", () => {
  // A good week plus an empty morning must still read as a good week; a pet
  // that sags at 09:00 every day is reporting the clock, not the week.
  const recentDays = days(7, FULL);
  recentDays.push({ date: "2026-09-08", components: { ...NOTHING } });
  const result = computeVitality({ recentDays, today: "2026-09-08" });
  assert.equal(result.level, "high");
  assert.equal(result.score, 1);
});

test("today can lift vitality immediately", () => {
  const recentDays = days(7, NOTHING);
  recentDays.push({ date: "2026-09-08", components: { ...FULL } });
  const result = computeVitality({ recentDays, today: "2026-09-08" });
  assert.equal(result.level, "high");
  assert.ok(result.evidence.some((entry) => entry.startsWith("today_lifted:")));
});

test("recent days outweigh older ones", () => {
  const recovering = [...days(5, NOTHING), ...days(3, FULL, "2026-09-06")];
  const declining = [...days(5, FULL), ...days(3, NOTHING, "2026-09-06")];
  const up = computeVitality({ recentDays: recovering, today: "2026-09-09" });
  const down = computeVitality({ recentDays: declining, today: "2026-09-09" });
  assert.ok(up.score > down.score);
});

test("days since the last focus session are reported as evidence", () => {
  const recentDays = [...days(4, FULL), ...days(3, CHAT_ONLY, "2026-09-05")];
  const result = computeVitality({ recentDays, today: "2026-09-08" });
  assert.ok(result.evidence.includes("days_since_focus:3"));
});

test("day liveliness weights focus above presence", () => {
  assert.ok(dayLiveliness({ components: { ...NOTHING, start: 30 } })
    > dayLiveliness({ components: CHAT_ONLY }));
});

test("a running focus session outranks vitality", () => {
  assert.equal(
    chooseBodyState({ vitality: "low", presence: "active", focus: "pomodoro_active" }).body,
    "focused"
  );
});

test("a presence gap dozes rather than reporting her gone", () => {
  for (const presence of ["away", "possibly_away", "unknown"]) {
    assert.equal(chooseBodyState({ vitality: "high", presence, focus: "none" }).body, "dozing");
  }
});

test("an unmonitored machine falls back to vitality instead of sleeping forever", () => {
  // `unmonitored` (no observer configured) must not collapse into `unknown`
  // (observer running, data stale), or the pet is permanently asleep for
  // anyone who has not set the observer up. Absence of an observer is not
  // evidence of absence.
  assert.equal(
    chooseBodyState({ vitality: "high", presence: "unmonitored", focus: "none", hasPlan: true }).body,
    "perky"
  );
  assert.equal(
    chooseBodyState({ vitality: "normal", presence: "unmonitored", focus: "none", hasPlan: true }).body,
    "normal"
  );
});

test("sustained absence across days sleeps, the same as a presence gap", () => {
  // Both mean "she has not been here", and both should read the same at a
  // glance. Neither is an accusation (D18/D21).
  assert.equal(
    chooseBodyState({ vitality: "low", presence: "active", focus: "none", hasPlan: true }).body,
    "dozing"
  );
  assert.equal(
    chooseBodyState({ vitality: "low", presence: "unmonitored", focus: "none", hasPlan: true }).body,
    "dozing"
  );
});

test("an unplanned day is drowsy, and outranks a good streak", () => {
  assert.deepEqual(
    chooseBodyState({ vitality: "normal", presence: "active", focus: "none", hasPlan: false }),
    { body: "droopy", reason: "no_plan_today" }
  );
  // Deliberate: the prompt to plan stays visible even on a high-vitality day,
  // so the liveliest body means "planned and going well".
  assert.equal(
    chooseBodyState({ vitality: "high", presence: "active", focus: "none", hasPlan: false }).body,
    "droopy"
  );
  assert.equal(
    chooseBodyState({ vitality: "high", presence: "active", focus: "none", hasPlan: true }).body,
    "perky"
  );
});

test("an unknown plan signal never makes the pet look asleep", () => {
  // hasPlan: null means "no planning surface answered", which must behave the
  // same as a planned day rather than inventing drowsiness.
  assert.equal(
    chooseBodyState({ vitality: "normal", presence: "active", focus: "none", hasPlan: null }).body,
    "normal"
  );
  assert.equal(
    chooseBodyState({ vitality: "normal", presence: "active", focus: "none" }).body,
    "normal"
  );
});

test("a running focus session outranks every other signal", () => {
  assert.equal(
    chooseBodyState({ vitality: "low", presence: "away", focus: "pomodoro_active", hasPlan: false }).body,
    "focused"
  );
});

test("timer payload hands out an absolute end, never a countdown to run locally", () => {
  const nowMs = Date.parse("2026-09-07T10:00:00.000Z");
  const running = buildTimer(
    { state: "running", active: { remainingSeconds: 900, plannedMinutes: 25, mode: "pomodoro" } },
    nowMs
  );
  assert.equal(running.state, "running");
  assert.equal(running.endsAtMs, nowMs + 900_000);
  assert.equal(running.remainingSeconds, 900);
});

test("a paused session has no end time at all", () => {
  const paused = buildTimer(
    { state: "paused", active: { remainingSeconds: 640, plannedMinutes: 25 } },
    Date.now()
  );
  assert.equal(paused.state, "paused");
  assert.equal(paused.endsAtMs, null);
  assert.equal(paused.remainingSeconds, 640);
});

test("no session yields an idle timer with no numbers", () => {
  const idle = buildTimer({ state: "idle", active: null }, Date.now());
  assert.deepEqual(idle, {
    state: "idle",
    label: "",
    mode: "",
    plannedMinutes: null,
    remainingSeconds: null,
    endsAtMs: null,
  });
});

test("a failing service degrades instead of throwing at the status item", () => {
  const broken = {
    getStatus() { throw new Error("db locked"); },
    getPresenceScore() { throw new Error("db locked"); },
  };
  const state = buildPetState({ service: broken });
  assert.equal(state.timer.state, "idle");
  assert.equal(state.vitality.level, "normal");
  assert.equal(state.presence.value, "unmonitored");
  assert.ok(["normal", "perky", "droopy"].includes(state.body));
});

test("an observer with no devices reads as unmonitored, not away", () => {
  const service = {
    getStatus: () => ({ state: "idle", active: null }),
    getPresenceScore: () => ({ date: "2026-09-07", recentDays: days(6, FULL) }),
  };
  const deviceObserver = {
    buildAgentSummary: () => ({
      presence: { value: "unknown", confidence: 0 },
      focus_state: "none",
      data_freshness: { devices: [] },
    }),
  };
  const state = buildPetState({ service, deviceObserver });
  assert.equal(state.presence.value, "unmonitored");
  assert.equal(state.body, "perky");
});

test("a running break is not focus", () => {
  // A long_break is a running session. Holding still and "concentrating
  // alongside her" while she is deliberately away from the desk reads as the
  // pet not knowing what is going on.
  const service = {
    getStatus: () => ({
      state: "running",
      active: { mode: "long_break", remainingSeconds: 578, plannedMinutes: 15 },
    }),
    getPresenceScore: () => ({ date: "2026-09-07", recentDays: days(6, FULL) }),
  };
  const state = buildPetState({ service });
  assert.equal(state.focus_state, "break_active");
  assert.notEqual(state.body, "focused");
  assert.equal(state.timer.state, "running");
});

test("a running pomodoro is focus", () => {
  const service = {
    getStatus: () => ({
      state: "running",
      active: { mode: "pomo", remainingSeconds: 900, plannedMinutes: 25 },
    }),
    getPresenceScore: () => ({ date: "2026-09-07", recentDays: days(6, NOTHING) }),
  };
  const state = buildPetState({ service });
  assert.equal(state.focus_state, "pomodoro_active");
  assert.equal(state.body, "focused");
});

test("a live observer drives the body", () => {
  const service = {
    getStatus: () => ({ state: "idle", active: null }),
    getPresenceScore: () => ({ date: "2026-09-07", recentDays: days(6, FULL) }),
  };
  const deviceObserver = {
    buildAgentSummary: () => ({
      presence: { value: "away", confidence: 0.9 },
      focus_state: "none",
      data_freshness: { devices: [{ device_id: "macbook", age_seconds: 12, state: "fresh" }] },
    }),
  };
  const state = buildPetState({ service, deviceObserver });
  assert.equal(state.presence.value, "away");
  assert.equal(state.body, "dozing");
});
