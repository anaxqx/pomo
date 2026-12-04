const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { SystemMessageQueueStore } = require("../src/core/system-message-queue-store");

function createStore({ maxAgeMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-sysmsg-test-"));
  const filePath = path.join(dir, "system-message-queue.json");
  const store = new SystemMessageQueueStore({ filePath, ...(maxAgeMs ? { maxAgeMs } : {}) });
  return { store, filePath, deadLetterFilePath: path.join(dir, "system-message-dead-letter.json") };
}

function buildMessage(overrides = {}) {
  return {
    id: overrides.id || "msg-1",
    accountId: "acct-1",
    senderId: "sender-1",
    workspaceRoot: "/tmp/workspace",
    text: "hello",
    createdAt: overrides.createdAt || new Date().toISOString(),
    ...overrides,
  };
}

test("queue store preserves attempts across requeue", () => {
  const { store } = createStore();
  store.enqueue(buildMessage({ attempts: 3 }));
  const drained = store.drainForAccount("acct-1");
  assert.equal(drained.length, 1);
  assert.equal(drained[0].attempts, 3);
});

test("queue store defaults attempts to 0", () => {
  const { store } = createStore();
  store.enqueue(buildMessage());
  const drained = store.drainForAccount("acct-1");
  assert.equal(drained[0].attempts, 0);
});

test("queue store expires stale messages to the dead-letter file", () => {
  const { store, deadLetterFilePath } = createStore({ maxAgeMs: 60 * 60 * 1000 });
  store.enqueue(buildMessage({ id: "old", createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }));
  store.enqueue(buildMessage({ id: "fresh" }));

  // enqueue() reloads + prunes, so the old message is already gone.
  const drained = store.drainForAccount("acct-1");
  assert.equal(drained.length, 1);
  assert.equal(drained[0].id, "fresh");

  const deadLetter = JSON.parse(fs.readFileSync(deadLetterFilePath, "utf8"));
  assert.equal(deadLetter.messages.length, 1);
  assert.equal(deadLetter.messages[0].id, "old");
  assert.equal(deadLetter.messages[0].deadLetterReason, "expired");
});

test("queue store dead-letters explicit drops with a reason", () => {
  const { store, deadLetterFilePath } = createStore();
  store.deadLetter(buildMessage({ id: "dropped", attempts: 50 }), "max_delivery_attempts");
  const deadLetter = JSON.parse(fs.readFileSync(deadLetterFilePath, "utf8"));
  assert.equal(deadLetter.messages.length, 1);
  assert.equal(deadLetter.messages[0].id, "dropped");
  assert.equal(deadLetter.messages[0].deadLetterReason, "max_delivery_attempts");
});

test("queue store hasPendingForAccount ignores expired messages", () => {
  const { store } = createStore({ maxAgeMs: 60 * 60 * 1000 });
  store.enqueue(buildMessage({ id: "old", createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }));
  assert.equal(store.hasPendingForAccount("acct-1"), false);
});
