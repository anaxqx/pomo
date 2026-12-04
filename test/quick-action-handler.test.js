const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildEscalationSystemText,
  encodeQuickActionId,
  handleQuickAction,
  parseQuickActionData,
} = require("../src/app/quick-action-handler");

function createHarness({ nudge = null, activeTaskId = "" } = {}) {
  const calls = {
    answers: [],
    sent: [],
    quickActions: [],
    cleared: 0,
    stopped: 0,
    completed: [],
    started: [],
    agentEvents: [],
    enqueued: [],
  };
  const service = {
    store: {
      insertAgentEvent(event) {
        calls.agentEvents.push(event);
      },
      markAgentEventDelivered() {},
    },
    getStatus() {
      return { active: activeTaskId ? { taskId: activeTaskId } : null };
    },
    stopSession() {
      calls.stopped += 1;
      return { id: "session-1" };
    },
    completeTask({ taskId }) {
      calls.completed.push(taskId);
      return { id: taskId, title: "Read paper" };
    },
    startSession({ taskId }) {
      calls.started.push(taskId);
      return { id: "session-2", plannedMinutes: 25, task: { id: taskId, title: "Read paper" } };
    },
    listTasks() {
      return {
        tasks: [
          { id: "task-1", title: "Read paper", deferUntil: null },
          { id: "task-2", title: "Deferred", deferUntil: "2099-01-01" },
        ],
      };
    },
  };
  const channelAdapter = {
    async answerQuickAction({ text }) {
      calls.answers.push(text);
    },
    async clearQuickActionButtons() {
      calls.cleared += 1;
    },
    async sendText({ text }) {
      calls.sent.push(text);
    },
    async sendQuickActions({ text, actions }) {
      calls.quickActions.push({ text, actions });
    },
  };
  const quickActionStore = {
    get() {
      return nudge;
    },
  };
  const systemMessageQueue = {
    enqueue(entry) {
      calls.enqueued.push(entry);
      return entry;
    },
  };
  const normalized = {
    provider: "telegram",
    kind: "quick_action",
    accountId: "telegram-1",
    senderId: "chat-1",
    messageId: "42",
    callbackQueryId: "cb-1",
    actionData: "",
  };
  return { calls, service, channelAdapter, quickActionStore, systemMessageQueue, normalized };
}

test("quick action ids round-trip through encode/parse", () => {
  const id = encodeQuickActionId("snooze", "abcd1234");
  assert.equal(id, "qa1|snooze|abcd1234");
  assert.deepEqual(parseQuickActionData(id), { verb: "snooze", ref: "abcd1234" });
  assert.equal(parseQuickActionData("garbage"), null);
});

test("stop verb stops the active session deterministically", async () => {
  const harness = createHarness();
  harness.normalized.actionData = encodeQuickActionId("stop", "n1");
  const result = await handleQuickAction({ ...harness, workspaceRoot: "/tmp" });
  assert.equal(result.verb, "stop");
  assert.equal(harness.calls.stopped, 1);
  assert.equal(harness.calls.enqueued.length, 0);
});

test("done verb completes the nudge task and confirms", async () => {
  const harness = createHarness({ nudge: { taskId: "task-1" } });
  harness.normalized.actionData = encodeQuickActionId("done", "n1");
  await handleQuickAction({ ...harness, workspaceRoot: "/tmp" });
  assert.deepEqual(harness.calls.completed, ["task-1"]);
  assert.ok(harness.calls.sent[0].includes("Read paper"));
});

test("snooze verb re-arms the rule cooldown with a delivered synthetic event", async () => {
  const harness = createHarness({ nudge: { cooldownKey: "rule:idle_with_open_tasks", ruleKey: "idle_with_open_tasks" } });
  harness.normalized.actionData = encodeQuickActionId("snooze", "n1");
  await handleQuickAction({ ...harness, workspaceRoot: "/tmp" });
  assert.equal(harness.calls.agentEvents.length, 1);
  assert.equal(harness.calls.agentEvents[0].cooldownKey, "rule:idle_with_open_tasks");
  assert.equal(harness.calls.agentEvents[0].kind, "quick_action:snooze");
});

test("dismiss_day suppresses the specific rule for the local date", async () => {
  const harness = createHarness({ nudge: { ruleKey: "untracked_presence" } });
  harness.normalized.actionData = encodeQuickActionId("dismiss_day", "n1");
  const now = new Date("2026-08-01T02:00:00.000Z");
  await handleQuickAction({
    ...harness,
    workspaceRoot: "/tmp",
    now,
    timeZone: "America/New_York",
  });
  assert.equal(harness.calls.stopped, 0);
  assert.equal(harness.calls.agentEvents.length, 1);
  assert.equal(
    harness.calls.agentEvents[0].cooldownKey,
    "dismiss:rule:untracked_presence:2026-07-31"
  );
  assert.match(harness.calls.answers[0], /今天不再追问/);
});

test("switch verb offers non-deferred tasks as start buttons", async () => {
  const harness = createHarness();
  harness.normalized.actionData = encodeQuickActionId("switch", "n1");
  await handleQuickAction({ ...harness, workspaceRoot: "/tmp" });
  const offer = harness.calls.quickActions[0];
  assert.equal(offer.actions.length, 1);
  assert.equal(offer.actions[0].id, "qa1|start|task-1");
});

test("start verb starts a pomo on the referenced task", async () => {
  const harness = createHarness();
  harness.normalized.actionData = encodeQuickActionId("start", "task-1");
  await handleQuickAction({ ...harness, workspaceRoot: "/tmp" });
  assert.deepEqual(harness.calls.started, ["task-1"]);
});

test("talk verb escalates to the agent via the system message queue", async () => {
  const harness = createHarness({ nudge: { ruleKey: "task_over_estimate:x", reason: "over by 30m" } });
  harness.normalized.actionData = encodeQuickActionId("talk", "n1");
  const result = await handleQuickAction({ ...harness, workspaceRoot: "/tmp/ws" });
  assert.equal(result.escalated, true);
  assert.equal(harness.calls.enqueued.length, 1);
  assert.equal(harness.calls.enqueued[0].workspaceRoot, "/tmp/ws");
  assert.ok(harness.calls.enqueued[0].text.includes("task_over_estimate:x"));
});

test("escalation text distinguishes plan from talk", () => {
  assert.ok(buildEscalationSystemText({ verb: "plan", nudge: null }).includes("life-planning-companion"));
  assert.ok(buildEscalationSystemText({ verb: "talk", nudge: { reason: "r" } }).includes("Original reason: r"));
});

test("escalation text restates the JSON reply protocol for both verbs", () => {
  for (const verb of ["plan", "talk"]) {
    const text = buildEscalationSystemText({ verb, nudge: null });
    assert.ok(text.includes("SYSTEM ACTION MODE"));
    assert.ok(text.includes("\"action\":\"send_message\""));
  }
});
