const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { OutboundDeliveryQueueStore } = require("../src/core/outbound-delivery-queue-store");
const { CyberbossApp } = require("../src/core/app");

function createStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-outbound-"));
  return new OutboundDeliveryQueueStore({ filePath: path.join(dir, "queue.json") });
}

function recentTimes() {
  const nowMs = Date.now();
  return {
    createdAt: new Date(nowMs - 60_000).toISOString(),
    now: new Date(nowMs),
    fiveMinutesLater: new Date(nowMs + 5 * 60_000),
  };
}

test("outbound delivery survives reload and completes only after send", () => {
  const store = createStore();
  const times = recentTimes();
  const entry = store.enqueue({
    id: "reply-1",
    accountId: "telegram-1",
    senderId: "chat-1",
    text: "Fixture reply",
    createdAt: times.createdAt,
    nextAttemptAt: times.createdAt,
  });
  const reloaded = new OutboundDeliveryQueueStore({ filePath: store.filePath });
  assert.equal(reloaded.listDueForAccount("telegram-1", times.now).length, 1);
  assert.equal(reloaded.complete(entry.id), true);
  assert.equal(reloaded.hasPendingForAccount("telegram-1"), false);
});

test("failed outbound delivery is delayed without being drained", () => {
  const store = createStore();
  const times = recentTimes();
  store.enqueue({
    id: "reply-2",
    accountId: "telegram-1",
    senderId: "chat-1",
    text: "稍后重试",
    createdAt: times.createdAt,
    nextAttemptAt: times.createdAt,
  });
  store.retry("reply-2", {
    error: "fetch failed",
    nextAttemptAt: times.fiveMinutesLater,
  });
  assert.equal(store.listDueForAccount("telegram-1", new Date(times.fiveMinutesLater.getTime() - 1)).length, 0);
  const due = store.listDueForAccount("telegram-1", times.fiveMinutesLater);
  assert.equal(due[0].attempts, 1);
  assert.equal(due[0].lastError, "fetch failed");
});

test("app flush removes a persisted reply only after a successful channel send", async () => {
  const store = createStore();
  const times = recentTimes();
  store.enqueue({
    id: "reply-3",
    accountId: "telegram-1",
    senderId: "chat-1",
    text: "重启后补发",
    createdAt: times.createdAt,
    nextAttemptAt: times.createdAt,
  });
  const sent = [];
  const appLike = {
    outboundDeliveryQueue: store,
    channelAdapter: {
      async sendText(payload) {
        sent.push(payload);
      },
    },
  };
  await CyberbossApp.prototype.flushPendingOutboundDeliveries.call(appLike, { accountId: "telegram-1" });
  assert.equal(sent[0].text, "重启后补发");
  assert.equal(store.hasPendingForAccount("telegram-1"), false);
});
