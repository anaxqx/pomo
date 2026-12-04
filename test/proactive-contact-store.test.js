const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { ProactiveContactStore } = require("../src/core/proactive-contact-store");

function createStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-proactive-test-"));
  return new ProactiveContactStore({ filePath: path.join(dir, "proactive-contact.json") });
}

test("allows three spaced proactive messages until the user replies", () => {
  const store = createStore();
  const target = { accountId: "telegram-1", senderId: "user-1" };

  assert.equal(store.canSendProactive({ ...target, at: "2026-07-14T14:00:00Z" }), true);
  store.recordProactiveMessage({ ...target, at: "2026-07-14T14:00:00Z" });
  assert.equal(store.canSendProactive({ ...target, at: "2026-07-14T14:44:00Z" }), false);
  assert.equal(store.canSendProactive({ ...target, at: "2026-07-14T14:45:00Z" }), true);

  store.recordProactiveMessage({ ...target, at: "2026-07-14T14:45:00Z" });
  assert.equal(store.canSendProactive({ ...target, at: "2026-07-14T15:30:00Z" }), true);

  store.recordProactiveMessage({ ...target, at: "2026-07-14T15:30:00Z" });
  assert.equal(store.canSendProactive({ ...target, at: "2026-07-15T18:00:00Z" }), false);

  store.recordUserMessage({ ...target, at: "2026-07-14T19:00:00Z" });
  assert.equal(store.canSendProactive({ ...target, at: "2026-07-14T19:00:00Z" }), true);

  store.recordProactiveMessage({ ...target, at: "2026-07-14T19:00:00Z" });
  assert.equal(store.canSendProactive({ ...target, at: "2026-07-14T19:30:00Z" }), false);
});

test("tracks contacts independently", () => {
  const store = createStore();
  store.recordProactiveMessage({ accountId: "telegram-1", senderId: "user-1" });

  assert.equal(store.canSendProactive({ accountId: "telegram-1", senderId: "user-1" }), false);
  assert.equal(store.canSendProactive({ accountId: "telegram-1", senderId: "user-2" }), true);
});

test("a new actionable item gets its own follow-up budget", () => {
  const store = createStore();
  const target = { accountId: "telegram-1", senderId: "user-1" };
  for (const at of ["14:00", "14:45", "15:30"]) {
    store.recordProactiveMessage({ ...target, kind: "missing_plan", at: `2026-07-14T${at}:00Z` });
  }

  assert.equal(store.canSendProactive({ ...target, kind: "missing_plan", at: "2026-07-14T20:00:00Z" }), false);
  assert.equal(store.canSendProactive({ ...target, kind: "fixed_block:block-1", at: "2026-07-14T20:00:00Z" }), true);
  store.recordProactiveMessage({ ...target, kind: "fixed_block:block-1", at: "2026-07-14T20:00:00Z" });
  assert.equal(store.getContact(target).unansweredProactiveCount, 1);
});

test("different proactive items still share the global minimum interval", () => {
  const store = createStore();
  const target = { accountId: "telegram-1", senderId: "user-1" };

  store.recordProactiveMessage({ ...target, kind: "checkin", at: "2026-07-14T14:00:00Z" });
  assert.equal(store.canSendProactive({
    ...target,
    kind: "time_manager:idle_with_open_tasks",
    at: "2026-07-14T14:15:00Z",
  }), false);
  assert.equal(store.canSendProactive({
    ...target,
    kind: "time_manager:idle_with_open_tasks",
    at: "2026-07-14T14:45:00Z",
  }), true);
});

test("canSendProactive accepts a Date for `at` (its default in production)", () => {
  // Regression: parseTime only handled strings, so the default `at = new Date()`
  // parsed to 0 and the minimum-interval check blocked ALL proactive contact
  // after a single unanswered message (2026-07-17 silent-afternoon incident).
  const store = createStore();
  const target = { accountId: "telegram-1", senderId: "user-1" };

  store.recordProactiveMessage({ ...target, at: new Date(Date.now() - 60 * 60_000) });
  assert.equal(store.canSendProactive({ ...target }), true);
  assert.equal(store.canSendProactive({ ...target, at: new Date() }), true);

  store.recordProactiveMessage({ ...target, at: new Date(Date.now() - 10 * 60_000) });
  assert.equal(store.canSendProactive({ ...target, at: new Date() }), false);
});

test("an escalated kind may run on a tighter clock, but never past the unanswered budget", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proactive-override-"));
  const store = new ProactiveContactStore({
    filePath: path.join(dir, "proactive.json"),
    maxUnanswered: 2,
    minIntervalMinutes: 45,
  });
  const account = "telegram-1";
  const sender = "u1";
  const t0 = new Date("2026-07-29T10:00:00.000Z");

  store.recordProactiveMessage({ accountId: account, senderId: sender, kind: "time_manager:x", at: t0.toISOString() });

  const at20 = new Date(t0.getTime() + 20 * 60000);
  // Ambient pacing still blocks at 20 minutes…
  assert.equal(store.canSendProactive({ accountId: account, senderId: sender, kind: "time_manager:x", at: at20 }), false);
  // …but an escalated case with a 15-minute clock may go.
  assert.equal(store.canSendProactive({
    accountId: account, senderId: sender, kind: "time_manager:x", at: at20, minIntervalMinutesOverride: 15,
  }), true);

  // An override can only tighten, never loosen past the global floor.
  const at5 = new Date(t0.getTime() + 5 * 60000);
  assert.equal(store.canSendProactive({
    accountId: account, senderId: sender, kind: "time_manager:x", at: at5, minIntervalMinutesOverride: 120,
  }), false);

  // The unanswered budget is not overridable: silence still stops everything.
  store.recordProactiveMessage({ accountId: account, senderId: sender, kind: "time_manager:x", at: at20.toISOString() });
  const at60 = new Date(t0.getTime() + 60 * 60000);
  store.recordProactiveMessage({ accountId: account, senderId: sender, kind: "time_manager:x", at: at60.toISOString() });
  assert.equal(store.canSendProactive({
    accountId: account, senderId: sender, kind: "time_manager:x",
    at: new Date(t0.getTime() + 90 * 60000), minIntervalMinutesOverride: 1,
  }), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
