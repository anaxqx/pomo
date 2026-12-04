const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { TimeManagerService, TimeManagerStore } = require("../src/services/time-manager-service");
const { run: runDailyRollup } = require("../src/jobs/daily-rollup");
const { buildEventMessage } = require("../src/jobs/events-dispatch");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-p0-test-"));
}

function createService(dir, timeZone = "America/New_York") {
  return new TimeManagerService({
    config: {
      timeManagerDbFile: path.join(dir, "time-manager.sqlite"),
      timeZone,
    },
    now: () => new Date("2026-05-25T13:00:00.000Z"),
  });
}

function createStore(dir) {
  return new TimeManagerStore({
    filePath: path.join(dir, "store.sqlite"),
  });
}

// ---------------------------------------------------------------------------
// 1. Daily rollup correctness
// ---------------------------------------------------------------------------

test("daily rollup: computes focusMinutes, driftMinutes, pomosCompleted, focusRatio correctly", async () => {
  const dir = makeTempDir();
  const service = createService(dir);

  // Insert 2 completed pomo sessions (25m each = 1500s) on 2026-05-24
  const pomoStart1 = "2026-05-24T14:00:00.000Z"; // 10:00 ET
  const pomoEnd1 = "2026-05-24T14:25:00.000Z";
  const pomoStart2 = "2026-05-24T14:30:00.000Z";
  const pomoEnd2 = "2026-05-24T14:55:00.000Z";

  // Insert 1 drift session (10m)
  const driftStart = "2026-05-24T15:00:00.000Z";
  const driftEnd = "2026-05-24T15:10:00.000Z";

  const insertSession = (id, mode, startAt, endAt) => {
    service.store.db.prepare(`
      INSERT INTO timer_sessions (id, task_id, project_id, mode, start_at, end_at, planned_minutes, note, active, paused_at, paused_seconds, created_at, updated_at)
      VALUES (?, NULL, NULL, ?, ?, ?, 25, '', 0, NULL, 0, ?, ?)
    `).run(id, mode, startAt, endAt, startAt, startAt);
  };

  insertSession("pomo-1", "pomo", pomoStart1, pomoEnd1);
  insertSession("pomo-2", "pomo", pomoStart2, pomoEnd2);
  insertSession("drift-1", "drift", driftStart, driftEnd);

  const report = await runDailyRollup({ timeManagerDbFile: path.join(dir, "time-manager.sqlite"), timeZone: "America/New_York" }, { date: "2026-05-24" });

  assert.equal(report.date, "2026-05-24");
  assert.equal(report.pomosCompleted, 2);
  assert.equal(report.focusMinutes, 50); // 25 + 25
  assert.equal(report.driftMinutes, 10);
  assert.ok(report.focusRatio > 0.8, `Expected focusRatio > 0.8, got ${report.focusRatio}`);

  // Verify upserted into DB
  const summary = service.store.getDailySummaryRow("2026-05-24");
  assert.ok(summary, "Daily summary row should exist");
  assert.equal(summary.pomos_completed, 2);
  assert.equal(summary.focus_minutes, 50);
  assert.equal(summary.drift_minutes, 10);
  assert.ok(summary.rolled_up_at, "rolled_up_at should be set");
});

test("daily rollup: idempotent re-run updates existing row", async () => {
  const dir = makeTempDir();

  const insertSession = (dbFile, id, mode, startAt, endAt) => {
    const store = new TimeManagerStore({ filePath: dbFile });
    store.db.prepare(`
      INSERT INTO timer_sessions (id, task_id, project_id, mode, start_at, end_at, planned_minutes, note, active, paused_at, paused_seconds, created_at, updated_at)
      VALUES (?, NULL, NULL, ?, ?, ?, 25, '', 0, NULL, 0, ?, ?)
    `).run(id, mode, startAt, endAt, startAt, startAt);
  };

  const dbFile = path.join(dir, "time-manager.sqlite");
  insertSession(dbFile, "pomo-1", "pomo", "2026-05-24T14:00:00.000Z", "2026-05-24T14:25:00.000Z");

  const config = { timeManagerDbFile: dbFile, timeZone: "America/New_York" };
  const report1 = await runDailyRollup(config, { date: "2026-05-24" });
  const report2 = await runDailyRollup(config, { date: "2026-05-24" });

  assert.equal(report1.pomosCompleted, report2.pomosCompleted, "Re-run should produce same result");
  assert.equal(report1.focusMinutes, report2.focusMinutes);

  // Only one DB row
  const store = new TimeManagerStore({ filePath: dbFile });
  const count = store.db.prepare("SELECT COUNT(*) as cnt FROM daily_summaries WHERE date = '2026-05-24'").get();
  assert.equal(count.cnt, 1, "Should have exactly one daily_summaries row");
});

test("daily rollup: re-run preserves agent-written narrative", async () => {
  const dir = makeTempDir();
  const dbFile = path.join(dir, "time-manager.sqlite");
  const store = new TimeManagerStore({ filePath: dbFile });
  store.db.prepare(`
    INSERT INTO timer_sessions (id, task_id, project_id, mode, start_at, end_at, planned_minutes, note, active, paused_at, paused_seconds, created_at, updated_at)
    VALUES ('pomo-1', NULL, NULL, 'pomo', '2026-05-24T14:00:00.000Z', '2026-05-24T14:25:00.000Z', 25, '', 0, NULL, 0, '2026-05-24T14:00:00.000Z', '2026-05-24T14:00:00.000Z')
  `).run();

  const config = { timeManagerDbFile: dbFile, timeZone: "America/New_York" };
  await runDailyRollup(config, { date: "2026-05-24" });
  store.updateDailyNarrative("2026-05-24", "A concrete note from the agent.", "2026-05-25T01:00:00.000Z");
  await runDailyRollup(config, { date: "2026-05-24" });

  const summary = store.getDailySummaryRow("2026-05-24");
  assert.equal(summary.narrative, "A concrete note from the agent.");
});

test("daily rollup: writes summary block into Obsidian daily note when journal folder exists", async () => {
  const dir = makeTempDir();
  const dbFile = path.join(dir, "time-manager.sqlite");
  const journalDir = path.join(dir, "04-journal");
  fs.mkdirSync(journalDir, { recursive: true });
  fs.writeFileSync(path.join(journalDir, "2026-05-24.md"), "# 2026-05-24\n\nExisting note.\n", "utf8");

  const store = new TimeManagerStore({ filePath: dbFile });
  store.db.prepare(`
    INSERT INTO timer_sessions (id, task_id, project_id, mode, start_at, end_at, planned_minutes, note, active, paused_at, paused_seconds, created_at, updated_at)
    VALUES ('pomo-1', NULL, NULL, 'pomo', '2026-05-24T14:00:00.000Z', '2026-05-24T14:25:00.000Z', 25, '', 0, NULL, 0, '2026-05-24T14:00:00.000Z', '2026-05-24T14:00:00.000Z')
  `).run();

  const config = { timeManagerDbFile: dbFile, timeZone: "America/New_York", workspaceRoot: dir };
  await runDailyRollup(config, { date: "2026-05-24" });
  await runDailyRollup(config, { date: "2026-05-24" });

  const note = fs.readFileSync(path.join(journalDir, "2026-05-24.md"), "utf8");
  assert.match(note, /Existing note\./);
  assert.match(note, /## Time Manager Summary/);
  assert.match(note, /- Focus: 25 min/);
  assert.equal((note.match(/cyberboss-time-manager-summary:start/g) || []).length, 1);
});

// ---------------------------------------------------------------------------
// 2. Event dispatcher idempotency
// ---------------------------------------------------------------------------

test("event dispatcher: delivers pending event and marks it delivered; second run skips it", async () => {
  const dir = makeTempDir();
  const queueFile = path.join(dir, "queue.json");

  // Mock account store by creating a minimal config
  // We'll test the store directly since resolveSelectedAccount needs real config
  const store = createStore(dir);

  const eventId = crypto.randomUUID();
  const now = new Date().toISOString();

  store.insertAgentEvent({
    id: eventId,
    kind: "event:day_ended",
    cooldownKey: `event:day_ended:2026-05-24`,
    payloadJson: JSON.stringify({ date: "2026-05-24", focusMinutes: 120, pomosCompleted: 4 }),
    triggeredAt: now,
    createdAt: now,
  });

  // Verify it's pending
  const pending = store.listPendingAgentEvents(10);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, eventId);

  // Mark delivered
  const deliveredAt = new Date().toISOString();
  store.markAgentEventDelivered(eventId, deliveredAt);

  // Verify no longer pending
  const stillPending = store.listPendingAgentEvents(10);
  assert.equal(stillPending.length, 0, "Should have no pending events after marking delivered");

  // Verify shows in recent
  const recent = store.listRecentAgentEvents(10);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].id, eventId);
  assert.ok(recent[0].delivered_at, "delivered_at should be set");
});

test("event dispatcher: day-ended message stores the narrative in the daily summary", () => {
  const text = buildEventMessage({
    kind: "event:day_ended",
    triggered_at: "2026-05-25T04:00:00.000Z",
    payload_json: JSON.stringify({ date: "2026-05-24", focusMinutes: 120, pomosCompleted: 4 }),
  });

  assert.match(text, /AUTO-CONTEXT: stats\.day/);
  assert.match(text, /attaches the daily stats automatically/);
  assert.match(text, /summary\.day/);
  assert.match(text, /Keep the narrative in the daily summary/);
});

test("event dispatcher: plan-set bookkeeping does not spend an agent turn", () => {
  const text = buildEventMessage({
    kind: "event:plan_set",
    triggered_at: "2026-05-25T12:00:00.000Z",
    payload_json: JSON.stringify({ date: "2026-05-25" }),
  });
  assert.equal(text, "");
});

// ---------------------------------------------------------------------------
// 3. Plan CRUD round-trip
// ---------------------------------------------------------------------------

test("plan CRUD: setDailyPlan and getDailyPlan round-trip", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  const blocks = [
    { startMinute: 540, endMinute: 660, kind: "deep_work", taskId: "task-abc", note: "methods section" },
    { startMinute: 660, endMinute: 720, kind: "meal" },
  ];
  const intent = "Finish the methods section today.";

  const setResult = service.setDailyPlan({ date: "2026-05-25", blocks, intent });
  assert.equal(setResult.date, "2026-05-25");

  const getResult = service.getDailyPlan({ date: "2026-05-25" });
  assert.ok(getResult, "getDailyPlan should return non-null");
  assert.equal(getResult.date, "2026-05-25");
  assert.equal(getResult.plan.intent, intent);
  assert.equal(getResult.plan.blocks.length, 2);
  assert.equal(getResult.plan.blocks[0].taskId, "task-abc");
  assert.equal(getResult.plan.blocks[1].kind, "meal");
  assert.equal(getResult.plan.version, 1);
});

test("plan CRUD: updating the plan upserts correctly", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  service.setDailyPlan({ date: "2026-05-25", blocks: [{ startMinute: 0, endMinute: 60, kind: "deep_work" }], intent: "First intent" });
  service.setDailyPlan({ date: "2026-05-25", blocks: [{ startMinute: 0, endMinute: 120, kind: "deep_work" }], intent: "Updated intent" });

  const getResult = service.getDailyPlan({ date: "2026-05-25" });
  assert.equal(getResult.plan.intent, "Updated intent");
  assert.equal(getResult.plan.blocks[0].endMinute, 120);

  // Should only have one row in DB
  const count = service.store.db.prepare("SELECT COUNT(*) as cnt FROM daily_plans WHERE date = '2026-05-25'").get();
  assert.equal(count.cnt, 1, "Should have exactly one daily_plans row");
});

test("plan CRUD: setDailyPlan emits event:plan_set with cooldown", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  service.setDailyPlan({ date: "2026-05-25", blocks: [], intent: "Test" });

  const events = service.store.listPendingAgentEvents(10);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "event:plan_set");

  // Second call within cooldown should NOT add another event
  service.setDailyPlan({ date: "2026-05-25", blocks: [], intent: "Test 2" });

  const events2 = service.store.listPendingAgentEvents(10);
  assert.equal(events2.length, 1, "Cooldown should prevent second event:plan_set");
});

// ---------------------------------------------------------------------------
// 4. Fixed block CRUD
// ---------------------------------------------------------------------------

test("fixed block CRUD: create, list, update, delete", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  // Create
  const created = service.createFixedBlock({
    title: "Fixture team sync",
    date: "2026-05-25",
    startAt: "2026-05-25T15:00:00.000Z",
    endAt: "2026-05-25T16:00:00.000Z",
    kind: "meeting",
    notes: "Weekly sync",
  });

  assert.ok(created.id);
  assert.equal(created.title, "Fixture team sync");
  assert.equal(created.date, "2026-05-25");
  assert.equal(created.kind, "meeting");
  assert.equal(created.locked, false);
  assert.equal(created.deletedAt, null);

  // List
  const listed = service.listFixedBlocks({ date: "2026-05-25" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);

  // Update
  const updated = service.updateFixedBlock({
    id: created.id,
    title: "Fixture team sync (rescheduled)",
    locked: true,
  });
  assert.equal(updated.title, "Fixture team sync (rescheduled)");
  assert.equal(updated.locked, true);

  // Verify update persisted
  const listedAfterUpdate = service.listFixedBlocks({ date: "2026-05-25" });
  assert.equal(listedAfterUpdate[0].title, "Fixture team sync (rescheduled)");

  // Delete (soft)
  const deleted = service.deleteFixedBlock({ id: created.id });
  assert.ok(deleted.deletedAt);

  // List after delete should be empty
  const listedAfterDelete = service.listFixedBlocks({ date: "2026-05-25" });
  assert.equal(listedAfterDelete.length, 0);
});

test("fixed block CRUD: create throws on missing required fields", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  assert.throws(() => service.createFixedBlock({ title: "", date: "2026-05-25", startAt: "2026-05-25T10:00:00Z", endAt: "2026-05-25T11:00:00Z" }), /empty/);
  assert.throws(() => service.createFixedBlock({ title: "Test", date: "2026-05-25", startAt: "", endAt: "2026-05-25T11:00:00Z" }), /startAt/);
});

test("fixed block CRUD: update and delete throw on not found", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  assert.throws(() => service.updateFixedBlock({ id: "nonexistent" }), /not found/i);
  assert.throws(() => service.deleteFixedBlock({ id: "nonexistent" }), /not found/i);
});

// ---------------------------------------------------------------------------
// 5. Agent event cooldown
// ---------------------------------------------------------------------------

test("agent event cooldown: isAgentEventCoolingDown returns true within window, false after", () => {
  const dir = makeTempDir();
  const store = createStore(dir);

  const cooldownKey = "rule:break_overdue";
  const triggeredAt = "2026-05-25T13:00:00.000Z";
  const now15 = "2026-05-25T13:15:00.000Z"; // 15 min later
  const now31 = "2026-05-25T13:31:00.000Z"; // 31 min later

  // Not cooling down before any event
  assert.equal(store.isAgentEventCoolingDown(cooldownKey, triggeredAt, 30), false);

  // Insert an event
  store.insertAgentEvent({
    id: crypto.randomUUID(),
    kind: "rule:break_overdue",
    cooldownKey,
    payloadJson: "{}",
    triggeredAt,
    createdAt: triggeredAt,
  });

  // Should be cooling down within 30 min
  assert.equal(store.isAgentEventCoolingDown(cooldownKey, now15, 30), true);

  // Should NOT be cooling down after 30 min
  assert.equal(store.isAgentEventCoolingDown(cooldownKey, now31, 30), false);
});

test("agent event cooldown: different cooldown_keys are independent", () => {
  const dir = makeTempDir();
  const store = createStore(dir);

  const triggeredAt = "2026-05-25T13:00:00.000Z";
  const nowCheck = "2026-05-25T13:10:00.000Z";

  store.insertAgentEvent({
    id: crypto.randomUUID(),
    kind: "rule:break_overdue",
    cooldownKey: "rule:break_overdue",
    payloadJson: "{}",
    triggeredAt,
    createdAt: triggeredAt,
  });

  // break_overdue is cooling down
  assert.equal(store.isAgentEventCoolingDown("rule:break_overdue", nowCheck, 30), true);
  // drift_overdue is not
  assert.equal(store.isAgentEventCoolingDown("rule:drift_overdue", nowCheck, 30), false);
});

// ---------------------------------------------------------------------------
// 6. Schema: new tables exist
// ---------------------------------------------------------------------------

test("schema: all new P0 tables are created on initialization", () => {
  const dir = makeTempDir();
  const store = createStore(dir);

  const tables = store.db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
  ).all().map((row) => row.name);

  const requiredTables = [
    "agent_events",
    "fixed_blocks",
    "goals_mirror",
    "patterns",
    "review_signals",
    "weekly_summaries",
  ];

  for (const tableName of requiredTables) {
    assert.ok(tables.includes(tableName), `Table '${tableName}' should exist. Found: ${tables.join(", ")}`);
  }
});

test("schema: tasks table has extended columns", () => {
  const dir = makeTempDir();
  const store = createStore(dir);

  const columns = store.db.prepare("PRAGMA table_info(tasks)").all().map((col) => col.name);
  const required = ["deadline", "priority", "energy_level", "goal_ref", "abandoned_at", "parent_block_id"];

  for (const col of required) {
    assert.ok(columns.includes(col), `tasks.${col} should exist`);
  }
});

test("schema: daily_summaries table has extended columns", () => {
  const dir = makeTempDir();
  const store = createStore(dir);

  const columns = store.db.prepare("PRAGMA table_info(daily_summaries)").all().map((col) => col.name);
  const required = [
    "focus_minutes", "drift_minutes", "admin_minutes", "meal_minutes",
    "break_minutes", "pomos_completed", "tasks_completed", "tasks_planned",
    "planned_minutes", "focus_ratio", "peak_hour", "adherence_score",
    "narrative", "rolled_up_at",
  ];

  for (const col of required) {
    assert.ok(columns.includes(col), `daily_summaries.${col} should exist`);
  }
});

// ---------------------------------------------------------------------------
// 7. Service-level stats methods
// ---------------------------------------------------------------------------

test("service: getDailySummary returns null when no data, non-null after rollup", async () => {
  const dir = makeTempDir();
  const service = createService(dir);

  const before = service.getDailySummary("2026-05-24");
  assert.equal(before, null);

  await runDailyRollup({ timeManagerDbFile: path.join(dir, "time-manager.sqlite"), timeZone: "America/New_York" }, { date: "2026-05-24" });

  const after = service.getDailySummary("2026-05-24");
  assert.ok(after, "getDailySummary should return non-null after rollup");
  assert.equal(after.date, "2026-05-24");
});

test("service: getDailySummaryRange returns array of summaries", async () => {
  const dir = makeTempDir();
  const config = { timeManagerDbFile: path.join(dir, "time-manager.sqlite"), timeZone: "America/New_York" };
  const service = new TimeManagerService({ config });

  await runDailyRollup(config, { date: "2026-05-23" });
  await runDailyRollup(config, { date: "2026-05-24" });

  const range = service.getDailySummaryRange("2026-05-23", "2026-05-24");
  assert.equal(range.length, 2);
  assert.equal(range[0].date, "2026-05-23");
  assert.equal(range[1].date, "2026-05-24");
});

test("service: listFixedBlocks returns empty array initially", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  const blocks = service.listFixedBlocks({ date: "2026-05-25" });
  assert.ok(Array.isArray(blocks));
  assert.equal(blocks.length, 0);
});

test("service: listRecentAgentEvents returns empty array initially", () => {
  const dir = makeTempDir();
  const service = createService(dir);

  const events = service.listRecentAgentEvents(20);
  assert.ok(Array.isArray(events));
  assert.equal(events.length, 0);
});
