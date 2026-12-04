const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { resolveCheckinFollowup } = require("../src/app/system-checkin-poller");
const { ProactiveContactStore } = require("../src/core/proactive-contact-store");

const ACCOUNT = "telegram-test";
const SENDER = "1001";
const MINUTE = 60_000;

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkin-followup-"));
  return new ProactiveContactStore({
    filePath: path.join(dir, "proactive-contact.json"),
    maxUnanswered: 3,
    minIntervalMinutes: 45,
  });
}

function recordNudges(store, { kind, count, startAt }) {
  for (let index = 0; index < count; index += 1) {
    store.recordProactiveMessage({
      accountId: ACCOUNT,
      senderId: SENDER,
      kind,
      context: "No timer is active.",
      at: new Date(startAt + index * 50 * MINUTE),
    });
  }
}

test("fresh contact gets a generic check-in", () => {
  const store = makeStore();
  const followup = resolveCheckinFollowup(store, { accountId: ACCOUNT, senderId: SENDER });
  assert.equal(followup.kind, "checkin");
});

test("follow-up reuses the last proactive kind while its budget remains", () => {
  const store = makeStore();
  const start = Date.now() - 2 * 60 * MINUTE;
  recordNudges(store, { kind: "time_manager:idle_with_open_tasks", count: 1, startAt: start });
  const followup = resolveCheckinFollowup(store, { accountId: ACCOUNT, senderId: SENDER });
  assert.equal(followup.kind, "time_manager:idle_with_open_tasks");
  assert.equal(followup.pendingFollowup.lastProactiveContext, "No timer is active.");
});

test("exhausted item falls back to the generic check-in budget", () => {
  const store = makeStore();
  const start = Date.now() - 4 * 60 * MINUTE;
  recordNudges(store, { kind: "time_manager:idle_with_open_tasks", count: 3, startAt: start });
  const followup = resolveCheckinFollowup(store, { accountId: ACCOUNT, senderId: SENDER });
  assert.ok(followup, "check-in should not be silenced by an unrelated exhausted item");
  assert.equal(followup.kind, "checkin");
  assert.equal(followup.pendingFollowup, null);
});

test("fallback still respects the global minimum interval", () => {
  const store = makeStore();
  recordNudges(store, {
    kind: "time_manager:idle_with_open_tasks",
    count: 3,
    startAt: Date.now() - 110 * MINUTE, // third nudge lands 10 minutes ago
  });
  const followup = resolveCheckinFollowup(store, { accountId: ACCOUNT, senderId: SENDER });
  assert.equal(followup, null);
});

test("no follow-up when the generic check-in budget is also exhausted", () => {
  const store = makeStore();
  const start = Date.now() - 8 * 60 * MINUTE;
  recordNudges(store, { kind: "time_manager:idle_with_open_tasks", count: 3, startAt: start });
  recordNudges(store, { kind: "checkin", count: 3, startAt: start + 150 * MINUTE });
  const followup = resolveCheckinFollowup(store, { accountId: ACCOUNT, senderId: SENDER });
  assert.equal(followup, null);
});

test("a user message re-opens both budgets", () => {
  const store = makeStore();
  const start = Date.now() - 8 * 60 * MINUTE;
  recordNudges(store, { kind: "time_manager:idle_with_open_tasks", count: 3, startAt: start });
  store.recordUserMessage({ accountId: ACCOUNT, senderId: SENDER, at: new Date() });
  const followup = resolveCheckinFollowup(store, { accountId: ACCOUNT, senderId: SENDER });
  assert.ok(followup);
});
