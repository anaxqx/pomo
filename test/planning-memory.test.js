const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TimeManagerService } = require("../src/services/time-manager-service");
const { buildPlanningMemory } = require("../src/services/planning-memory");

function createHarness(t, at = "2099-07-31T05:00:00.000Z") {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pomo-planning-memory-"));
  const now = () => new Date(at);
  const config = {
    timeZone: "America/New_York",
    timeManagerDbFile: path.join(folder, "time-manager.sqlite"),
  };
  const timeManager = new TimeManagerService({ config, now });
  const db = timeManager.store.db;
  t.after(() => {
    db.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const addSession = db.prepare(`
    INSERT INTO timer_sessions
      (id, task_id, mode, start_at, end_at, paused_seconds, active, deleted_at, created_at, updated_at, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'private session notes')
  `);
  let sessionCount = 0;
  return {
    timeManager,
    db,
    task({ estimate = 30, parentTaskId, completedAt = "2099-07-29T23:00:00.000Z" } = {}) {
      const { id } = timeManager.createTask({ title: "Private task title", estimatedMinutes: estimate, parentTaskId });
      db.prepare("UPDATE tasks SET completed_at = ? WHERE id = ?").run(completedAt, id);
      return id;
    },
    session({
      taskId = null, start = "2099-07-15T13:00:00Z", minutes = 30, paused = 0,
      mode = "pomo", deleted = false, active = false,
    } = {}) {
      const startedAt = new Date(start).toISOString();
      const endedAt = active ? null : new Date(Date.parse(start) + minutes * 60_000).toISOString();
      addSession.run(String(++sessionCount), taskId, mode, startedAt, endedAt, paused,
        Number(active), deleted ? at : null, startedAt, startedAt);
    },
  };
}

test("learns a robust estimate ratio only from enough recently completed leaf tasks with logged focus", (t) => {
  const { timeManager, db, task, session } = createHarness(t);
  const first = task();
  session({ taskId: first, start: "2099-06-27T13:00:00Z", minutes: 15 });
  session({ taskId: first, minutes: 30, paused: 900 });
  session({ taskId: first, minutes: 99, deleted: true });
  session({ taskId: first, minutes: 120, mode: "admin" });
  session({ taskId: first, start: "2099-07-30T13:00:00Z", minutes: 120 });
  session({ taskId: first, active: true });
  session({ taskId: task({ estimate: 20 }), minutes: 30 });
  session({ taskId: task({ estimate: 30 }), minutes: 45 });
  session({ taskId: task({ estimate: 40 }), minutes: 65, paused: 300 });
  assert.deepEqual(buildPlanningMemory({ timeManager }).estimates, {
    sampleCount: 4, usable: false, medianEstimatedMinutes: null, medianObservedMinutes: null, observedToEstimatedRatio: null,
  });

  session({ taskId: task({ estimate: 10 }), minutes: 100 });
  const parent = task();
  const child = task({ parentTaskId: parent, completedAt: null });
  assert.equal(db.prepare("SELECT parent_task_id FROM tasks WHERE id = ?").get(child).parent_task_id, parent);
  session({ taskId: parent, minutes: 80 });
  session({ taskId: child, minutes: 80 });
  session({ taskId: task({ completedAt: "2099-07-01T04:59:59.999Z" }) });
  session({ taskId: task({ completedAt: "2099-08-01T00:00:00.000Z" }) });
  session({ taskId: task({ estimate: 0 }) });
  session({ taskId: task(), paused: 1800 });
  task();
  const before = db.prepare("SELECT total_changes() AS changes").get().changes;
  const memory = buildPlanningMemory({ timeManager });
  assert.equal(db.prepare("SELECT total_changes() AS changes").get().changes, before);
  assert.deepEqual(memory.estimates, {
    sampleCount: 5, usable: true, medianEstimatedMinutes: 30, medianObservedMinutes: 45, observedToEstimatedRatio: 1.5,
  });
  assert.doesNotMatch(JSON.stringify(memory), /private/i);
});

test("counts recurring local focus starts by distinct dates and handles overnight windows", (t) => {
  const { timeManager, session } = createHarness(t);
  for (const day of [4, 5, 6]) {
    session({ start: `2099-07-0${day}T10:00:00Z` }); // 06:00 local
    session({ start: `2099-07-0${day}T03:55:00Z` }); // 23:55 previous local date
  }
  for (const hour of [16, 17, 18, 19]) session({ start: `2099-07-05T${hour}:00:00Z` });
  session({ start: "2099-07-08T13:00:00Z", minutes: 2, paused: 90 });
  session({ start: "2099-07-09T13:00:00Z", deleted: true });
  session({ start: "2099-07-10T13:00:00Z", mode: "short_break" });
  session({ start: "2099-07-31T04:55:00Z" }); // Ends after the analysis instant

  assert.deepEqual(buildPlanningMemory({ timeManager }).focus, {
    sessionCount: 10,
    dayCount: 4,
    windows: [
      { startHour: 6, endHour: 12, sessionCount: 3, dayCount: 3 },
      { startHour: 22, endHour: 6, sessionCount: 3, dayCount: 3 },
    ],
  });
});

test("uses a fresh subjective report across midnight and keeps wellness data outside the memory", (t) => {
  const { timeManager } = createHarness(t);
  timeManager.recordEnergyCheckin({ level: "medium", recordedAt: "2099-07-30T22:59:59.999Z" });
  timeManager.recordEnergyCheckin({ level: "high", source: "wearable", recordedAt: "2099-07-31T04:45:00Z" });
  timeManager.recordEnergyCheckin({ level: "high", recordedAt: "2099-07-31T05:00:00.001Z" });
  timeManager.upsertHealthLog({ date: "2099-07-31", hrv: 50, rhr: 63 });
  assert.equal(buildPlanningMemory({ timeManager }).selfReportedEnergy, null);

  timeManager.recordEnergyCheckin({ level: "low", note: "private energy note", recordedAt: "2099-07-31T03:00:00Z" });
  const memory = buildPlanningMemory({ timeManager });
  assert.deepEqual(memory.selfReportedEnergy, { level: "low", checkedAt: "2099-07-31T03:00:00.000Z" });
  assert.doesNotMatch(JSON.stringify(memory), /private|wearable|hrv|rhr/i);
});

test("uses the newest manual energy report from the dashboard or user", (t) => {
  const { timeManager } = createHarness(t);
  timeManager.recordEnergyCheckin({ level: "low", recordedAt: "2099-07-31T04:00:00Z" });
  timeManager.recordEnergyCheckin({
    level: "high", source: "time_manager_ui", note: "private dashboard note", recordedAt: "2099-07-31T04:30:00Z",
  });
  timeManager.recordEnergyCheckin({ level: "low", source: "wearable", recordedAt: "2099-07-31T04:45:00Z" });
  assert.deepEqual(buildPlanningMemory({ timeManager }).selfReportedEnergy, {
    level: "high", checkedAt: "2099-07-31T04:30:00.000Z",
  });

  timeManager.recordEnergyCheckin({ level: "medium", recordedAt: "2099-07-31T04:50:00Z" });
  assert.deepEqual(buildPlanningMemory({ timeManager }).selfReportedEnergy, {
    level: "medium", checkedAt: "2099-07-31T04:50:00.000Z",
  });
});
