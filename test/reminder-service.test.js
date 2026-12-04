const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { persistContextToken } = require("../src/adapters/channel/weixin/context-token-store");
const {
  ReminderService,
  parseAbsoluteTime,
} = require("../src/services/reminder-service");

test("reminder uses the account already bound to the current runtime context", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-reminder-service-"));
  const config = {
    channel: "telegram",
    telegramBotToken: "",
    timeZone: "America/New_York",
    workspaceId: "default",
    workspaceRoot: "/workspace",
    allowedUserIds: [],
    accountsDir: path.join(stateDir, "accounts"),
    reminderQueueFile: path.join(stateDir, "reminder-queue.json"),
  };
  persistContextToken(config, "telegram-123", "user-1", "telegram");

  const service = new ReminderService({ config, sessionStore: null });
  const reminder = await service.create({
    text: "wake up",
    dueAt: "2099-07-20T07:30:00-04:00",
  }, {
    accountId: "telegram-123",
    senderId: "user-1",
  });

  assert.equal(reminder.accountId, "telegram-123");
  assert.equal(reminder.senderId, "user-1");
  assert.equal(reminder.contextToken, "telegram");
});

test("naive reminder times use the configured IANA time zone", () => {
  assert.equal(
    new Date(parseAbsoluteTime("2026-07-20 07:30", "America/New_York")).toISOString(),
    "2026-07-20T11:30:00.000Z"
  );
  assert.equal(
    new Date(parseAbsoluteTime("2026-12-20 07:30", "America/New_York")).toISOString(),
    "2026-12-20T12:30:00.000Z"
  );
});

test("explicit reminder offsets remain authoritative", () => {
  assert.equal(
    new Date(parseAbsoluteTime("2026-07-20T07:30:00-04:00", "Asia/Shanghai")).toISOString(),
    "2026-07-20T11:30:00.000Z"
  );
});

test("planning reminders replace the prior keyed set without touching manual reminders", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-reminder-service-"));
  const config = {
    channel: "telegram",
    telegramBotToken: "",
    timeZone: "America/New_York",
    workspaceId: "default",
    workspaceRoot: "/workspace",
    allowedUserIds: [],
    accountsDir: path.join(stateDir, "accounts"),
    reminderQueueFile: path.join(stateDir, "reminder-queue.json"),
  };
  persistContextToken(config, "telegram-123", "user-1", "telegram");
  const service = new ReminderService({ config, sessionStore: null });
  const context = { accountId: "telegram-123", senderId: "user-1" };
  await service.create({ text: "manual", dueAt: "2099-07-20T20:00:00-04:00" }, context);
  service.replacePlanningReminders({
    date: "2099-07-20",
    reminders: [
      { key: "a", at: "2099-07-20 14:00", text: "first" },
      { key: "b", at: "2099-07-20 15:00", text: "second" },
    ],
  }, context);
  service.replacePlanningReminders({
    date: "2099-07-20",
    reminders: [{ key: "a", at: "2099-07-20 14:30", text: "updated" }],
  }, context);

  assert.equal(service.listPlanningReminders({ date: "2099-07-20" }, context).length, 1);
  service.queue.load();
  assert.equal(service.queue.state.reminders.length, 2);
  assert.ok(service.queue.state.reminders.some((item) => item.text === "manual"));
});
