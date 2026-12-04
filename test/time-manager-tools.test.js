const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { TimeManagerService } = require("../src/services/time-manager-service");
const { run: runDailyRollup } = require("../src/jobs/daily-rollup");
const { run: runWeeklyRollup } = require("../src/jobs/weekly-rollup");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-tools-test-"));
}

function makeConfig(dir, extras = {}) {
  return {
    timeManagerDbFile: path.join(dir, "time-manager.sqlite"),
    timeZone: "America/New_York",
    workspaceRoot: dir,
    timeManagerDailyNotesDir: path.join(dir, "Daily Notes"),
    ...extras,
  };
}

function insertSession(store, { mode, startAt, endAt, taskId = null }) {
  store.db.prepare(`
    INSERT INTO timer_sessions (id, task_id, project_id, mode, start_at, end_at, planned_minutes, note, active, paused_at, paused_seconds, created_at, updated_at)
    VALUES (?, ?, NULL, ?, ?, ?, 25, '', 0, NULL, 0, ?, ?)
  `).run(crypto.randomUUID(), taskId, mode, startAt, endAt, startAt, startAt);
}

test("annotate: daily summary narrative round-trip", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  const service = new TimeManagerService({ config });

  // Seed one session so rollup creates a row
  insertSession(service.store, {
    mode: "pomo",
    startAt: "2026-05-01T13:00:00.000Z",
    endAt: "2026-05-01T13:25:00.000Z",
  });
  await runDailyRollup(config, { date: "2026-05-01" });

  const annotated = service.annotateDailySummary({
    date: "2026-05-01",
    narrative: "Tough start, but the 9am pomo carried the day.",
  });

  assert.equal(annotated.date, "2026-05-01");
  assert.match(annotated.narrative, /9am pomo/);

  const fresh = service.getDailySummary("2026-05-01");
  assert.equal(fresh.narrative, annotated.narrative);
});

test("annotate: daily summary fails when no row exists", () => {
  const dir = makeTempDir();
  const service = new TimeManagerService({ config: makeConfig(dir) });
  assert.throws(
    () => service.annotateDailySummary({ date: "2026-01-01", narrative: "n/a" }),
    /run rollup first/,
  );
});

test("annotate: weekly summary narrative round-trip", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  const service = new TimeManagerService({ config });

  // Seed sessions across a week
  for (let i = 0; i < 3; i += 1) {
    insertSession(service.store, {
      mode: "pomo",
      startAt: `2026-05-0${4 + i}T13:00:00.000Z`,
      endAt: `2026-05-0${4 + i}T13:25:00.000Z`,
    });
    await runDailyRollup(config, { date: `2026-05-0${4 + i}` });
  }
  // ISO week for 2026-05-04 (Monday) is 2026-W19
  await runWeeklyRollup(config, { isoWeek: "2026-W19" });

  const weekly = service.getWeeklySummary("2026-W19");
  assert.ok(weekly, "weekly row should exist after rollup");
  assert.equal(weekly.isoWeek, "2026-W19");
  assert.equal(weekly.narrative, "");

  const annotated = service.annotateWeeklySummary({
    isoWeek: "2026-W19",
    narrative: "Three solid morning pomos. Building momentum.",
  });
  assert.match(annotated.narrative, /momentum/);

  const fresh = service.getWeeklySummary("2026-W19");
  assert.equal(fresh.narrative, annotated.narrative);
});

test("listGoals: filters by level and status", () => {
  const dir = makeTempDir();
  const service = new TimeManagerService({ config: makeConfig(dir) });

  const now = new Date().toISOString();
  for (const g of [
    { id: "g1", level: "yearly", title: "A", status: "active" },
    { id: "g2", level: "monthly", title: "B", status: "active" },
    { id: "g3", level: "monthly", title: "C", status: "archived" },
  ]) {
    service.store.db.prepare(`
      INSERT INTO goals_mirror (id, markdown_path, heading, level, title, target, progress, status, parent_id, last_synced_at)
      VALUES (?, '', '', ?, ?, '', NULL, ?, NULL, ?)
    `).run(g.id, g.level, g.title, g.status, now);
  }

  const allActive = service.listGoals({});
  assert.equal(allActive.length, 2);

  const monthlyActive = service.listGoals({ level: "monthly" });
  assert.equal(monthlyActive.length, 1);
  assert.equal(monthlyActive[0].title, "B");

  const allMonthly = service.listGoals({ level: "monthly", status: "" });
  assert.equal(allMonthly.length, 2);
});

test("getPatterns: returns object even when patterns table is empty", () => {
  const dir = makeTempDir();
  const service = new TimeManagerService({ config: makeConfig(dir) });
  const result = service.getPatterns();
  assert.equal(typeof result, "object");
  assert.equal(Object.keys(result).length, 0);
});

test("recommender: returns note explaining empty candidates", () => {
  const dir = makeTempDir();
  const service = new TimeManagerService({ config: makeConfig(dir) });

  // No tasks at all
  const emptyResult = service.recommendCandidates({ now: "2026-05-01T14:00:00.000Z" });
  assert.equal(emptyResult.candidates.length, 0);
  assert.match(emptyResult.note, /No open tasks/);

  // One huge task that won't fit any window
  service.createTask({ title: "Huge task", estimatedMinutes: 999 });
  const tooBigResult = service.recommendCandidates({ now: "2026-05-01T14:00:00.000Z" });
  assert.equal(tooBigResult.candidates.length, 0);
  assert.match(tooBigResult.note, /exceeds window/);
});

test("daily rollup: skips daily-note write when no activity", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  await runDailyRollup(config, { date: "2026-05-15" });
  const filePath = path.join(dir, "Daily Notes", "2026-05-15.md");
  assert.equal(fs.existsSync(filePath), false, "Should not create daily note for empty day");
});

test("daily rollup: writes daily-note when activity exists", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  const service = new TimeManagerService({ config });
  insertSession(service.store, {
    mode: "pomo",
    startAt: "2026-05-15T13:00:00.000Z",
    endAt: "2026-05-15T13:25:00.000Z",
  });
  await runDailyRollup(config, { date: "2026-05-15" });
  const filePath = path.join(dir, "Daily Notes", "2026-05-15.md");
  assert.equal(fs.existsSync(filePath), true);
  const content = fs.readFileSync(filePath, "utf8");
  assert.match(content, /Time Manager Summary/);
});

test("service: run* job triggers are reachable from service layer", async () => {
  const dir = makeTempDir();
  const config = makeConfig(dir);
  const service = new TimeManagerService({ config });

  insertSession(service.store, {
    mode: "pomo",
    startAt: "2026-05-20T13:00:00.000Z",
    endAt: "2026-05-20T13:25:00.000Z",
  });

  const dailyReport = await service.runDailyRollup({ date: "2026-05-20" });
  assert.equal(dailyReport.date, "2026-05-20");
  assert.ok(dailyReport.focusMinutes >= 25);

  const patternsReport = await service.runPatternsRecompute();
  assert.ok(patternsReport, "patterns recompute should return a report");
});
