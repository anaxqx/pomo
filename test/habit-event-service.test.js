const test = require("node:test");
const assert = require("node:assert/strict");

const { HabitEventService, buildNotificationText } = require("../src/services/habit-event-service");

function makeHabitsService() {
  const valuesByDate = new Map();
  return {
    marks: [],
    list({ date }) {
      return {
        date,
        items: [
          { key: "圣经", value: valuesByDate.get(`${date}:圣经`) || "—", streak: 2 },
          { key: "学语言", value: valuesByDate.get(`${date}:学语言`) || "—", streak: 4 },
          { key: "读书", value: valuesByDate.get(`${date}:读书`) || "—", streak: 1 },
          { key: "锻炼", value: valuesByDate.get(`${date}:锻炼`) || "—", streak: 0 },
        ],
      };
    },
    mark({ habit, value, date }) {
      this.marks.push({ habit, value, date });
      valuesByDate.set(`${date}:${habit}`, "✓");
      const result = this.list({ date });
      const item = result.items.find((candidate) => candidate.key === habit);
      item.streak += 1;
      return result;
    },
  };
}

test("habit event maps a fixed completion label to the existing streak tracker", () => {
  const habitsService = makeHabitsService();
  const service = new HabitEventService({
    habitsService,
    timeZone: "America/New_York",
    now: () => new Date("2026-08-06T12:00:00-04:00"),
  });
  const result = service.accept({ event: "language_done" });
  assert.equal(result.privacyMode, "habit_labels_only");
  assert.equal(result.habit, "学语言");
  assert.equal(result.date, "2026-08-06");
  assert.equal(result.streak, 5);
  assert.equal(result.duplicate, false);
  assert.deepEqual(habitsService.marks, [{ habit: "学语言", value: "done", date: "2026-08-06" }]);
  assert.match(result.notificationText, /学语言已打卡/);
});

test("repeated habit events are idempotent and suppress duplicate messages", () => {
  const habitsService = makeHabitsService();
  const service = new HabitEventService({ habitsService, timeZone: "America/New_York" });
  service.accept({ event: "workout_done", timestamp: "2026-08-06T18:00:00-04:00" });
  const repeated = service.accept({ event: "workout_done", timestamp: "2026-08-06T18:05:00-04:00" });
  assert.equal(habitsService.marks.length, 1);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.notificationText, "");
});

test("habit event rejects arbitrary labels", () => {
  const service = new HabitEventService({ habitsService: makeHabitsService() });
  assert.throws(() => service.accept({ event: "open_app" }), /allowed habit completion label/);
  assert.throws(() => service.accept({ event: "" }), /allowed habit completion label/);
});

test("habit acknowledgement is fixed text with an optional streak", () => {
  assert.equal(buildNotificationText({ habit: "读书", streak: 3 }), "✅ 读书已打卡 · 🔥 3 天");
  assert.equal(buildNotificationText({ habit: "锻炼", streak: 0 }), "✅ 锻炼已打卡");
});
