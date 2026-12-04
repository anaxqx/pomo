const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { TimeManagerService, TimeManagerStore } = require("../src/services/time-manager-service");
const { run: runPatternsRecompute } = require("../src/jobs/patterns-recompute");
const { run: runGoalsSync, setGoalCompletion, setGoalMilestoneCompletion } = require("../src/jobs/goals-sync");
const { run: runWeeklyRollup, isoWeekBounds } = require("../src/jobs/weekly-rollup");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-p1-test-"));
}

function makeConfig(dir, extras = {}) {
  return {
    timeManagerDbFile: path.join(dir, "time-manager.sqlite"),
    timeZone: "America/New_York",
    workspaceRoot: dir,
    ...extras,
  };
}

function createService(dir, extras = {}) {
  const config = makeConfig(dir, extras);
  return new TimeManagerService({ config });
}

function insertSession(store, { id, mode, startAt, endAt, taskId = null, pausedSeconds = 0 }) {
  store.db.prepare(`
    INSERT INTO timer_sessions (id, task_id, project_id, mode, start_at, end_at, planned_minutes, note, active, paused_at, paused_seconds, created_at, updated_at)
    VALUES (?, ?, NULL, ?, ?, ?, 25, '', 0, NULL, ?, ?, ?)
  `).run(id, taskId, mode, startAt, endAt, pausedSeconds, startAt, startAt);
}

// ---------------------------------------------------------------------------
// 1. Patterns recompute — peak_hour
// ---------------------------------------------------------------------------

test("patterns recompute: peak_hour identifies top focus hour", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  const service = createService(dir);

  // Insert 5 pomo sessions all starting at 09:00 ET = 13:00 UTC (ET is UTC-4 in May)
  for (let i = 0; i < 5; i += 1) {
    insertSession(service.store, {
      id: crypto.randomUUID(),
      mode: "pomo",
      startAt: `2026-05-01T13:0${i}:00.000Z`, // 09:0X ET
      endAt: `2026-05-01T13:2${i}:00.000Z`,
    });
  }

  // Insert 1 drift session at hour 15
  insertSession(service.store, {
    id: crypto.randomUUID(),
    mode: "drift",
    startAt: "2026-05-01T19:00:00.000Z",  // 15:00 ET
    endAt: "2026-05-01T19:10:00.000Z",
  });

  const report = await runPatternsRecompute(config, { now: new Date("2026-05-25T16:00:00.000Z") });

  assert.ok(report.patterns.peak_hour, "peak_hour pattern should exist");
  assert.ok(Array.isArray(report.patterns.peak_hour.top), "top should be an array");
  assert.ok(report.patterns.peak_hour.top.includes(9), `top should include hour 9, got ${JSON.stringify(report.patterns.peak_hour.top)}`);

  // Verify stored in DB
  const stored = service.store.db.prepare("SELECT * FROM patterns WHERE kind = 'peak_hour'").get();
  assert.ok(stored, "peak_hour should be in patterns table");
  const payload = JSON.parse(stored.payload_json);
  assert.ok(payload.top.includes(9), "Stored peak_hour.top should include 9");
});

// ---------------------------------------------------------------------------
// 2. Patterns recompute — overestimate_ratio
// ---------------------------------------------------------------------------

test("patterns recompute: overestimate_ratio > 1.5 when actual >> estimated", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  const service = createService(dir);

  // Create 3 tasks with estimatedMinutes=25
  const taskIds = [];
  for (let i = 0; i < 3; i += 1) {
    const task = service.createTask({
      title: `fixture layout task ${i}`,
      estimatedMinutes: 25,
    });
    taskIds.push(task.id);
    // Complete the task so it counts
    service.store.db.prepare(`
      UPDATE tasks SET completed_at = ? WHERE id = ?
    `).run("2026-05-10T14:00:00.000Z", task.id);
  }

  // Insert sessions: actual ~50 min per task (3000s = 50min >> 25min estimated)
  for (const taskId of taskIds) {
    insertSession(service.store, {
      id: crypto.randomUUID(),
      mode: "pomo",
      startAt: "2026-05-10T13:00:00.000Z",
      endAt: "2026-05-10T13:50:00.000Z",  // 50 min
      taskId,
    });
  }

  const report = await runPatternsRecompute(config, { now: new Date("2026-05-25T16:00:00.000Z") });
  const ratio = report.patterns.overestimate_ratio;

  assert.ok(ratio, "overestimate_ratio should exist");
  assert.ok(ratio.taskCount >= 3, `Should have at least 3 tasks, got ${ratio.taskCount}`);
  assert.ok(ratio.globalRatio > 1.5, `globalRatio should be > 1.5, got ${ratio.globalRatio}`);
});

// ---------------------------------------------------------------------------
// 3. Goals sync — parse headings and checkboxes
// ---------------------------------------------------------------------------

test("goals sync: parses headings and checkboxes from Goals/*.md", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);

  // Create Goals directory with a test file
  const goalsDir = path.join(dir, "Goals");
  fs.mkdirSync(goalsDir, { recursive: true });

  fs.writeFileSync(path.join(goalsDir, "test-goals.md"), `
# 3-Year Vision

Prepare a fictional shop opening.

## 2026 Year Goal

Finish two sample signs.

- [x] Paint sign 1
- [x] Paint sign 2
- [ ] Paint sign 3

### Monthly Goal: 2026-05

Assemble the display stand.

- [x] Cut cardboard
- [ ] Revise methods
`.trim());

  const report = await runGoalsSync(config);

  assert.ok(report.upsertedGoals > 0, `Should have upserted goals, got ${report.upsertedGoals}`);

  const service = createService(dir);
  const goals = service.store.db.prepare("SELECT * FROM goals_mirror ORDER BY last_synced_at").all();

  assert.ok(goals.length >= 3, `Should have at least 3 goals, got ${goals.length}`);

  const threeYear = goals.find((g) => g.level === "three_year");
  assert.ok(threeYear, "Should have a three_year level goal");

  const yearly = goals.find((g) => g.level === "yearly");
  assert.ok(yearly, "Should have a yearly level goal");
  // 2/3 checkboxes checked → progress = 0.67
  assert.ok(yearly.progress !== null, "Yearly goal should have progress");
  assert.ok(yearly.progress > 0.5, `Yearly progress should be > 0.5, got ${yearly.progress}`);

  const monthly = goals.find((g) => g.level === "monthly");
  assert.ok(monthly, "Should have a monthly level goal");
  // 1/2 checkboxes → progress = 0.5
  assert.ok(monthly.progress !== null && monthly.progress > 0, "Monthly progress should be > 0");
});

test("goals sync: heading and milestone checkboxes are stable and can be completed", async () => {
  const dir = makeTempDir();
  const goalsDir = path.join(dir, "Goals");
  const config = makeConfig(dir, { goalsDir });
  const goalFile = path.join(goalsDir, "current.md");
  fs.mkdirSync(goalsDir, { recursive: true });
  fs.writeFileSync(goalFile, "# [ ] 3-Year Vision\n\n## [ ] 2026 Year Goal\n\n- [ ] Send TA email\n");

  await runGoalsSync(config);
  const service = createService(dir, { goalsDir });
  const before = service.store.db.prepare(
    "SELECT * FROM goals_mirror WHERE title = '2026 Year Goal'",
  ).get();
  assert.ok(before);
  assert.equal(before.status, "active");
  const beforeGoal = service.listGoals({ status: "" }).find((goal) => goal.id === before.id);
  assert.equal(beforeGoal.milestones.length, 1);
  assert.equal(beforeGoal.milestones[0].text, "Send TA email");

  const milestoneUpdated = await setGoalMilestoneCompletion(config, {
    goalId: before.id,
    milestoneId: beforeGoal.milestones[0].id,
    completed: true,
  });
  assert.equal(milestoneUpdated.milestones[0].completed, true);
  assert.match(fs.readFileSync(goalFile, "utf8"), /- \[x\] Send TA email/);

  const completed = await setGoalCompletion(config, { goalId: before.id, completed: true });
  assert.equal(completed.id, before.id);
  assert.equal(completed.status, "completed");
  assert.match(fs.readFileSync(goalFile, "utf8"), /## \[x\] 2026 Year Goal/);
});

// ---------------------------------------------------------------------------
// 4. Weekly rollup — aggregates daily summaries
// ---------------------------------------------------------------------------

test("weekly rollup: aggregates 7 daily_summaries correctly", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  const service = createService(dir);

  // Insert daily_summaries for 2026-W21: May 18-24
  const { weekStart, weekEnd } = isoWeekBounds("2026-W21");
  // Build days array by string arithmetic to avoid timezone issues
  const days = [];
  let cursorMs = Date.parse(weekStart + "T12:00:00.000Z"); // noon UTC to avoid DST edge
  const endMs = Date.parse(weekEnd + "T12:00:00.000Z");
  while (cursorMs <= endMs) {
    const d = new Date(cursorMs);
    days.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`);
    cursorMs += 24 * 60 * 60 * 1000;
  }

  assert.equal(days.length, 7, `Should have 7 days, got ${days.length}: ${JSON.stringify(days)}`);

  for (let i = 0; i < days.length; i += 1) {
    service.store.upsertDailySummary({
      date: days[i],
      focusMinutes: 60 + i * 10,  // varies per day
      driftMinutes: 10,
      adminMinutes: 5,
      mealMinutes: 30,
      breakMinutes: 15,
      pomosCompleted: 2,
      tasksCompleted: 1,
      tasksPlanned: 3,
      plannedMinutes: 120,
      focusRatio: 0.7,
      peakHour: 9,
      adherenceScore: 0.8,
      narrative: "",
      rolledUpAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  const report = await runWeeklyRollup(config, { isoWeek: "2026-W21" });

  assert.equal(report.isoWeek, "2026-W21");
  // Total focus: 60+70+80+90+100+110+120 = 630
  assert.ok(report.totalFocusMinutes >= 600, `totalFocusMinutes should be >= 600, got ${report.totalFocusMinutes}`);
  // Total pomos: 2 * 7 = 14
  assert.equal(report.totalPomos, 14);
  assert.ok(report.avgFocusRatio > 0, "avgFocusRatio should be > 0");
  assert.ok(report.bestDayDate, "bestDayDate should be set");

  // Verify upserted into DB
  const stored = service.store.db.prepare("SELECT * FROM weekly_summaries WHERE iso_week = '2026-W21'").get();
  assert.ok(stored, "weekly_summaries row should exist");
  assert.ok(stored.total_focus_minutes >= 600, "Stored total_focus_minutes should be >= 600");
});

// ---------------------------------------------------------------------------
// 5. Recommender scoring — urgent task ranks above low-priority
// ---------------------------------------------------------------------------

test("recommender: urgent task with close deadline scores higher than low-priority task", () => {
  const dir = makeTempDir();
  const service = createService(dir);
  const now = new Date("2026-05-25T14:00:00.000Z");

  // Task 1: low priority, no deadline
  const lowTask = service.createTask({
    title: "Low priority thing",
    estimatedMinutes: 25,
    priority: 0,
  });

  // Task 2: high priority, deadline in 2 days
  const urgentTask = service.createTask({
    title: "Urgent presentation",
    estimatedMinutes: 25,
    priority: 3,
    deadline: "2026-05-27T00:00:00.000Z",
  });

  // Task 3: medium priority, no deadline
  const medTask = service.createTask({
    title: "Medium task",
    estimatedMinutes: 25,
    priority: 1,
  });

  const result = service.recommendCandidates({ now, limit: 5 });

  assert.ok(result.candidates.length >= 2, `Should have at least 2 candidates, got ${result.candidates.length}`);

  const urgentCandidate = result.candidates.find((c) => c.taskId === urgentTask.id);
  const lowCandidate = result.candidates.find((c) => c.taskId === lowTask.id);

  assert.ok(urgentCandidate, "Urgent task should appear in candidates");
  assert.ok(lowCandidate, "Low task should appear in candidates");
  assert.ok(
    urgentCandidate.score > lowCandidate.score,
    `Urgent task (score=${urgentCandidate.score}) should score higher than low task (score=${lowCandidate.score})`
  );
  assert.ok(urgentCandidate.reasons.some((r) => r.includes("deadline")), "Urgent task should mention deadline in reasons");
});

test("recommender offers only due leaf tasks, not their parent", () => {
  const service = createService(makeTempDir());
  const now = new Date("2026-05-25T14:00:00.000Z");
  const parent = service.createTask({ title: "Report", estimatedMinutes: 220 });
  const due = service.createTask({ title: "Draft", parentTaskId: parent.id, estimatedMinutes: 25 });
  const parked = service.createTask({ title: "Polish", parentTaskId: parent.id, estimatedMinutes: 25, defer_until: "2026-05-26" });
  const ids = service.recommendCandidates({ now }).candidates.map((candidate) => candidate.taskId);
  assert.deepEqual(ids, [due.id]);
  assert.ok(!ids.includes(parent.id));
  assert.ok(!ids.includes(parked.id));
});

// ---------------------------------------------------------------------------
// 6. Recommender window filter — large tasks filtered out when block is close
// ---------------------------------------------------------------------------

test("recommender: task too large for free window is filtered out", () => {
  const dir = makeTempDir();
  const service = createService(dir);
  const now = new Date("2026-05-25T14:00:00.000Z");

  // Create a fixed block starting in 30 minutes
  service.createFixedBlock({
    title: "Fixture team sync",
    date: "2026-05-25",
    startAt: "2026-05-25T14:30:00.000Z",   // 30 min from now
    endAt: "2026-05-25T15:30:00.000Z",
    kind: "meeting",
  });

  // Task that needs 120 min — should be filtered out (30 min free window)
  const bigTask = service.createTask({
    title: "Big 120 minute task",
    estimatedMinutes: 120,
    priority: 3,
  });

  // Task that fits (20 min)
  const smallTask = service.createTask({
    title: "Small 20 minute task",
    estimatedMinutes: 20,
    priority: 1,
  });

  const result = service.recommendCandidates({ now, limit: 5 });

  const bigCandidate = result.candidates.find((c) => c.taskId === bigTask.id);
  const smallCandidate = result.candidates.find((c) => c.taskId === smallTask.id);

  assert.equal(bigCandidate, undefined, "120-min task should be filtered out given 30-min window");
  assert.ok(smallCandidate, "20-min task should appear in candidates");
  assert.ok(result.freeWindowMinutes <= 31, `freeWindowMinutes should be ~30, got ${result.freeWindowMinutes}`);
  assert.ok(result.nextFixedBlock, "nextFixedBlock should be set");
  assert.equal(result.nextFixedBlock.title, "Fixture team sync");
});

test("recommender uses recent recovery only when subjective energy is absent", () => {
  const dir = makeTempDir();
  const service = createService(dir);
  const now = new Date("2026-05-25T15:00:00.000Z");
  service.upsertHealthLog({
    date: "2026-05-25",
    deep_sleep_min: 60,
    light_sleep_min: 210,
    rem_sleep_min: 100,
    hrv: 45,
    rhr: 62,
    source: "google_health",
  });
  service.createTask({ title: "Structured reading", estimatedMinutes: 25, energy_level: "medium" });

  const result = service.recommendCandidates({ now, limit: 5 });

  assert.equal(result.currentEnergy, null);
  assert.equal(result.currentEnergySource, "recovery");
  assert.equal(result.recovery.pacing, "moderate");
  assert.ok(result.candidates[0].reasons.includes("fits moderate recovery pacing"));
});

// ---------------------------------------------------------------------------
// 7. Task abandonment
// ---------------------------------------------------------------------------

test("task abandonment: sets abandonedAt and removes task from open list", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  const task = service.createTask({ title: "Task to abandon", estimatedMinutes: 25 });
  assert.ok(task.id);

  // Task appears in open list before abandonment
  const beforeOpen = service.listTasks({ includeCompleted: false });
  assert.ok(beforeOpen.tasks.some((t) => t.id === task.id), "Task should appear in open list before abandonment");

  // Abandon the task
  const abandoned = service.abandonTask({ taskId: task.id });
  assert.ok(abandoned.abandonedAt, "abandonedAt should be set");

  // Task should NOT appear in open list after abandonment
  const afterOpen = service.listTasks({ includeCompleted: false });
  assert.equal(
    afterOpen.tasks.find((t) => t.id === task.id),
    undefined,
    "Abandoned task should not appear in open task list"
  );

  // Verify agent event was inserted
  const events = service.store.listPendingAgentEvents(10);
  const abandonEvent = events.find((e) => e.kind === "event:task_abandoned");
  assert.ok(abandonEvent, "event:task_abandoned should be inserted");

  const payload = JSON.parse(abandonEvent.payload_json || "{}");
  assert.equal(payload.taskId, task.id);
});

// ---------------------------------------------------------------------------
// 8. Extended task create — deadline, priority, energy_level, goal_ref persist
// ---------------------------------------------------------------------------

test("extended task create: deadline, priority, energy_level, goal_ref round-trip correctly", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  const deadline = "2026-06-01T00:00:00.000Z";
  const task = service.createTask({
    title: "Extended field task",
    estimatedMinutes: 25,
    deadline,
    priority: 2,
    energy_level: "high",
    goal_ref: "Goals/example.md#display",
  });

  assert.ok(task.id);
  assert.ok(task.deadline, "deadline should be set");
  assert.ok(task.deadline.startsWith("2026-06-01"), `deadline should be 2026-06-01, got ${task.deadline}`);
  assert.equal(task.priority, 2, `priority should be 2, got ${task.priority}`);
  assert.equal(task.energy_level, "high", `energy_level should be high, got ${task.energy_level}`);
  assert.equal(task.goal_ref, "Goals/example.md#display");

  // Read back from DB
  const raw = service.store.getTask(task.id);
  assert.ok(raw, "Task should be retrievable from store");
  assert.equal(raw.priority, 2);
  assert.equal(raw.energy_level, "high");
  assert.equal(raw.goal_ref, "Goals/example.md#display");
});

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
