const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { NudgePool, MAX_VARIANTS_PER_KEY } = require("../src/core/nudge-pool");
const { buildQuickActionNudge } = require("../src/app/time-manager-poller");

function makePool() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nudge-pool-"));
  return new NudgePool({ filePath: path.join(dir, "nudge-pool.json") });
}

test("empty pool picks nothing and keeps built-in templates usable", () => {
  const pool = makePool();
  assert.equal(pool.pick({ rule: "idle_with_open_tasks", tier: "interrupt" }), "");
});

test("tiered key wins over the base rule key and slots are filled", () => {
  const pool = makePool();
  pool.save({
    messages: {
      "task_over_estimate": ["base: {reason}"],
      "task_over_estimate:wrapup": ["夜深了，「{task}」先放一放好不好？"],
    },
  });
  const picked = pool.pick({
    rule: "task_over_estimate",
    tier: "wrapup",
    slots: { task: "sample poster", reason: "over by 30m" },
  });
  assert.equal(picked, "夜深了，「sample poster」先放一放好不好？");
  const base = pool.pick({
    rule: "task_over_estimate",
    tier: "interrupt",
    slots: { reason: "over by 30m" },
  });
  assert.equal(base, "base: over by 30m");
});

test("save normalizes and pick refuses to leak unresolved slots", () => {
  const pool = makePool();
  const saved = pool.save({
    messages: {
      idle_with_open_tasks: ["", "  ok  ", ...Array.from({ length: 20 }, (_, i) => `v${i}`)],
      "": ["orphan"],
      bad: "not-an-array",
    },
  });
  assert.equal(saved.messages.idle_with_open_tasks.length, MAX_VARIANTS_PER_KEY);
  assert.equal(saved.messages.idle_with_open_tasks[0], "ok");
  assert.equal(saved.messages[""], undefined);
  assert.equal(saved.messages.bad, undefined);
  const picked = pool.pick({ rule: "idle_with_open_tasks", slots: {}, random: () => 0 });
  assert.equal(picked, "ok");

  pool.save({ messages: { idle_with_open_tasks: ["先做 {task}"] } });
  assert.equal(pool.pick({ rule: "idle_with_open_tasks", slots: {} }), "");
});

test("buildQuickActionNudge swaps text from the pool but keeps buttons", () => {
  const pool = makePool();
  pool.save({ messages: { idle_with_open_tasks: ["宝宝，任务还等着你呢（{reason}）"] } });
  const builtin = buildQuickActionNudge({
    trigger: { key: "idle_with_open_tasks", tier: "interrupt", reason: "idle 30m" },
    context: {},
  });
  const pooled = buildQuickActionNudge({
    trigger: { key: "idle_with_open_tasks", tier: "interrupt", reason: "idle 30m" },
    context: {},
    nudgePool: pool,
  });
  assert.equal(pooled.text, "宝宝，任务还等着你呢（idle 30m）");
  assert.deepEqual(pooled.actions, builtin.actions);
  assert.notEqual(builtin.text, pooled.text);
});
