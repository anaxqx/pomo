const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { initializeCandidateEnvironment } = require("../src/core/candidate-environment");

function testRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pomo-environment-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("demo startup derives isolated local paths and ignores live settings", (t) => {
  const root = testRoot(t);
  const liveDir = path.join(root, ".state", "live");
  fs.mkdirSync(liveDir, { recursive: true });
  fs.writeFileSync(path.join(liveDir, "config.env"), "POMO_CHANNEL=telegram\n");
  fs.writeFileSync(path.join(root, ".env"), "POMO_CHANNEL=telegram\n");
  const env = { CYBERBOSS_CHANNEL: "weixin", POMO_CHANNEL: "telegram", POMO_TELEGRAM_BOT_TOKEN: "fixture-token" };

  const candidate = initializeCandidateEnvironment({ root, env });

  assert.equal(candidate.stateDir, path.join(root, ".state", "demo"));
  assert.equal(candidate.workspaceRoot, path.join(candidate.stateDir, "workspace"));
  assert.equal(env.CYBERBOSS_CHANNEL, "offline");
  assert.equal(env.CYBERBOSS_ENABLE_TIME_MANAGER_POLLER, "false");
  assert.equal(env.CYBERBOSS_TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(env.CYBERBOSS_TIME_MANAGER_HOST, "127.0.0.1");
});

test("live startup accepts explicit candidate settings with process values taking precedence", (t) => {
  const root = testRoot(t);
  const liveDir = path.join(root, ".state", "live");
  const other = path.join(root, "unrelated-state");
  fs.mkdirSync(liveDir, { recursive: true });
  fs.writeFileSync(path.join(liveDir, "config.env"), "POMO_CHANNEL=weixin\nPOMO_RUNTIME=codex\n");
  const env = { CYBERBOSS_TELEGRAM_BOT_TOKEN: "inherited-fixture", POMO_CHANNEL: "telegram", POMO_STATE_DIR: other };

  const candidate = initializeCandidateEnvironment({ root, env, live: true });

  assert.equal(candidate.stateDir, liveDir);
  assert.equal(env.CYBERBOSS_STATE_DIR, liveDir);
  assert.equal(env.CYBERBOSS_CHANNEL, "telegram");
  assert.equal(env.CYBERBOSS_RUNTIME, "codex");
  assert.equal(env.CYBERBOSS_TELEGRAM_BOT_TOKEN, undefined);
});
