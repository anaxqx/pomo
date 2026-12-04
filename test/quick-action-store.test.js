const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { QuickActionStore } = require("../src/core/quick-action-store");

function createStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quick-action-store-"));
  return new QuickActionStore({ filePath: path.join(dir, "quick-actions.json") });
}

test("quick action store registers and resolves nudge context", () => {
  const store = createStore();
  const id = store.register({
    ruleKey: "task_over_estimate:abc",
    cooldownKey: "rule:task_over_estimate:abc",
    tier: "interrupt",
    taskId: "task-1",
    reason: "over by 30m",
  });

  assert.match(id, /^[0-9a-f]{8}$/);
  const entry = store.get(id);
  assert.equal(entry.ruleKey, "task_over_estimate:abc");
  assert.equal(entry.cooldownKey, "rule:task_over_estimate:abc");
  assert.equal(entry.tier, "interrupt");
  assert.equal(entry.taskId, "task-1");
});

test("quick action store expires entries after 24h", () => {
  const store = createStore();
  const created = new Date("2026-07-01T10:00:00.000Z");
  const id = store.register({ ruleKey: "idle_with_open_tasks" }, created);

  assert.ok(store.get(id, new Date("2026-07-02T09:00:00.000Z")));
  assert.equal(store.get(id, new Date("2026-07-02T11:00:00.000Z")), null);
});

test("quick action store caps stored entries", () => {
  const store = createStore();
  const now = new Date();
  for (let index = 0; index < 105; index += 1) {
    store.register({ ruleKey: `rule-${index}` }, now);
  }
  const stored = store.load();
  assert.ok(Object.keys(stored).length <= 100);
});
