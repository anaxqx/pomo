const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { persistContextToken } = require("../src/adapters/channel/weixin/context-token-store");
const { PlanningService, normalizeMinute } = require("../src/services/planning-service");
const { ReminderService } = require("../src/services/reminder-service");
const { TimeManagerService, parsePlanClock } = require("../src/services/time-manager-service");

function createHarness() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-planning-"));
  const config = {
    channel: "telegram",
    telegramBotToken: "",
    timeZone: "America/New_York",
    workspaceId: "default",
    workspaceRoot: "/workspace",
    allowedUserIds: [],
    accountsDir: path.join(stateDir, "accounts"),
    reminderQueueFile: path.join(stateDir, "reminder-queue.json"),
    timeManagerDbFile: path.join(stateDir, "time-manager.sqlite"),
  };
  persistContextToken(config, "telegram-123", "user-1", "telegram");
  const now = () => new Date("2099-07-20T12:00:00.000Z");
  const timeManager = new TimeManagerService({ config, now });
  const reminder = new ReminderService({ config, sessionStore: null });
  const habits = {
    list({ date }) {
      return {
        date,
        items: [
          { key: "stretch", purpose: "Take a break", value: "—", streak: 4 },
          { key: "water", purpose: "Refill a glass", value: "✓", streak: 2 },
        ],
      };
    },
  };
  const planning = new PlanningService({ config, timeManager, reminder, habits, now });
  const context = { accountId: "telegram-123", senderId: "user-1" };
  return { planning, timeManager, reminder, context };
}

test("shared clock parsing retains the legacy planner's looser input contract", () => {
  assert.equal(normalizeMinute(" 9:05 "), 545);
  assert.equal(normalizeMinute(545), 545);
  assert.equal(normalizeMinute("24:00"), 1440);
  assert.equal(normalizeMinute("24:01"), null);
  assert.equal(parsePlanClock("9:05"), null);
  assert.equal(parsePlanClock("24:00"), null);
  assert.equal(parsePlanClock("24:00", true), 1440);
});

test("planning snapshot reads the bounded daily context in one compact result", () => {
  const { planning, timeManager } = createHarness();
  timeManager.createProject({ name: "Study" });
  timeManager.createTask({ title: "Read paper", projectName: "Study", estimatedMinutes: 40, estimateUnit: "minute" });
  timeManager.setDailyPlan({
    date: "2099-07-20",
    intent: "One clear result",
    blocks: [{ title: "Read", startMinute: 540, endMinute: 580 }],
  });
  timeManager.createFixedBlock({
    title: "Bus",
    date: "2099-07-21",
    startAt: "2099-07-21T13:00:00-04:00",
    endAt: "2099-07-21T14:00:00-04:00",
  });

  const result = planning.snapshot();

  assert.deepEqual(result.days.map((day) => day.date), ["2099-07-20", "2099-07-21"]);
  assert.deepEqual(result.projects.map((project) => project.name), ["Study"]);
  assert.equal(result.tasks[0].title, "Read paper");
  assert.equal(result.days[0].plan.intent, "One clear result");
  assert.equal(result.days[1].fixedBlocks[0].title, "Bus");
  assert.equal(result.timer.state, "idle");
  assert.deepEqual(result.habits, {
    date: "2099-07-20",
    items: [
      { key: "stretch", purpose: "Take a break", value: "—", streak: 4 },
      { key: "water", purpose: "Refill a glass", value: "✓", streak: 2 },
    ],
  });
  assert.ok(result.energy.recovery);
  assert.ok(Object.hasOwn(result.patterns, "estimateRatio"));
});

test("planning apply writes tasks, fixed blocks, plan links, reminders, and verifies readback", () => {
  const { planning, timeManager, context } = createHarness();
  timeManager.createProject({ name: "Gallery display" });
  const result = planning.apply({
    date: "2099-07-21",
    intent: "Protect the afternoon decision",
    tasks: [{
      key: "swatches",
      title: "Compare sample swatches",
      projectName: "Gallery display",
      estimatedMinutes: 25,
      estimateUnit: "minute",
      defer_until: "2099-07-21",
    }],
    fixedBlocks: [
      { key: "fixture-delivery", title: "Receive display samples", startAt: "10:10", endAt: "11:45", kind: "commitment" },
      { key: "fixture-transit", title: "Transport display samples", startAt: "11:45", endAt: "12:10", kind: "travel" },
    ],
    blocks: [
      { key: "decision", title: "Choose a poster color", startAt: "12:20", endAt: "12:45", taskRef: "swatches" },
    ],
    reminders: [
      { key: "decision", at: "2099-07-21 12:20", text: "Choose the color for the sample poster." },
    ],
  }, context);

  assert.equal(result.verified, true);
  assert.equal(result.tasks[0].deferUntil, "2099-07-21");
  assert.equal(result.plan.blocks[0].taskId, result.tasks[0].id);
  assert.equal(result.fixedBlocks.length, 2);
  assert.equal(result.reminders.length, 1);
  assert.equal(timeManager.getDailyPlan({ date: "2099-07-21" }).plan.blocks[0].title, "Choose a poster color");
});

test("planning apply is idempotent and replaces stale planning reminders", () => {
  const { planning, timeManager, reminder, context } = createHarness();
  timeManager.createProject({ name: "Paper crafts" });
  const input = {
    date: "2099-07-21",
    tasks: [{ key: "fold", title: "Fold a sample card", projectName: "Paper crafts", estimatedMinutes: 25 }],
    fixedBlocks: [{ key: "break", title: "Sample break", startAt: "14:10", endAt: "14:55", kind: "meal" }],
    blocks: [{ title: "Fold card", startAt: "15:10", endAt: "15:35", taskRef: "fold" }],
    reminders: [
      { key: "start", at: "2099-07-21 15:10", text: "Start folding the sample card." },
      { key: "switch", at: "2099-07-21 15:35", text: "Check the folded card." },
    ],
  };
  planning.apply(input, context);
  const second = planning.apply({
    ...input,
    reminders: [{ key: "start", at: "2099-07-21 15:15", text: "Start folding the sample card." }],
  }, context);

  assert.equal(timeManager.listTasks().tasks.filter((task) => task.title === "Fold a sample card").length, 1);
  assert.equal(timeManager.listFixedBlocks({ date: "2099-07-21" }).filter((block) => block.title === "Sample break").length, 1);
  assert.equal(second.reminders.length, 1);
  assert.equal(reminder.listPlanningReminders({ date: "2099-07-21" }, context).length, 1);
});

test("planning apply rejects accidental project creation", () => {
  const { planning, context } = createHarness();
  assert.throws(() => planning.apply({
    date: "2099-07-21",
    tasks: [{ key: "one-off", title: "One-off wording", projectName: "Invented today" }],
    blocks: [],
  }, context), /Project not found: Invented today/);
});

test("planning apply creates a shallow task hierarchy with parentRef", () => {
  const { planning, timeManager, context } = createHarness();
  timeManager.createProject({ name: "Study" });
  const result = planning.apply({
    date: "2099-07-21",
    tasks: [
      { key: "poster", title: "Gallery handout", projectName: "Study" },
      { key: "draft", title: "Send one draft", projectName: "Study", parentRef: "poster", estimatedMinutes: 60 },
    ],
    blocks: [{ title: "Send one draft", startAt: "10:00", endAt: "11:00", taskRef: "draft" }],
  }, context);

  assert.equal(result.tasks[1].parentTaskId, result.tasks[0].id);
  assert.equal(result.plan.blocks[0].taskId, result.tasks[1].id);
});

test("planning validation fails before any state is written", () => {
  const { planning, timeManager, context } = createHarness();

  assert.throws(() => planning.apply({
    date: "2099-07-21",
    tasks: [{ key: "new", title: "Should not exist" }],
    blocks: [{ title: "Broken", startAt: "14:30", endAt: "14:00", taskRef: "new" }],
  }, context), /Invalid plan block time range/);

  assert.equal(timeManager.listTasks().tasks.length, 0);
  assert.equal(timeManager.getDailyPlan({ date: "2099-07-21" }), null);
});
