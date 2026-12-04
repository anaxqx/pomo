const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadWechatInstructions } = require("../src/adapters/runtime/shared-instructions");
const { PlanningService } = require("../src/services/planning-service");
const { TimeManagerService } = require("../src/services/time-manager-service");
const { ProjectToolHost } = require("../src/tools/tool-host");

const date = "2026-11-26";

function harness(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pomo-plan-test-"));
  const config = { timeManagerDbFile: path.join(dir, "test.sqlite"), timeZone: "America/New_York", ...options };
  const connections = [];
  const open = () => {
    const service = new TimeManagerService({ config, now: () => new Date("2026-11-26T13:00:00.000Z") });
    connections.push(service.store.db);
    return service;
  };
  t.after(() => {
    for (const db of connections) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const service = open();
  const planning = new PlanningService({ config, timeManager: service, reminder: {
    preparePlanningReminders: () => ({ reminders: [] }),
    replacePlanningReminders: () => [],
    listPlanningReminders: () => [],
  } });
  const tools = new ProjectToolHost({
    config,
    services: { timeManager: service, planning },
    runtimeContextStore: { resolveActiveContext: () => ({}) },
  });
  return { service, open, planning, tools };
}

function seed(service, day = date) {
  const { id } = service.createTask({ title: "Review gallery sketches" });
  const focus = { title: "Review sketches", taskId: id, startMinute: 540, endMinute: 565, note: "Compare versions", key: "review" };
  const breakBlock = { kind: "break", startMinute: 600, endMinute: 615, note: "Stretch" };
  service.setDailyPlan({ date: day, intent: "Prepare the gallery notes", blocks: [focus, breakBlock] });
  return { focus, breakBlock };
}

test("move preserves duration, task link, notes, intent and unrelated blocks, with a no-write retry", async (t) => {
  const { service, tools } = harness(t);
  const { focus, breakBlock } = seed(service);
  const revision = service.getDailyPlan({ date }).revision;
  const moved = await tools.invokeTool("cyberboss_move_plan_block", { date, title: " review GALLERY sketches ", start: "10:15" });
  assert.deepEqual(moved.data, {
    verified: true, changed: true, date, revision: revision + 1,
    block: { ...focus, startMinute: 615, endMinute: 640, start: "10:15", end: "10:40" },
  });
  assert.match(moved.text, /10:15–10:40/);
  const saved = service.getDailyPlan({ date });
  assert.equal(saved.plan.intent, "Prepare the gallery notes");
  assert.deepEqual(saved.plan.blocks, [breakBlock, { ...focus, startMinute: 615, endMinute: 640 }]);
  const replay = await tools.invokeTool("cyberboss_call", {
    op: "plan.move", args: { date, title: "Review sketches", start: "10:15" },
  });
  assert.deepEqual(replay.data, { ...moved.data, changed: false });
  assert.deepEqual(service.getDailyPlan({ date }), saved);
});

test("a move rejects another plan block, a cross-date fixed block, and a block past midnight", (t) => {
  const { service } = harness(t);
  seed(service);
  service.createFixedBlock({
    title: "Overnight equipment delivery",
    date: "2026-11-25",
    startAt: "2026-11-25T23:30:00-05:00",
    endAt: "2026-11-26T00:25:00-05:00",
  });
  const initial = service.getDailyPlan({ date });
  const move = (start) => service.movePlanBlock({ date, title: "Review sketches", start });
  assert.throws(() => move("10:05"), { message:
    'No change saved. "Review sketches" remains 09:00–09:25 on 2026-11-26. Requested 10:05–10:30 overlaps another plan block, "Stretch" (10:00–10:15).',
  });
  assert.throws(() => move("00:05"), { message:
    'No change saved. "Review sketches" remains 09:00–09:25 on 2026-11-26. Requested 00:05–00:30 overlaps a fixed commitment, "Overnight equipment delivery" (2026-11-25 23:30–00:25).',
  });
  assert.throws(() => move("23:40"), /would extend beyond/);
  assert.deepEqual(service.getDailyPlan({ date }), initial);
  assert.equal(move("00:25").changed, true);
});

test("a move rejects ambiguous titles, invalid times and non-task blocks", (t) => {
  const { service } = harness(t);
  const { focus, breakBlock } = seed(service);
  const move = (title, start = "11:30") => service.movePlanBlock({ date, title, start });
  assert.throws(() => move("Stretch"), /No uniquely matching/);
  assert.throws(() => move("Review sketches", "9:00"), /HH:MM/);
  assert.throws(() => service.movePlanBlock({ date: "2026-02-30", title: "Review sketches", start: "09:00" }), /valid plan date/);
  service.setDailyPlan({ date, blocks: [focus, breakBlock, { ...focus, startMinute: 630, endMinute: 655 }] });
  assert.throws(() => move("Review sketches"), /more than one plan block/);
});

test("moves reject nonexistent spring times and repeated fall times", (t) => {
  const { service } = harness(t);
  seed(service, "2026-03-08");
  seed(service, "2026-11-01");
  assert.throws(() => service.movePlanBlock({ date: "2026-03-08", title: "Review sketches", start: "02:15" }), /does not exist/);
  assert.throws(() => service.movePlanBlock({ date: "2026-11-01", title: "Review sketches", start: "01:30" }), /ambiguous/);
});

test("raw MCP full-day replacement rejects missing revision, missing duration and stale revision", async (t) => {
  const { service, open, tools } = harness(t);
  const { focus, breakBlock } = seed(service);
  const initial = service.getDailyPlan({ date });
  const tool = "cyberboss_time_plan_set";
  const legacy = (args) => tools.invokeTool("cyberboss_call", { tool, arguments: args });
  await assert.rejects(tools.invokeTool(tool, { date, blocks: [] }), /expectedRevision is required/);
  await assert.rejects(legacy({ date, blocks: [] }), /expectedRevision is required/);
  await assert.rejects(legacy({
    date, expectedRevision: initial.revision, blocks: [{ taskId: focus.taskId, startMinute: 660 }],
  }), /requires a valid start and end/);
  assert.deepEqual(service.getDailyPlan({ date }), initial);

  const writer = open();
  const moved = writer.movePlanBlock({ date, title: "Review sketches", start: "11:00" });
  await assert.rejects(legacy({ date, expectedRevision: initial.revision, blocks: [breakBlock] }), /daily plan changed/);
  assert.equal(service.getDailyPlan({ date }).plan.blocks[1].startMinute, 660);
  const replacement = await legacy({ date, expectedRevision: moved.revision, blocks: [breakBlock], intent: "Recovery day" });
  assert.deepEqual(replacement.data.plan.blocks, [breakBlock]);
  assert.equal(replacement.data.revision, moved.revision + 1);
});

test("plan.read exposes an empty baseline and opt-in plan.apply detects staleness before task writes", (t) => {
  const { service, planning } = harness(t);
  assert.equal(planning.snapshot({ dates: [date] }).days[0].planRevision, 0);
  seed(service);
  const first = planning.snapshot({ dates: [date] }).days[0];
  assert.equal(first.planRevision, first.plan.revision);
  assert.equal(first.plan.blocks[0].start, "09:00");
  assert.equal(first.plan.blocks[0].end, "09:25");
  service.movePlanBlock({ date, title: "Review sketches", start: "11:00" });
  assert.throws(() => planning.apply({
    date, expectedRevision: first.planRevision, tasks: [{ title: "Should not be created" }], blocks: [],
  }), /daily plan changed/);
  assert.equal(service.listTasks().tasks.length, 1);
});

test("old plan rows gain a revision and formerly absolute block times can move", (t) => {
  const { service, open } = harness(t);
  const { focus } = seed(service);
  const { startMinute, endMinute, ...fields } = focus;
  service.setDailyPlan({
    date, intent: "Review tomorrow",
    blocks: [{ ...fields, startAt: "2026-11-26T09:00:00-05:00", endAt: "2026-11-26T09:25:00-05:00" }],
  });
  service.store.db.exec("ALTER TABLE daily_plans DROP COLUMN revision");
  const migrated = open();
  const prior = migrated.getDailyPlan({ date });
  assert.equal(prior.revision, 1);
  const moved = migrated.movePlanBlock({ date, title: "Review sketches", start: "10:45" });
  assert.deepEqual(moved.block, { ...fields, startMinute: 645, endMinute: 670, start: "10:45", end: "11:10" });
  assert.equal(moved.revision, 2);
  assert.equal(migrated.getDailyPlan({ date }).id, prior.id);
});

test("focused catalog exposes and accepts only typed plan snapshot and move", async (t) => {
  const { tools } = harness(t, { toolPlanningCatalog: true });
  assert.deepEqual(tools.listTools().map(({ name }) => name), [
    "cyberboss_planning_snapshot",
    "cyberboss_move_plan_block",
  ]);
  await assert.rejects(tools.invokeTool("cyberboss_call", { op: "plan.read" }), /focused planning catalog/);
  await assert.rejects(tools.invokeTool("cyberboss_time_plan_set", {}), /focused planning catalog/);
  const instructions = loadWechatInstructions({ toolPlanningCatalog: true });
  assert.match(instructions, /cyberboss_planning_snapshot/);
  assert.match(instructions, /cyberboss_move_plan_block/);
  assert.doesNotMatch(instructions, /cyberboss_call/);
});
