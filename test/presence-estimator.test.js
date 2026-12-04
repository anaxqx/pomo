const test = require("node:test");
const assert = require("node:assert/strict");

const {
  estimateDeviceState,
  aggregateUserState,
  buildActiveIntervalUnion,
  buildExplanation,
  DEFAULTS,
} = require("../src/services/presence-estimator");

const NOW = new Date("2026-07-28T15:00:00.000Z");

function snapshot(deviceId, secondsAgo, signals = {}) {
  return {
    deviceId,
    capturedAt: new Date(NOW.getTime() - secondsAgo * 1000).toISOString(),
    signals: {
      idleSeconds: 5,
      screenLocked: false,
      displayState: "on",
      audioActive: false,
      networkContext: "home",
      ...signals,
    },
  };
}

function series(deviceId, count, { stepSeconds = 30, ...signals } = {}) {
  return Array.from({ length: count }, (_, index) => snapshot(deviceId, (count - index) * stepSeconds, signals));
}

// --- device level -----------------------------------------------------------

test("recent input makes a device active with high confidence", () => {
  const state = estimateDeviceState(snapshot("macbook", 10, { idleSeconds: 5 }), { now: NOW });
  assert.equal(state.presence.value, "active");
  assert.ok(state.presence.confidence >= 0.9);
  assert.ok(state.presence.evidence.includes("idle_5s"));
});

test("a locked screen is possibly_away, never a certain away", () => {
  const state = estimateDeviceState(snapshot("macbook", 10, { idleSeconds: 2400, screenLocked: true }), { now: NOW });
  assert.equal(state.presence.value, "possibly_away");
  assert.ok(state.presence.confidence < 1);
  assert.ok(state.presence.evidence.includes("screen_locked"));
});

test("a lost heartbeat produces unknown, not absence", () => {
  const state = estimateDeviceState(snapshot("lab-imac", DEFAULTS.snapshotHeartbeatLostSeconds + 60), { now: NOW });
  assert.equal(state.presence.value, "unknown");
  assert.equal(state.dataFreshness.state, "lost");
  assert.match(state.presence.evidence.join(","), /heartbeat_lost/);
});

test("a stale snapshot keeps its classification but caps confidence", () => {
  const state = estimateDeviceState(
    snapshot("macbook", DEFAULTS.snapshotStaleSeconds + 30, { idleSeconds: 5 }),
    { now: NOW }
  );
  assert.equal(state.presence.value, "active");
  assert.ok(state.presence.confidence <= 0.4);
  assert.equal(state.dataFreshness.state, "stale");
});

test("sustained audio lowers confidence that an idle machine means an absent user", () => {
  const current = snapshot("macbook", 5, { idleSeconds: 900, audioActive: true });
  const quiet = estimateDeviceState(snapshot("macbook", 5, { idleSeconds: 900 }), { now: NOW });
  const loud = estimateDeviceState(current, {
    now: NOW,
    recentSnapshots: [
      snapshot("macbook", 65, { idleSeconds: 840, audioActive: true }),
      snapshot("macbook", 35, { idleSeconds: 870, audioActive: true }),
      current,
    ],
  });
  assert.equal(quiet.presence.value, "possibly_away");
  assert.equal(loud.presence.value, "possibly_away");
  assert.ok(loud.presence.confidence < quiet.presence.confidence);
  assert.match(loud.presence.evidence.join(","), /audio_sustained/);
});

test("a one-sample audio blip is noise and changes nothing", () => {
  // Real playback ran 2-18 minutes in production; notification chimes produced
  // one- and two-sample flickers. Only the former may move a confidence.
  const current = snapshot("macbook", 5, { idleSeconds: 900, audioActive: true });
  const quiet = estimateDeviceState(snapshot("macbook", 5, { idleSeconds: 900 }), { now: NOW });
  const blip = estimateDeviceState(current, {
    now: NOW,
    recentSnapshots: [
      snapshot("macbook", 65, { idleSeconds: 840, audioActive: false }),
      snapshot("macbook", 35, { idleSeconds: 870, audioActive: false }),
      current,
    ],
  });
  assert.equal(blip.presence.confidence, quiet.presence.confidence);
  assert.ok(!blip.presence.evidence.join(",").includes("audio"));
});

test("display state never adds confidence, because it cannot be trusted here", () => {
  // Production read display_state="on" through eleven hours of display sleep.
  const on = estimateDeviceState(snapshot("macbook", 5, { idleSeconds: 5, displayState: "on" }), { now: NOW });
  const unknown = estimateDeviceState(
    snapshot("macbook", 5, { idleSeconds: 5, displayState: "unknown" }),
    { now: NOW }
  );
  assert.equal(on.presence.value, "active");
  assert.equal(on.presence.confidence, unknown.presence.confidence);
  assert.ok(!on.presence.evidence.includes("display_on"));
});

test("a missing idle reading stays unknown instead of guessing", () => {
  const state = estimateDeviceState(snapshot("macbook", 5, { idleSeconds: null, displayState: "unknown" }), { now: NOW });
  assert.equal(state.presence.value, "unknown");
  assert.ok(state.presence.evidence.includes("idle_unavailable"));
});

// --- multi-device aggregation ----------------------------------------------

test("one active device outweighs another idle device", () => {
  const summary = aggregateUserState({
    snapshots: [
      snapshot("lab-imac", 20, { idleSeconds: 1500 }),
      snapshot("macbook", 10, { idleSeconds: 3 }),
    ],
    now: NOW,
  });
  assert.equal(summary.presence.value, "active");
  assert.equal(summary.primaryActiveDevice, "macbook");
});

test("away needs every fresh device to agree", () => {
  const oneIdle = aggregateUserState({
    snapshots: [
      snapshot("lab-imac", 20, { idleSeconds: 2400, screenLocked: true }),
      snapshot("macbook", 20, { idleSeconds: 300 }),
    ],
    now: NOW,
  });
  assert.equal(oneIdle.presence.value, "idle");

  const bothGone = aggregateUserState({
    snapshots: [
      snapshot("lab-imac", 20, { idleSeconds: 2400, screenLocked: true }),
      snapshot("macbook", 20, { idleSeconds: 2400, displayState: "off" }),
    ],
    now: NOW,
  });
  assert.equal(bothGone.presence.value, "away");
});

test("a silent device caps away confidence instead of confirming it", () => {
  const withLostDevice = aggregateUserState({
    snapshots: [
      snapshot("macbook", 20, { idleSeconds: 2400, screenLocked: true }),
      snapshot("lab-imac", DEFAULTS.snapshotHeartbeatLostSeconds + 300),
    ],
    now: NOW,
  });
  assert.equal(withLostDevice.presence.value, "away");
  assert.ok(withLostDevice.presence.confidence <= 0.7);
  assert.match(withLostDevice.presence.evidence.join(","), /heartbeat_lost:lab-imac/);
});

test("no devices at all is unknown, not away", () => {
  const summary = aggregateUserState({ snapshots: [], now: NOW });
  assert.equal(summary.presence.value, "unknown");
  assert.equal(summary.primaryActiveDevice, null);
});

// --- interval union ---------------------------------------------------------

test("simultaneous activity on two devices is a union, not a sum", () => {
  const snapshots = [
    ...series("macbook", 4, { stepSeconds: 60, idleSeconds: 10 }),
    ...series("lab-imac", 4, { stepSeconds: 60, idleSeconds: 10 }),
  ];
  const intervals = buildActiveIntervalUnion(snapshots, { nowMs: NOW.getTime(), settings: DEFAULTS });
  assert.equal(intervals.length, 1);
  const minutes = Math.round((intervals[0].end - intervals[0].start) / 60000);
  assert.ok(minutes <= 5, `union should stay near the observed window, got ${minutes}m`);
});

test("continuous activity resets after a real gap", () => {
  const summary = aggregateUserState({
    snapshots: [snapshot("macbook", 3600, { idleSeconds: 5 })],
    now: NOW,
  });
  assert.equal(summary.continuousActivity.value, 0);
  assert.match(summary.continuousActivity.evidence.join(","), /last_activity_/);
});

// --- focus, break, interruptibility -----------------------------------------

test("a running pomodoro plus presence means low interruptibility", () => {
  const summary = aggregateUserState({
    snapshots: series("macbook", 6, { stepSeconds: 60, idleSeconds: 5 }),
    timerStatus: {
      state: "running",
      active: { id: "s1", mode: "pomo", startAt: new Date(NOW.getTime() - 20 * 60000).toISOString() },
    },
    now: NOW,
  });
  assert.equal(summary.focusState.value, "pomodoro_active");
  assert.equal(summary.interruptibility.value, "low");
});

test("sustained input during a planned break is break_not_taken", () => {
  const start = new Date(NOW.getTime() - 5 * 60000).toISOString();
  const summary = aggregateUserState({
    snapshots: series("macbook", 8, { stepSeconds: 30, idleSeconds: 4 }),
    timerStatus: { state: "running", active: { id: "b1", mode: "short_break", startAt: start } },
    now: NOW,
  });
  assert.equal(summary.breakState.value, "break_not_taken");
});

test("one stray sample during a break is uncertain, never an accusation", () => {
  const start = new Date(NOW.getTime() - 5 * 60000).toISOString();
  const summary = aggregateUserState({
    snapshots: [snapshot("macbook", 60, { idleSeconds: 4 })],
    timerStatus: { state: "running", active: { id: "b1", mode: "short_break", startAt: start } },
    now: NOW,
  });
  assert.equal(summary.breakState.value, "break_uncertain");
  assert.match(summary.breakState.evidence.join(","), /insufficient_samples/);
});

test("a real break away from the machine reads as break_taken", () => {
  const start = new Date(NOW.getTime() - 6 * 60000).toISOString();
  const summary = aggregateUserState({
    snapshots: series("macbook", 8, { stepSeconds: 40, idleSeconds: 900, displayState: "off" }),
    timerStatus: { state: "running", active: { id: "b1", mode: "short_break", startAt: start } },
    now: NOW,
  });
  assert.equal(summary.breakState.value, "break_taken");
});

// --- abandoned timer --------------------------------------------------------

test("a running timer plus a long absence proposes a correction without applying it", () => {
  const snapshots = [
    snapshot("macbook", 2400, { idleSeconds: 5 }),
    snapshot("macbook", 30, { idleSeconds: 2400, screenLocked: true }),
  ];
  const summary = aggregateUserState({
    snapshots,
    timerStatus: {
      state: "running",
      active: { id: "s9", mode: "pomo", startAt: new Date(NOW.getTime() - 60 * 60000).toISOString() },
    },
    now: NOW,
  });
  const proposal = summary.suspectedAbandonedTimer;
  assert.ok(proposal, "expected an abandonment proposal");
  assert.equal(proposal.status, "suspected_abandoned");
  assert.equal(proposal.sessionId, "s9");
  assert.deepEqual(proposal.options, ["end_at_last_activity", "keep_as_is", "manual_end_time"]);
  assert.ok(proposal.awayMinutes >= 15);
});

test("a present user never triggers an abandonment proposal", () => {
  const summary = aggregateUserState({
    snapshots: series("macbook", 5, { stepSeconds: 60, idleSeconds: 5 }),
    timerStatus: {
      state: "running",
      active: { id: "s9", mode: "pomo", startAt: new Date(NOW.getTime() - 60 * 60000).toISOString() },
    },
    now: NOW,
  });
  assert.equal(summary.suspectedAbandonedTimer, null);
});

// --- sustained audio (the "video with no timer" signal) ---------------------

test("sustained audio is measured in wall time, not sample count", () => {
  // Ten samples 30s apart span 4.5 minutes between first and last capture.
  const summary = aggregateUserState({
    snapshots: series("macbook", 10, { stepSeconds: 30, idleSeconds: 5, audioActive: true }),
    now: NOW,
  });
  assert.equal(summary.sustainedAudio.value, 5);
  assert.match(summary.sustainedAudio.evidence.join(","), /audio_run_10_samples/);
  // It can never claim to know what the audio was.
  assert.ok(summary.sustainedAudio.limitedBy.includes("audio_content_unknown"));
});

test("a short audio blip reports zero sustained minutes", () => {
  const summary = aggregateUserState({
    snapshots: [
      snapshot("macbook", 60, { idleSeconds: 5, audioActive: false }),
      snapshot("macbook", 30, { idleSeconds: 5, audioActive: true }),
      snapshot("macbook", 5, { idleSeconds: 5, audioActive: true }),
    ],
    now: NOW,
  });
  assert.equal(summary.sustainedAudio.value, 0);
  assert.ok(summary.sustainedAudio.evidence.includes("no_sustained_audio"));
});

test("audio that already stopped is not still counted", () => {
  const summary = aggregateUserState({
    snapshots: [
      ...series("macbook", 8, { stepSeconds: 30, idleSeconds: 5, audioActive: true }),
      snapshot("macbook", 5, { idleSeconds: 5, audioActive: false }),
    ],
    now: NOW,
  });
  assert.equal(summary.sustainedAudio.value, 0);
});

// --- explanation ------------------------------------------------------------

test("the explanation separates what produced a state from what capped it", () => {
  const summary = aggregateUserState({
    snapshots: [
      snapshot("macbook", 20, { idleSeconds: 2400, screenLocked: true }),
      snapshot("lab-imac", DEFAULTS.snapshotHeartbeatLostSeconds + 300),
    ],
    now: NOW,
  });
  const explanation = buildExplanation(summary);
  const presence = explanation.states.find((entry) => entry.state === "presence");

  assert.equal(presence.value, "away");
  assert.ok(presence.supporting_evidence.length, "expected supporting evidence");
  assert.ok(presence.limiting_evidence.length, "expected limiting evidence");
  assert.ok(
    presence.limiting_evidence.some((text) => /lab-imac has not reported/.test(text)),
    `expected the silent device to be named as a limiter: ${JSON.stringify(presence.limiting_evidence)}`
  );
  assert.match(presence.reason, /confidence is held back because/);
  // Supporting and limiting must not be the same list, or the trace is useless.
  assert.notDeepEqual(presence.supporting_evidence, presence.limiting_evidence);
});

test("a fully confident state reports no limiters", () => {
  const summary = aggregateUserState({
    snapshots: [snapshot("macbook", 5, { idleSeconds: 3 })],
    now: NOW,
  });
  const presence = buildExplanation(summary).states.find((entry) => entry.state === "presence");
  assert.equal(presence.value, "active");
  assert.deepEqual(presence.limiting_evidence, []);
  assert.doesNotMatch(presence.reason, /held back/);
});

test("evidence codes render as sentences, not raw tokens", () => {
  const summary = aggregateUserState({
    snapshots: [
      snapshot("macbook", 65, { idleSeconds: 840, audioActive: true }),
      snapshot("macbook", 35, { idleSeconds: 870, audioActive: true }),
      snapshot("macbook", 5, { idleSeconds: 900, audioActive: true }),
    ],
    now: NOW,
  });
  const explanation = buildExplanation(summary);
  const device = explanation.devices[0];
  assert.match(device.reason, /idle for 15m/i);
  assert.match(device.reason, /audio has been playing/);
  assert.ok(!/idle_900|audio_sustained/.test(device.reason), "raw codes leaked into prose");
});

test("every state carries its raw codes alongside the prose", () => {
  const summary = aggregateUserState({ snapshots: [snapshot("macbook", 5)], now: NOW });
  for (const entry of buildExplanation(summary).states) {
    assert.ok(Array.isArray(entry.raw_evidence), `${entry.state} lost its raw evidence`);
    assert.equal(typeof entry.reason, "string");
  }
});

// --- privacy invariants -----------------------------------------------------

test("the agent-facing summary carries categories only, never app or network identifiers", () => {
  const summary = aggregateUserState({
    snapshots: [snapshot("macbook", 10, { networkContext: "campus" })],
    now: NOW,
  });
  const serialized = JSON.stringify(summary);
  assert.equal(summary.locationContext.value, "campus");
  assert.equal(summary.activityCategory.value, "unknown");
  // Matches the leak shapes, not the substring "window" (recentPresence
  // legitimately carries a windowMinutes field).
  assert.ok(!/\bssid|bssid|window[_ ]?title|page[_ ]?title|\burl\b|bundle[_ ]?id|https?:\/\//i.test(serialized));
});

// --- remote sessions and location authority ---------------------------------

test("screen-shared activity is not physical presence on that machine", () => {
  const summary = aggregateUserState({
    snapshots: [
      snapshot("lab-imac", 10, { idleSeconds: 2, remoteSession: true }),
      snapshot("macbook", 10, { idleSeconds: 2 }),
    ],
    now: NOW,
  });
  // She is working, so presence is active either way…
  assert.equal(summary.presence.value, "active");
  // …but the machine she is physically at is the one not being driven remotely.
  assert.equal(summary.primaryActiveDevice, "macbook");
  const imac = summary.devices.find((device) => device.deviceId === "lab-imac");
  assert.ok(imac.presence.limitedBy.includes("remote_session"));
  assert.ok(imac.presence.confidence <= 0.6);
});

test("a remote-only session still counts as the user working", () => {
  const summary = aggregateUserState({
    snapshots: [snapshot("lab-imac", 10, { idleSeconds: 2, remoteSession: true })],
    now: NOW,
  });
  assert.equal(summary.presence.value, "active");
  assert.equal(summary.primaryActiveDevice, "lab-imac");
});

test("a stationary device never speaks for where the user is", () => {
  const snapshots = [
    snapshot("lab-imac", 10, { networkContext: "campus" }),
    snapshot("macbook", 10, { networkContext: "home" }),
  ];
  const authoritative = aggregateUserState({
    snapshots,
    now: NOW,
    options: { locationAuthorityDevice: "macbook" },
  });
  assert.equal(authoritative.locationContext.value, "home");
  assert.ok(authoritative.locationContext.evidence.includes("location_authority"));
  assert.deepEqual(authoritative.locationContext.limitedBy, []);

  // Without an authority the two disagree and confidence has to drop.
  const undecided = aggregateUserState({ snapshots, now: NOW });
  assert.ok(undecided.locationContext.confidence <= 0.5);
  assert.ok(undecided.locationContext.evidence.includes("devices_disagree"));
});

test("when the location authority goes silent, location is unknown rather than borrowed", () => {
  const summary = aggregateUserState({
    snapshots: [
      snapshot("lab-imac", 10, { networkContext: "campus" }),
      snapshot("macbook", DEFAULTS.snapshotHeartbeatLostSeconds + 60, { networkContext: "home" }),
    ],
    now: NOW,
    options: { locationAuthorityDevice: "macbook" },
  });
  assert.equal(summary.locationContext.value, "unknown");
  assert.match(summary.locationContext.limitedBy.join(","), /location_authority_unavailable/);
});
