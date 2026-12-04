const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { TimeManagerService } = require("../src/services/time-manager-service");

function createService({ cap } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-auto-loop-cap-"));
  const clock = { now: new Date("2026-08-17T13:00:00.000Z") };
  const config = {
    timeManagerDbFile: path.join(dir, "time-manager.sqlite"),
    timeZone: "America/New_York",
  };
  if (cap !== undefined) {
    config.timerAutoLoopMaxSessions = cap;
  }
  const service = new TimeManagerService({ config, now: () => clock.now });
  service.updateSettings({ autoStartBreaks: true, autoStartPomodoros: true });
  return { service, clock };
}

function advancePastActiveSession(service, clock) {
  const active = service.store.getActiveSession();
  assert.ok(active, "expected an active session to advance past");
  const plannedEndMs = Date.parse(active.start_at) + active.planned_minutes * 60 * 1000;
  clock.now = new Date(plannedEndMs + 1000);
  return service.advanceElapsedSession();
}

test("auto-start chain stops at the configured cap and reports it once", () => {
  const { service, clock } = createService({ cap: 3 });
  service.startSession({ mode: "pomo" });

  let capped = null;
  for (let i = 0; i < 10; i += 1) {
    const result = advancePastActiveSession(service, clock);
    assert.equal(result.transitioned, true);
    if (result.autoLoopCapped) {
      capped = result;
      break;
    }
  }

  assert.ok(capped, "expected the chain to hit the cap");
  assert.equal(capped.started, null);
  assert.equal(service.getStatus().state, "idle");
  // Manual start (auto#1 break, auto#2 pomo, auto#3 break) → cap blocks auto#4.
  assert.equal(service.store.countTrailingAutoStartedSessions(), 3);
});

test("a manual restart resets the chain", () => {
  const { service, clock } = createService({ cap: 3 });
  service.startSession({ mode: "pomo" });
  while (!advancePastActiveSession(service, clock).autoLoopCapped) {
    // run the chain into the cap
  }

  service.startSession({ mode: "pomo" });
  assert.equal(service.store.countTrailingAutoStartedSessions(), 0);
  const result = advancePastActiveSession(service, clock);
  assert.equal(result.autoLoopCapped, false);
  assert.equal(result.started.mode, "short_break");
  assert.equal(result.started.autoStarted, true);
});

test("cap 0 keeps the unlimited legacy chain", () => {
  const { service, clock } = createService({ cap: 0 });
  service.startSession({ mode: "pomo" });
  for (let i = 0; i < 12; i += 1) {
    const result = advancePastActiveSession(service, clock);
    assert.equal(result.autoLoopCapped, false);
    assert.ok(result.started, "chain should continue without a cap");
  }
});

test("cap defaults to 8 auto-started sessions when unconfigured", () => {
  const { service } = createService();
  assert.equal(service.resolveAutoLoopMaxSessions(), 8);
});
