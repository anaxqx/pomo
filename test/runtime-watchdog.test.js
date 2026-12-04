const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { RuntimeWatchdog } = require("../src/core/runtime-watchdog");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "runtime-watchdog-"));
}

function makeWatchdog(overrides = {}) {
  const calls = { exits: [], kills: [], errors: [] };
  const watchdog = new RuntimeWatchdog({
    threshold: 3,
    cooldownMinutes: 30,
    logger: { error: (line) => calls.errors.push(line) },
    exit: (code) => calls.exits.push(code),
    kill: (pid, signal) => calls.kills.push({ pid, signal }),
    ...overrides,
  });
  return { watchdog, calls };
}

test("success resets the consecutive failure counter", () => {
  const { watchdog, calls } = makeWatchdog();
  watchdog.recordDispatchFailure("boom");
  watchdog.recordDispatchFailure("boom");
  watchdog.recordDispatchSuccess();
  watchdog.recordDispatchFailure("boom");
  watchdog.recordDispatchFailure("boom");
  assert.equal(calls.exits.length, 0);
});

test("restarts after threshold consecutive failures", () => {
  const dir = makeTempDir();
  const { watchdog, calls } = makeWatchdog({ stateFile: path.join(dir, "state.json") });
  assert.equal(watchdog.recordDispatchFailure("stream disconnected"), false);
  assert.equal(watchdog.recordDispatchFailure("stream disconnected"), false);
  assert.equal(watchdog.recordDispatchFailure("stream disconnected"), true);
  assert.deepEqual(calls.exits, [1]);
  const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.ok(state.lastRestartAt > 0);
});

test("restarts on the first unrecoverable workspace-permission failure", () => {
  const dir = makeTempDir();
  const { watchdog, calls } = makeWatchdog({ stateFile: path.join(dir, "state.json") });
  assert.equal(watchdog.recordDispatchFailure("invalid cwd: Operation not permitted (os error 1)"), true);
  assert.deepEqual(calls.exits, [1]);
  assert.match(calls.errors.at(-1), /unrecoverable turn dispatch failure/);
});

test("an unrecoverable failure still respects the cooldown", () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, "state.json");
  let clock = 1_000_000;
  const { watchdog, calls } = makeWatchdog({ stateFile, now: () => clock });
  assert.equal(watchdog.recordDispatchFailure("invalid cwd"), true);
  assert.deepEqual(calls.exits, [1]);

  clock += 5 * 60_000; // inside the 30 minute cooldown
  const second = makeWatchdog({ stateFile, now: () => clock });
  assert.equal(second.watchdog.recordDispatchFailure("invalid cwd"), false);
  assert.equal(second.calls.exits.length, 0);
});

test("cooldown suppresses a second restart", () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, "state.json");
  let clock = 1_000_000;
  const { watchdog, calls } = makeWatchdog({ stateFile, now: () => clock });
  for (let index = 0; index < 3; index += 1) {
    watchdog.recordDispatchFailure("boom");
  }
  assert.deepEqual(calls.exits, [1]);

  clock += 5 * 60_000; // 5 minutes later, inside the 30 minute cooldown
  const second = makeWatchdog({ stateFile, now: () => clock });
  for (let index = 0; index < 3; index += 1) {
    second.watchdog.recordDispatchFailure("boom");
  }
  assert.equal(second.calls.exits.length, 0);

  clock += 31 * 60_000; // past the cooldown
  const third = makeWatchdog({ stateFile, now: () => clock });
  for (let index = 0; index < 3; index += 1) {
    third.watchdog.recordDispatchFailure("boom");
  }
  assert.deepEqual(third.calls.exits, [1]);
});

test("kills the app-server pid from the pid file before exiting", () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "shared-app-server.pid");
  fs.writeFileSync(pidFile, "4242\n", "utf8");
  const { watchdog, calls } = makeWatchdog({
    stateFile: path.join(dir, "state.json"),
    appServerPidFile: pidFile,
  });
  for (let index = 0; index < 3; index += 1) {
    watchdog.recordDispatchFailure("boom");
  }
  assert.deepEqual(calls.kills, [{ pid: 4242, signal: "SIGTERM" }]);
  assert.deepEqual(calls.exits, [1]);
  assert.equal(fs.existsSync(pidFile), false);
});

test("disabled watchdog never restarts", () => {
  const { watchdog, calls } = makeWatchdog({ enabled: false });
  for (let index = 0; index < 10; index += 1) {
    watchdog.recordDispatchFailure("boom");
  }
  assert.equal(calls.exits.length, 0);
});
