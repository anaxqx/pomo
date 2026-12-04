const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  emitProactiveMessage,
  emitDayWrapped,
  onProactiveMessage,
  onDayWrapped,
} = require("../src/core/pet-events");
const { ProactiveContactStore } = require("../src/core/proactive-contact-store");

function createStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-pet-events-test-"));
  return new ProactiveContactStore({ filePath: path.join(dir, "proactive-contact.json") });
}

test("emits to a listener with the kind, and unsubscribe stops delivery", () => {
  const seen = [];
  const unsubscribe = onProactiveMessage((event) => seen.push(event));
  emitProactiveMessage({ kind: "reminder:42", alert: true });
  emitProactiveMessage({});
  unsubscribe();
  emitProactiveMessage({ kind: "after-unsubscribe" });
  assert.deepEqual(seen, [
    { kind: "reminder:42", alert: true },
    { kind: "unknown", alert: false },
  ]);
});

test("alert is strictly opt-in, so a quiet message can never render as loud", () => {
  const seen = [];
  const unsubscribe = onProactiveMessage((event) => seen.push(event.alert));
  try {
    emitProactiveMessage({ kind: "checkin" });
    emitProactiveMessage({ kind: "checkin", alert: "yes" });
    emitProactiveMessage({ kind: "checkin", alert: 1 });
    assert.deepEqual(seen, [false, false, false]);
  } finally {
    unsubscribe();
  }
});

test("day-wrapped is its own stream and carries the date", () => {
  const wrapped = [];
  const proactive = [];
  const stopWrapped = onDayWrapped((event) => wrapped.push(event.date));
  const stopProactive = onProactiveMessage((event) => proactive.push(event));
  try {
    emitDayWrapped({ date: "2026-09-07" });
    emitDayWrapped({});
    assert.deepEqual(wrapped, ["2026-09-07", ""]);
    assert.deepEqual(proactive, [], "a day rollup is not a message");
  } finally {
    stopWrapped();
    stopProactive();
  }
});

test("emitting with no listener is a no-op, never a crash", () => {
  emitProactiveMessage({ kind: "nobody-home" });
});

// The D62 seam: every recorded proactive contact — from any store instance in
// the process — surfaces exactly one pet event, so the desktop pet can mirror
// the message that was just sent without a second budget or code path.
test("recordProactiveMessage emits one pet event per contact", () => {
  const seen = [];
  const unsubscribe = onProactiveMessage((event) => seen.push(event.kind));
  try {
    const store = createStore();
    const secondStore = createStore();
    store.recordProactiveMessage({ accountId: "a", senderId: "u", kind: "checkin", at: "2026-09-07T10:00:00Z" });
    secondStore.recordProactiveMessage({ accountId: "a", senderId: "u", kind: "reminder:7", at: "2026-09-07T11:00:00Z", alert: true });
    assert.deepEqual(seen, ["checkin", "reminder:7"]);
  } finally {
    unsubscribe();
  }
});

test("a user reply records no pet event", () => {
  const seen = [];
  const unsubscribe = onProactiveMessage((event) => seen.push(event));
  try {
    const store = createStore();
    store.recordUserMessage({ accountId: "a", senderId: "u", at: "2026-09-07T10:00:00Z" });
    assert.deepEqual(seen, []);
  } finally {
    unsubscribe();
  }
});

test("the alert flag reaches listeners through the store, unchanged", () => {
  const seen = [];
  const unsubscribe = onProactiveMessage((event) => seen.push([event.kind, event.alert]));
  try {
    const store = createStore();
    const target = { accountId: "a", senderId: "u" };
    store.recordProactiveMessage({ ...target, kind: "time_manager:nudge", at: "2026-09-07T10:00:00Z" });
    store.recordProactiveMessage({ ...target, kind: "weather_risk", at: "2026-09-07T12:00:00Z", alert: true });
    assert.deepEqual(seen, [["time_manager:nudge", false], ["weather_risk", true]]);
  } finally {
    unsubscribe();
  }
});

test("alert changes nothing about spacing or the unanswered budget", () => {
  // The flag exists for the pet surface only. Two stores fed identical
  // traffic, differing only in `alert`, must agree on every decision.
  const plain = createStore();
  const alerted = createStore();
  const target = { accountId: "a", senderId: "u" };
  for (const at of ["2026-07-14T14:00:00Z", "2026-07-14T14:45:00Z"]) {
    plain.recordProactiveMessage({ ...target, kind: "checkin", at });
    alerted.recordProactiveMessage({ ...target, kind: "checkin", at, alert: true });
  }
  for (const at of ["2026-07-14T15:00:00Z", "2026-07-14T15:31:00Z"]) {
    assert.equal(
      plain.canSendProactive({ ...target, kind: "checkin", at }),
      alerted.canSendProactive({ ...target, kind: "checkin", at })
    );
  }
  assert.deepEqual(plain.getContact(target), alerted.getContact(target));
});
