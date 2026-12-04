const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { CyberbossApp } = require("../src/core/app");
const { PlanMoveChat } = require("../src/core/plan-move-chat");
const { TurnGateStore } = require("../src/core/turn-gate-store");
const { TimeManagerService } = require("../src/services/time-manager-service");

const today = "2027-03-18";
const now = () => new Date("2027-03-19T02:00:00Z");

function harness(t, decision = { intent: "move", block: 1, start: "14:00" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pomo-move-chat-"));
  const config = { timeManagerDbFile: path.join(dir, "pomo.sqlite"), timeZone: "America/New_York" };
  const connections = [];
  const open = () => {
    const timeManager = new TimeManagerService({ config, now });
    connections.push(timeManager.store.db);
    return timeManager;
  };
  const service = open();
  t.after(() => {
    for (const db of connections) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const taskId = service.createTask({ title: "Inspect tile samples", notes: "Private details" }).id;
  const otherId = service.createTask({ title: "Mix grout" }).id;
  service.setDailyPlan({ date: today, intent: "Private plan intent", blocks: [
    { taskId, title: "Inspect tile samples", startMinute: 540, endMinute: 565, note: "Private note" },
    { taskId: otherId, title: "Mix grout", startMinute: 600, endMinute: 630 },
  ] });
  const calls = [];
  const bridge = (timeManager = service, endpoint = "http://127.0.0.1:12437/v1/chat/completions") => new PlanMoveChat({
    timeManager, model: "local", endpoint, now,
    fetchImpl: async (url, options) => {
      calls.push({ url, ...JSON.parse(options.body) });
      const parsed = typeof decision === "function" ? decision(service) : decision;
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(parsed) } }] }) };
    },
  });
  return { dir, service, open, taskId, calls, bridge };
}

test("normal chat verifies an exact move from live SQLite and deduplicates the same delivery after reopen", async (t) => {
  const { service, bridge, calls, open, taskId } = harness(t);
  const first = await bridge().handle({ text: "Could you move Inspect tile samples to 2 pm?", deliveryKey: "private-delivery-id" });
  assert.equal(first.status, "changed");
  assert.match(first.text, /2027-03-18 14:00–14:25/);
  assert.equal(first.receipt.block.taskId, taskId);
  assert.doesNotMatch(JSON.stringify(calls), /Private details|Private plan intent|Private note|private-delivery-id/);
  assert.match(calls[0].messages[1].content, /Inspect tile samples/);
  const afterMove = service.getDailyPlan({ date: today });
  assert.equal(afterMove.revision, 2);
  assert.equal(afterMove.plan.intent, "Private plan intent");
  assert.equal(afterMove.plan.blocks[1].note, "Private note");
  const reopened = open();
  reopened.movePlanBlock({ title: "Inspect tile samples", date: today, start: "12:00" });
  assert.deepEqual(await bridge(reopened).handle({
    text: "Could you move Inspect tile samples to 2 pm?", deliveryKey: "private-delivery-id",
  }), first);
  assert.equal(calls.length, 1);
  assert.equal(reopened.getDailyPlan({ date: today }).plan.blocks[1].startMinute, 720);
});

test("Chinese text can use an English plan title and a repeated request returns the verified unchanged interval", async (t) => {
  const { service, bridge, calls } = harness(t, (service) => ({
    intent: "move", block: service.getDailyPlan({ date: today }).revision === 1 ? 1 : 2, start: "14:00",
  }));
  const chat = bridge();
  const text = "下午两点再检查瓷砖样品吧，上午其他安排照旧。";
  const first = await chat.handle({ text, deliveryKey: "first" });
  const second = await chat.handle({ text, deliveryKey: "second" });
  assert.equal(first.status, "changed");
  assert.equal(second.status, "unchanged");
  assert.match(second.text, /14:00–14:25.*未改动/);
  assert.equal(calls.length, 2);
  assert.equal(service.getDailyPlan({ date: today }).revision, 2);
});

test("confirmed overlap reports unchanged range, attempted range and conflicting block", async (t) => {
  const { service, bridge } = harness(t, { intent: "move", block: 1, start: "10:10" });
  const before = service.getDailyPlan({ date: today });
  const result = await bridge().handle({ text: "Move Inspect tile samples to 10:10 only if its entire block is free." });
  assert.equal(result.status, "conflict");
  assert.match(result.text, /09:00–09:25.*10:10–10:35.*Mix grout.*10:00–10:30/);
  assert.deepEqual(service.getDailyPlan({ date: today }), before);
});

test("same-ID overlap declines are replayed after the conflicting block is moved", async (t) => {
  const { service, bridge, open, calls } = harness(t, { intent: "move", block: 1 });
  const text = "Move Inspect tile samples to 10:10 only if its entire block is free.";
  const first = await bridge().handle({ text, deliveryKey: "conflicting-message" });
  assert.equal(first.status, "conflict");
  assert.equal(service.getDailyPlan({ date: today }).revision, 1);
  const reopened = open();
  reopened.movePlanBlock({ date: today, title: "Mix grout", start: "12:00" });
  assert.deepEqual(await bridge(reopened).handle({ text, deliveryKey: "conflicting-message" }), first);
  assert.equal(calls.length, 1);
  assert.equal(reopened.getDailyPlan({ date: today }).revision, 2);
  assert.equal((await bridge(reopened).handle({ text, deliveryKey: "new-message" })).status, "changed");
  assert.equal(reopened.getDailyPlan({ date: today }).revision, 3);
});

test("inquiries, multi-edits, ambiguous clocks and loopback failures cannot fall through or write", async (t) => {
  const { service, bridge, calls } = harness(t);
  const chat = bridge();
  const before = service.getDailyPlan({ date: today });
  const cases = [
    ["What if we move Inspect tile samples to 14:00?", "read"],
    ["不要改日程，我只是问问，检查瓷砖样品挪到下午两点会不会冲突？", "read"],
    ["Move Inspect tile samples and Mix grout to 14:00 and 15:00", "unsupported"],
    ["Move Inspect tile samples to 14:00 and start a timer", "unsupported"],
    ["Move Inspect tile samples to Friday at 14:00", "unsupported"],
    ["Move Inspect tile samples to Dec 9 at 14:00", "unsupported"],
    ["把瓷砖样品的检查挪到周五 14:00", "unsupported"],
    ["Move Inspect tile samples to 14:00 UTC", "unsupported"],
    ["把瓷砖样品的检查挪到两点", "ambiguous"],
  ];
  for (const [text, status] of cases) assert.equal((await chat.handle({ text })).status, status);
  assert.equal(await chat.handle({ text: "Start a 25-minute timer" }), null);
  assert.equal(await chat.handle({ text: "Create a task and schedule it at 14:00" }), null);
  assert.equal((await bridge(service, "http://example.org/v1/chat/completions")
    .handle({ text: "Move Inspect tile samples to 14:00" })).status, "unavailable");
  assert.equal(calls.length, 0);
  assert.deepEqual(service.getDailyPlan({ date: today }), before);
});

test("a write during interpretation invalidates the model's plan position", async (t) => {
  const { bridge, service } = harness(t, (service) => {
    service.movePlanBlock({ date: today, title: "Mix grout", start: "08:00" });
    return { intent: "move", block: 1, start: "14:00" };
  });
  const result = await bridge().handle({ text: "Move Inspect tile samples to 14:00" });
  assert.equal(result.status, "stale");
  assert.deepEqual(service.getDailyPlan({ date: today }).plan.blocks.map(({ startMinute }) => startMinute), [480, 540]);
});

test("normal inbound routing handles a queued move, post-commit delivery failure and duplicate update", async (t) => {
  const { dir, service, bridge, calls } = harness(t);
  const app = Object.create(CyberbossApp.prototype);
  const delivered = [];
  const retried = [];
  let failsOnce = true;
  Object.assign(app, {
    config: { candidateLive: true, workspaceRoot: dir, timeZone: "America/New_York" },
    planMoveChat: bridge(),
    presenceTimeManagerService: { recordPresence() {} },
    proactiveContactStore: { recordUserMessage() {} },
    deferredSystemReplyQueue: { drainForSender: () => [] },
    channelAdapter: {
      normalizeIncomingMessage: (message) => message,
      async sendTyping() {},
      async sendText({ text }) {
        if (failsOnce) {
          failsOnce = false;
          throw new Error("Synthetic channel failure");
        }
        delivered.push(text);
      },
    },
    queueOutboundReply: ({ text }) => retried.push(text),
    turnGateStore: new TurnGateStore(),
    pendingInboundByScope: new Map(),
    pendingImageInboundByScope: new Map(),
    turnBoundaryScopeKeys: new Set(),
    threadStateStore: { getThreadState: () => null },
    streamDelivery: { setReplyTarget() {} },
    runtimeAdapter: {
      getSessionStore: () => ({ buildBindingKey: () => "binding", getThreadIdForWorkspace: () => "",
        getActiveWorkspaceRoot: () => dir }),
      sendTurn: async () => assert.fail("The chat move must bypass the general runtime"),
    },
  });
  const inbound = {
    provider: "telegram", senderId: "tester", accountId: "test", workspaceId: "demo", contextToken: "test",
    messageId: "101", receivedAt: now().toISOString(), text: "Move Inspect tile samples to 14:00.",
  };
  app.turnGateStore.begin("binding", dir);
  await app.handleIncomingMessage(inbound);
  assert.equal(calls.length, 0);
  assert.equal(app.hasPendingInboundMessage("binding", dir), true);
  app.turnGateStore.releaseScope("binding", dir);
  await app.flushPendingInboundMessages();
  assert.equal(calls.length, 1);
  assert.equal(retried.length, 1);
  assert.equal(app.hasPendingInboundMessage("binding", dir), false);
  assert.equal(service.getDailyPlan({ date: today }).revision, 2);

  await app.handleIncomingMessage(inbound);
  assert.equal(calls.length, 1);
  assert.deepEqual(delivered, retried);
  assert.equal(service.getDailyPlan({ date: today }).revision, 2);
  assert.equal(app.turnGateStore.isPending("binding", dir), false);
});
