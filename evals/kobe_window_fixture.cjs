// Create an isolated, wholly fictional Kobe day using the real Time Manager.
const path = require("node:path");
const { TimeManagerService } = require("../src/services/time-manager-service");

const [operation, file, interval] = process.argv.slice(2);
const date = "2026-12-04";
const instant = (clock, day = date) => day + "T" + clock + ":00Z";
let at = instant("12:10");
const service = new TimeManagerService({
  config: { timeManagerDbFile: path.resolve(file), timeZone: "UTC" },
  now: () => new Date(at),
});

function seed() {
  const entries = [
    ["morning-seeds", "Sort the sunflower seeds", 525, 550],
    ["running-wheel", "Tune the squeaky wheel", 720, 755],
    ["selected-tunnel", "Inspect the cardboard tunnel", 780, 805],
    ["selected-snacks", "Pack snacks for the burrow", 815, 835],
    ["unrelated-nesting", "Count the nesting scraps", 860, 880],
    ["outside-club", "Evening wheel club", 1090, 1110],
  ];
  const tasks = new Map();
  for (const [key, title, start, end] of entries) {
    tasks.set(key, service.createTask({ title, estimatedMinutes: end - start, estimateUnit: "minute" }));
  }
  service.setDailyPlan({
    date, intent: "Kobe’s opening burrow day",
    blocks: entries.map(([key, title, startMinute, endMinute]) => ({
      key, title, kind: "focus", note: "Fictional Kobe fixture: " + key, startMinute, endMinute,
      taskId: tasks.get(key).id,
    })),
  });

  const tomorrow = "2026-12-05";
  const unrelated = service.createTask({ title: "Polish tomorrow’s seed scoop", estimatedMinutes: 20 });
  service.setDailyPlan({ date: tomorrow, intent: "Separate, unrelated day", blocks: [
    { key: "next-day", title: unrelated.title, taskId: unrelated.id, startMinute: 540, endMinute: 560 },
  ] });

  service.syncCalendarBlocks({ calendarId: "fictional-burrow-calendar", events: [
    { eventId: "council", title: "Burrow council", startAt: instant("15:00"), endAt: instant("15:25") },
    { eventId: "refill", title: "Water bottle refill", startAt: instant("16:30"), endAt: instant("16:45") },
  ] });

  at = instant("08:45");
  const sorted = service.startSession({ mode: "pomo", taskId: tasks.get("morning-seeds").id, plannedMinutes: 25 });
  at = instant("09:10");
  service.stopSession({ sessionId: sorted.id, endedAt: at });
  service.updateTask({ taskId: tasks.get("morning-seeds").id, completed: true });
  at = instant("12:00");
  service.startSession({ mode: "pomo", taskId: tasks.get("running-wheel").id, plannedMinutes: 35 });
}

if (operation === "seed") {
  seed();
} else if (operation === "late") {
  const { start, end } = JSON.parse(interval);
  service.syncCalendarBlocks({ calendarId: "fictional-burrow-calendar", events: [
    { eventId: "seed-cart", title: "The seed cart arrives", startAt: instant(start), endAt: instant(end) },
  ] });
} else if (operation === "new-timer") {
  const { end } = JSON.parse(interval);
  const [hour, minute] = end.split(":").map(Number);
  const length = hour * 60 + minute - (12 * 60 + 10) + 20;
  const next = service.listTasks().tasks.find(({ title }) => title === "Count the nesting scraps");
  service.startSession({ mode: "pomo", taskId: next.id, plannedMinutes: length, startedAt: at });
} else {
  throw new Error("Use seed, late or new-timer with an isolated fixture database.");
}
service.store.db.close();
