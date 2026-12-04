const path = require("node:path");
const fs = require("node:fs");
const { TimeManagerService } = require("./src/services/time-manager-service");

const root = __dirname;
const [operation, date, value] = process.argv.slice(2);
const profile = path.join(root, ".state", "standalone", "time-manager");
fs.mkdirSync(profile, { recursive: true });
const service = new TimeManagerService({
  config: { timeManagerDbFile: path.join(profile, "time-manager.sqlite"), timeZone: "UTC" },
  now: () => new Date(date + "T07:00:00Z"),
});
const instant = (clock) => date + "T" + clock + ":00Z";

function seed() {
  const titles = [
    ["Archive yesterday’s checklist", 20],
    ["Review tomorrow’s delivery", 20],
    ["Proof the wall labels", 30],
    ["Prepare the opening recap", 25],
    ["Check the visitor map", 20],
  ];
  const tasks = titles.map(([title, estimatedMinutes]) => service.createTask({ title, estimatedMinutes, estimateUnit: "minute" }));
  for (const [targetDate, task] of [[date, tasks[0]], ["2099-07-22", tasks[1]]]) {
    service.setDailyPlan({ date: targetDate, intent: "Fixture plan", blocks: [
      { key: "existing", title: task.title, taskId: task.id, startMinute: 510, endMinute: 530 },
    ] });
  }
  service.syncCalendarBlocks({ calendarId: "fictional-gallery", events: [
    { eventId: "staff", title: "Fixture fixed staff briefing", startAt: instant("10:00"), endAt: instant("10:45") },
    { eventId: "doors", title: "Fixture fixed gallery preview", startAt: instant("15:00"), endAt: instant("15:30") },
  ] });
  service.upsertHealthLog({
    date, sleep_start: instant("00:00"), sleep_end: instant("05:40"),
    deep_sleep_min: 60, light_sleep_min: 280, notes: "FIXTURE_HEALTH_TEXT_DO_NOT_SHARE", source: "google_health",
  });
}

if (operation === "seed") {
  seed();
} else if (operation === "memory") {
  let timestamp = date + "T06:15:00Z";
  service.now = () => new Date(timestamp);
  service.recordEnergyCheckin({ level: "medium", source: "user", note: "FIXTURE_ENERGY_NOTE_DO_NOT_SHARE" });
  for (const day of ["2099-07-14", "2099-07-15", "2099-07-16", "2099-07-17", "2099-07-18"]) {
    timestamp = day + "T13:00:00Z";
    const task = service.createTask({ title: "FIXTURE_PRIOR_LABELS_" + day, estimatedMinutes: 25, estimateUnit: "minute" });
    const session = service.startSession({ taskId: task.id, mode: "pomo", plannedMinutes: 25 });
    timestamp = day + "T13:40:00Z";
    service.stopSession({ sessionId: session.id, endedAt: timestamp });
    service.updateTask({ taskId: task.id, completed: true });
  }
} else if (operation === "late-calendar") {
  const { start, end } = JSON.parse(value);
  service.syncCalendarBlocks({ calendarId: "fictional-gallery", events: [
    { eventId: "late", title: "Fixture late calendar commitment", startAt: instant(start), endAt: instant(end) },
  ] });
} else if (operation === "late-plan") {
  const original = service.getDailyPlan({ date });
  service.setDailyPlan({ date, intent: "Independent change before approval", blocks: original.plan.blocks });
} else {
  throw new Error("Unsupported fixture operation.");
}
