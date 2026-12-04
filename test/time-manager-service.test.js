const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { TimeManagerService } = require("../src/services/time-manager-service");

function createService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-time-manager-test-"));
  let now = new Date("2026-05-25T13:00:00.000Z");
  const service = new TimeManagerService({
    config: {
      timeManagerDbFile: path.join(dir, "time-manager.sqlite"),
      timeZone: "America/New_York",
    },
    now: () => now,
  });
  return {
    service,
    setNow(value) {
      now = new Date(value);
    },
    dbFile: path.join(dir, "time-manager.sqlite"),
  };
}

test("time manager initializes SQLite schema and creates tasks", () => {
  const { service, dbFile } = createService();
  const task = service.createTask({
    title: "Write proposal",
    projectName: "Cyberboss",
    estimatedPomos: 3,
  });

  assert.equal(fs.existsSync(dbFile), true);
  assert.equal(task.title, "Write proposal");
  assert.equal(task.estimatedPomos, 3);
  assert.equal(task.estimatedMinutes, 75);
  assert.equal(task.estimateUnit, "pomo");
  assert.equal(task.completedPomos, 0);
  assert.equal(task.completedMinutes, 0);
  assert.ok(task.projectId);
  assert.equal(task.project.name, "Cyberboss");
  assert.match(task.project.color, /^#[0-9a-f]{6}$/i);

  const listed = service.listTasks();
  assert.equal(listed.tasks.length, 1);
  assert.equal(listed.tasks[0].id, task.id);
});

test("time manager updates and completes tasks", () => {
  const { service } = createService();
  const task = service.createTask({ title: "Draft", estimatedPomos: 1 });
  const updated = service.updateTask({
    taskId: task.id,
    title: "Draft report",
    notes: "Keep it short",
    estimatedPomos: 2,
    estimatedMinutes: 40,
    estimateUnit: "minute",
  });
  const completed = service.completeTask({ taskId: task.id });

  assert.equal(updated.title, "Draft report");
  assert.equal(updated.notes, "Keep it short");
  assert.equal(updated.estimatedPomos, 2);
  assert.equal(updated.estimatedMinutes, 40);
  assert.equal(updated.estimateUnit, "minute");
  assert.ok(completed.completedAt);
  assert.equal(service.listTasks().tasks.length, 0);
  assert.equal(service.listTasks({ includeCompleted: true }).tasks.length, 1);
});

test("time manager stores Pomodoro settings and lists projects", () => {
  const { service } = createService();
  service.createTask({ title: "Read", projectName: "Study" });
  const settings = service.updateSettings({
    pomodoroMinutes: 30,
    shortBreakMinutes: 6,
    longBreakMinutes: 20,
    autoStartBreaks: true,
    autoStartPomodoros: true,
    longBreakInterval: 3,
  });
  const session = service.startSession({ mode: "pomo" });

  assert.equal(settings.pomodoroMinutes, 30);
  assert.equal(settings.shortBreakMinutes, 6);
  assert.equal(settings.longBreakInterval, 3);
  assert.equal(settings.autoStartBreaks, true);
  assert.equal(service.listProjects().projects[0].name, "Study");
  assert.equal(session.plannedMinutes, 30);
});

test("explicit project creation is idempotent", () => {
  const { service } = createService();
  const first = service.createProject({ name: "Gallery handout" });
  const second = service.createProject({ name: "Gallery handout" });
  assert.equal(first.id, second.id);
  assert.equal(service.listProjects().projects.length, 1);
});

test("projects can be archived and restored without deleting tasks", () => {
  const { service } = createService();
  const project = service.createProject({ name: "Gallery handout" });
  const task = service.createTask({ title: "Send draft", projectId: project.id });
  assert.ok(service.archiveProject({ projectId: project.id }).archivedAt);
  assert.equal(service.listProjects().projects.length, 0);
  assert.equal(service.listTasks().tasks[0].id, task.id);
  assert.equal(service.archiveProject({ projectId: project.id, archived: false }).archivedAt, null);
  assert.equal(service.listProjects().projects[0].id, project.id);
});

test("time manager keeps completed tasks visible when requested and can hide or delete tasks", () => {
  const { service } = createService();
  const task = service.createTask({ title: "Polish UI" });
  service.completeTask({ taskId: task.id });

  assert.equal(service.listTasks().tasks.length, 0);
  assert.equal(service.listTasks({ includeCompleted: true }).tasks.length, 1);

  const hidden = service.hideTask({ taskId: task.id });
  assert.ok(hidden.hiddenAt);
  assert.equal(service.listTasks({ includeCompleted: true }).tasks.length, 0);
  assert.equal(service.listTasks({ includeCompleted: true, includeHidden: true }).tasks.length, 1);

  const deleted = service.deleteTask({ taskId: task.id });
  assert.ok(deleted.deletedAt);
  assert.equal(service.listTasks({ includeCompleted: true, includeHidden: true }).tasks.length, 0);
});

test("time manager starts and stops one active timer session", () => {
  const { service, setNow } = createService();
  const task = service.createTask({ title: "Deep work" });
  const started = service.startSession({
    mode: "pomo",
    taskId: task.id,
    plannedMinutes: 25,
  });

  assert.equal(started.mode, "pomo");
  assert.equal(started.active, true);
  assert.equal(service.getStatus().state, "running");

  setNow("2026-05-25T13:25:00.000Z");
  const stopped = service.stopSession();
  const taskAfterSession = service.listTasks().tasks.find((item) => item.id === task.id);
  assert.equal(stopped.active, false);
  assert.equal(stopped.actualSeconds, 1500);
  assert.equal(taskAfterSession.completedPomos, 1);
  assert.equal(taskAfterSession.completedMinutes, 25);
  assert.equal(service.getStatus().state, "idle");
});

test("time manager auto-stops the active session when a new one starts", () => {
  const { service, setNow } = createService();
  const taskA = service.createTask({ title: "Task A" });
  const taskB = service.createTask({ title: "Task B" });
  const first = service.startSession({ mode: "pomo", taskId: taskA.id, plannedMinutes: 25 });

  setNow("2026-05-25T13:10:00.000Z");
  const second = service.startSession({ mode: "pomo", taskId: taskB.id, plannedMinutes: 25 });

  assert.equal(second.autoStoppedSessionId, first.id);
  assert.equal(second.active, true);
  assert.equal(second.taskId, taskB.id);
  assert.equal(service.getStatus().active.id, second.id);

  const stoppedFirst = service.buildSessionResult(service.store.getSession(first.id));
  assert.equal(stoppedFirst.active, false);
  assert.equal(stoppedFirst.actualSeconds, 600);
});

test("time manager soft-deletes stopped timer records from timelines and task stats", () => {
  const { service, setNow } = createService();
  const task = service.createTask({ title: "Accidental pomo", estimatedPomos: 2 });
  const session = service.startSession({ mode: "pomo", taskId: task.id, plannedMinutes: 25 });
  setNow("2026-05-25T13:25:00.000Z");
  service.stopSession();

  assert.equal(service.getTodayTimeline().actual.length, 1);
  assert.equal(service.listTasks().tasks[0].completedPomos, 1);
  const deleted = service.deleteSession({ sessionId: session.id });

  assert.ok(deleted.deletedAt);
  assert.equal(service.getTodayTimeline().actual.length, 0);
  assert.equal(service.listTasks().tasks[0].completedPomos, 0);
  assert.ok(service.store.getSession(session.id).deleted_at);
});

test("time manager refuses to delete a running timer record", () => {
  const { service } = createService();
  const session = service.startSession({ mode: "pomo", plannedMinutes: 25 });
  assert.throws(
    () => service.deleteSession({ sessionId: session.id }),
    /stop the timer/i,
  );
});

test("time manager pauses and resumes an active timer session", () => {
  const { service, setNow } = createService();
  const task = service.createTask({ title: "Paused work" });
  service.startSession({
    mode: "pomo",
    taskId: task.id,
    plannedMinutes: 25,
  });

  setNow("2026-05-25T13:10:00.000Z");
  const paused = service.pauseSession();
  assert.ok(paused.pausedAt);
  assert.equal(service.getStatus().state, "paused");
  assert.equal(service.getStatus().active.elapsedSeconds, 600);
  assert.equal(service.getStatus().active.remainingSeconds, 900);

  setNow("2026-05-25T13:20:00.000Z");
  assert.equal(service.getStatus().active.elapsedSeconds, 600);
  assert.equal(service.getStatus().active.remainingSeconds, 900);

  const resumed = service.resumeSession();
  assert.equal(resumed.pausedAt, null);
  assert.equal(resumed.pausedSeconds, 600);
  assert.equal(service.getStatus().state, "running");

  setNow("2026-05-25T13:35:00.000Z");
  const stopped = service.stopSession();
  const taskAfterSession = service.listTasks().tasks.find((item) => item.id === task.id);
  assert.equal(stopped.actualSeconds, 1500);
  assert.equal(stopped.pausedSeconds, 600);
  assert.equal(taskAfterSession.completedMinutes, 25);
  assert.equal(taskAfterSession.completedPomos, 1);
});

test("server expiry stops a pomo at its planned end and starts the configured break", () => {
  const { service, setNow } = createService();
  const task = service.createTask({ title: "Background focus", estimatedPomos: 3 });
  service.updateSettings({
    autoStartBreaks: true,
    shortBreakMinutes: 7,
    longBreakInterval: 4,
  });
  const started = service.startSession({
    mode: "pomo",
    taskId: task.id,
    plannedMinutes: 25,
  });

  setNow("2026-05-25T13:27:30.000Z");
  const result = service.advanceElapsedSession();

  assert.equal(result.transitioned, true);
  assert.equal(result.stopped.id, started.id);
  assert.equal(result.stopped.endAt, "2026-05-25T13:25:00.000Z");
  assert.equal(result.stopped.actualSeconds, 1500);
  assert.equal(result.started.mode, "short_break");
  assert.equal(result.started.plannedMinutes, 7);
  assert.equal(result.started.taskId, task.id);
  assert.equal(service.getStatus().active.id, result.started.id);

  const repeated = service.advanceElapsedSession();
  assert.equal(repeated.transitioned, false);
  assert.equal(service.getStatus().active.id, result.started.id);
});

test("server expiry leaves paused pomos and unbounded stopwatches untouched", () => {
  const { service, setNow } = createService();
  service.startSession({ mode: "pomo", plannedMinutes: 25 });
  setNow("2026-05-25T13:10:00.000Z");
  service.pauseSession();
  setNow("2026-05-25T14:00:00.000Z");
  assert.equal(service.advanceElapsedSession().transitioned, false);
  assert.equal(service.getStatus().state, "paused");

  service.stopSession();
  service.startSession({ mode: "stopwatch", plannedMinutes: 0 });
  setNow("2026-05-25T18:00:00.000Z");
  assert.equal(service.advanceElapsedSession().transitioned, false);
  assert.equal(service.getStatus().active.mode, "stopwatch");
});

test("server expiry auto-checks a finished task and resumes the next open task after break", () => {
  const { service, setNow } = createService();
  const first = service.createTask({ title: "One pomo task", estimatedPomos: 1, sortOrder: 1 });
  const next = service.createTask({ title: "Next task", estimatedPomos: 2, sortOrder: 2 });
  service.updateSettings({
    autoStartBreaks: true,
    autoStartPomodoros: true,
    autoCheckTasks: true,
    shortBreakMinutes: 5,
  });
  service.startSession({ mode: "pomo", taskId: first.id, plannedMinutes: 25 });

  setNow("2026-05-25T13:25:00.000Z");
  const focusResult = service.advanceElapsedSession();
  assert.equal(focusResult.completedTask.id, first.id);
  assert.ok(focusResult.completedTask.completedAt);
  assert.equal(focusResult.started.mode, "short_break");

  setNow("2026-05-25T13:30:00.000Z");
  const breakResult = service.advanceElapsedSession();
  assert.equal(breakResult.transitioned, true);
  assert.equal(breakResult.started.mode, "pomo");
  assert.equal(breakResult.started.taskId, next.id);
});

test("time manager returns today's actual timeline including drift", () => {
  const { service, setNow } = createService();
  const task = service.createTask({ title: "Build MVP" });
  service.startSession({ mode: "pomo", taskId: task.id, plannedMinutes: 25 });
  setNow("2026-05-25T13:20:00.000Z");
  service.stopSession();
  setNow("2026-05-25T13:30:00.000Z");
  service.startSession({ mode: "drift", note: "Scrolling", plannedMinutes: 0 });

  const timeline = service.getTodayTimeline({ date: "2026-05-25" });
  assert.equal(timeline.date, "2026-05-25");
  assert.equal(timeline.actual.length, 2);
  assert.equal(timeline.actual[0].task.title, "Build MVP");
  assert.equal(timeline.actual[1].mode, "drift");
  assert.equal(timeline.active.mode, "drift");
});

test("time manager supports subtasks and prevents parent cycles", () => {
  const { service } = createService();
  const parent = service.createTask({ title: "Cardboard display" });
  const child = service.createTask({
    title: "Write current-state artifact",
    parentTaskId: parent.id,
    estimatedMinutes: 25,
  });

  const tasks = service.listTasks({ includeCompleted: true }).tasks;
  assert.equal(tasks.find((task) => task.id === child.id).parentTaskId, parent.id);
  assert.equal(tasks.find((task) => task.id === parent.id).childCount, 1);
  assert.equal(tasks.find((task) => task.id === parent.id).completedChildCount, 0);

  assert.throws(
    () => service.updateTask({ taskId: parent.id, parentTaskId: child.id }),
    /cycle/i,
  );
  service.completeTask({ taskId: child.id });
  const completedParent = service.listTasks({ includeCompleted: true }).tasks
    .find((task) => task.id === parent.id);
  assert.equal(completedParent.completedChildCount, 1);
});

test("parent estimates and logged time roll up from executable descendants", () => {
  const { service, setNow } = createService();
  const parent = service.createTask({ title: "Deliver report", estimatedMinutes: 220, estimatedPomos: 9 });
  const section = service.createTask({ title: "Methods section", parentTaskId: parent.id, estimatedMinutes: 100, estimatedPomos: 4 });
  const first = service.createTask({ title: "Draft methods", parentTaskId: section.id, estimatedMinutes: 40, estimatedPomos: 2 });
  const second = service.createTask({ title: "Edit methods", parentTaskId: section.id, estimatedMinutes: 30, estimatedPomos: 1 });
  const final = service.createTask({ title: "Send report", parentTaskId: parent.id, estimatedMinutes: 10, estimatedPomos: 1 });
  service.startSession({ mode: "pomo", taskId: first.id, plannedMinutes: 25 });
  setNow("2026-05-25T13:25:00.000Z");
  service.stopSession();

  const tasks = service.listTasks().tasks;
  const result = tasks.find((task) => task.id === parent.id);
  assert.equal(result.estimatedMinutes, 80);
  assert.equal(result.estimatedPomos, 4);
  assert.equal(result.completedMinutes, 25);
  assert.equal(result.completedPomos, 1);
  assert.equal(tasks.find((task) => task.id === section.id).estimatedMinutes, 70);
  assert.equal(tasks.find((task) => task.id === section.id).completedMinutes, 25);
  assert.equal(tasks.find((task) => task.id === second.id).estimatedMinutes, 30);
  assert.equal(tasks.find((task) => task.id === final.id).estimatedMinutes, 10);
  assert.throws(() => service.startSession({ mode: "pomo", taskId: parent.id }), /leaf task/i);
  assert.throws(() => service.setDailyPlan({ date: "2026-05-25", blocks: [{ taskId: parent.id, title: "Report", startMinute: 600, endMinute: 625 }] }), /leaf tasks/i);
  assert.equal(service.resolveNextFocusTaskId(parent.id), first.id);
});

test("parent completion requires all descendants and explicit deliverable closure", () => {
  const { service } = createService();
  const parent = service.createTask({ title: "Deliver report" });
  const child = service.createTask({ title: "Draft", parentTaskId: parent.id });
  assert.throws(() => service.completeTask({ taskId: parent.id }), /complete all child tasks/i);
  service.completeTask({ taskId: child.id });
  assert.equal(service.listTasks().tasks.find((task) => task.id === parent.id).completedAt, null);
  service.completeTask({ taskId: parent.id });
  assert.ok(service.listTasks({ includeCompleted: true }).tasks.find((task) => task.id === parent.id).completedAt);
  service.updateTask({ taskId: child.id, completed: false });
  assert.equal(service.listTasks().tasks.find((task) => task.id === parent.id).completedAt, null);
  service.completeTask({ taskId: child.id });
  service.completeTask({ taskId: parent.id });
  service.createTask({ title: "Final signoff", parentTaskId: parent.id });
  assert.equal(service.listTasks().tasks.find((task) => task.id === parent.id).completedAt, null);
});

test("time manager records subjective energy and returns the latest check-in", () => {
  const { service, setNow } = createService();
  service.recordEnergyCheckin({ level: "low", note: "poor sleep" });
  setNow("2026-05-25T15:00:00.000Z");
  const latest = service.recordEnergyCheckin({ level: "high", note: "after lunch walk" });

  assert.equal(latest.level, "high");
  assert.equal(service.getLatestEnergyCheckin().note, "after lunch walk");
  assert.deepEqual(
    service.listEnergyCheckins({ limit: 2 }).map((item) => item.level),
    ["high", "low"],
  );
});

test("calendar sync is idempotent by calendar and event id", () => {
  const { service } = createService();
  const first = service.syncCalendarBlocks({
    calendarId: "primary",
    events: [{
      eventId: "event-1",
      title: "Fixture team sync",
      startAt: "2026-05-25T17:00:00.000Z",
      endAt: "2026-05-25T18:00:00.000Z",
    }],
  });
  const second = service.syncCalendarBlocks({
    calendarId: "primary",
    events: [{
      eventId: "event-1",
      title: "Fixture team sync, moved",
      startAt: "2026-05-25T18:00:00.000Z",
      endAt: "2026-05-25T19:00:00.000Z",
    }],
  });

  assert.equal(first.synced, 1);
  assert.equal(second.synced, 1);
  const blocks = service.listFixedBlocks({ date: "2026-05-25" });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].title, "Fixture team sync, moved");
  assert.equal(blocks[0].sourceEventId, "event-1");
});
