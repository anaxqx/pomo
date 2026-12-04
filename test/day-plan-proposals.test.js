const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { DayPlanProposals } = require("../src/services/day-plan-proposals");
const { StandaloneHost } = require("../src/core/standalone-host");
const { TimeManagerService } = require("../src/services/time-manager-service");

const date = "2027-03-18";

function fixture(t, response = { blocks: [{ task: 1, start: "09:00" }] }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pomo-day-proposals-"));
  const config = { timeManagerDbFile: path.join(directory, "fixture.sqlite"), timeZone: "UTC" };
  const connections = [];
  const modelCalls = [];
  let time = `${date}T08:00:00Z`;
  const now = () => new Date(time);
  const open = () => {
    const timeManager = new TimeManagerService({ config, now });
    connections.push(timeManager.store.db);
    return timeManager;
  };
  t.after(() => {
    for (const db of connections) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const timeManager = open();
  const host = (service = timeManager, clientId = "curator") => new StandaloneHost({
    clientId, timeManager: service, planMoveChat: null, now,
    dayPlanProposals: new DayPlanProposals({
      timeManager: service, model: "fixture", endpoint: "http://127.0.0.1:12437/v1/chat/completions", now,
      fetchImpl: async (_url, { body }) => {
        const payload = JSON.parse(body);
        const input = JSON.parse(payload.messages[1].content);
        modelCalls.push(input);
        const result = typeof response === "function" ? response(input) : response;
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(result) } }] }) };
      },
    }),
  });
  return { timeManager, open, host, modelCalls, setNow: (value) => { time = value; } };
}

const propose = (additions = {}) => ({
  id: "proposal-1", type: "propose_plan", date,
  todos: [{ title: "Inspect lamps", estimatedMinutes: 30 }, { title: "Prepare labels", estimatedMinutes: 45 }],
  ...additions,
});
const confirm = (result, id = "confirmation-1") => ({
  id, type: "confirm_plan", proposalId: result.proposal.id,
});

function rows(service, table) {
  return service.store.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

test("full proposals are durable, owner scoped and exactly once after review and reopen", async (t) => {
  const { timeManager, open, host, modelCalls } = fixture(t);
  const calendar = timeManager.syncCalendarBlocks({ events: [{
    eventId: "gallery", title: "Private meeting title", notes: "Private calendar notes",
    startAt: `${date}T09:15:00Z`, endAt: `${date}T10:00:00Z`,
  }] });
  const request = propose({ text: "Use the first available time.", includeRecovery: false });
  const draft = await host().handle(request);
  assert.equal(draft.status, "proposed");
  assert.equal(draft.proposal.planRevision, 0);
  assert.deepEqual(draft.proposal.blocks.map(({ title, start, end }) => [title, start, end]), [
    ["Inspect lamps", "10:00", "10:30"], ["Prepare labels", "10:30", "11:15"],
  ]);
  assert.equal(draft.proposal.context.adjustedSlots, 2);
  assert.deepEqual(draft.proposal.fixed, [{ title: "Private meeting title", start: "09:15", end: "10:00" }]);
  assert.equal(rows(timeManager, "daily_plans"), 0);
  assert.equal(rows(timeManager, "tasks"), 0);
  assert.equal(rows(timeManager, "day_plan_proposals"), 1);
  assert.doesNotMatch(JSON.stringify(modelCalls), /private|includeRecovery|gcal|calendar/iu);
  assert.doesNotMatch(timeManager.store.db.prepare("SELECT proposal_json FROM day_plan_proposals").get().proposal_json,
    /Use the first available time|Private calendar notes/);
  const reopened = open();
  const restored = host(reopened);
  assert.deepEqual((await restored.handle(request)).proposal, draft.proposal);
  assert.equal(modelCalls.length, 1);
  assert.equal((await host(reopened, "other").handle(confirm(draft))).status, "not_found");
  const first = await restored.handle(confirm(draft));
  assert.equal(first.status, "applied");
  assert.equal(first.receipt.verified, true);
  assert.equal(first.receipt.planRevision, 1);
  assert.equal(first.receipt.savedBlocks, 2);
  assert.deepEqual((await host(open()).handle(confirm(draft, "retry"))).receipt, first.receipt);
  assert.equal(rows(reopened, "tasks"), 2);
  assert.deepEqual(reopened.listTasks().tasks.map(({ estimateUnit }) => estimateUnit), ["minute", "minute"]);
  assert.equal(rows(reopened, "daily_plans"), 1);
  assert.equal(rows(reopened, "fixed_blocks"), 1);
  assert.deepEqual(reopened.listFixedBlocks({ date }), calendar.blocks);
  assert.equal(reopened.getDailyPlan({ date }).revision, 1);
  assert.deepEqual(reopened.getDailyPlan({ date }).plan.blocks.map(({ startMinute, endMinute }) => [startMinute, endMinute]),
    [[600, 630], [630, 675]]);
  assert.equal((await restored.handle(propose({ text: "Changed request" }))).status, "invalid");
});

test("a newly mirrored cross-date event invalidates approval and a resubmitted draft can apply", async (t) => {
  const { timeManager, host, open } = fixture(t);
  const draft = await host().handle(propose());
  assert.equal(draft.status, "proposed");
  timeManager.syncCalendarBlocks({ events: [{
    eventId: "late-import", title: "Overnight install", startAt: "2027-03-17T23:00:00Z",
    endAt: `${date}T09:30:00Z`,
  }] });
  const rejected = await host(open()).handle(confirm(draft));
  assert.equal(rejected.status, "stale");
  assert.equal(rejected.reason, "fixed_conflict");
  assert.deepEqual(rejected.conflict, {
    title: "Inspect lamps", start: "09:00", end: "09:30", fixedTitle: "Overnight install",
    fixedStart: "2027-03-17 23:00", fixedEnd: "09:30",
  });
  assert.equal(rows(timeManager, "daily_plans"), 0);
  assert.equal(rows(timeManager, "tasks"), 0);
  const retry = await host().handle(confirm(draft, "new-confirmation-id"));
  assert.deepEqual(retry.conflict, rejected.conflict);
  const updated = await host().handle(propose({ id: "proposal-2" }));
  assert.equal(updated.status, "proposed");
  assert.equal(updated.proposal.blocks[0].start, "09:30");
  assert.equal((await host(open()).handle(confirm(updated))).status, "applied");
});

test("a concurrent plan write rejects stale approval without adding tasks", async (t) => {
  const { timeManager, host, open } = fixture(t);
  const draft = await host().handle(propose());
  open().setDailyPlan({ date, intent: "Other plan", blocks: [{ title: "Rest", startMinute: 660, endMinute: 690 }] });
  const reviewed = timeManager.getDailyPlan({ date });
  const result = await host().handle(confirm(draft));
  assert.equal(result.status, "stale");
  assert.equal(result.reason, "plan_changed");
  assert.deepEqual(timeManager.getDailyPlan({ date }), reviewed);
  assert.equal(rows(timeManager, "tasks"), 0);
});

test("a failed plan insert rolls back tasks and leaves the same approval retryable", async (t) => {
  const { timeManager, host } = fixture(t);
  const draft = await host().handle(propose());
  timeManager.store.db.exec(`CREATE TRIGGER reject_fixture_plan BEFORE INSERT ON daily_plans
    BEGIN SELECT RAISE(ABORT, 'Synthetic failure'); END`);
  assert.equal((await host().handle(confirm(draft))).status, "unavailable");
  assert.equal(rows(timeManager, "daily_plans"), 0);
  assert.equal(rows(timeManager, "tasks"), 0);
  assert.equal(timeManager.store.db.prepare("SELECT receipt_json FROM day_plan_proposals").get().receipt_json, null);
  timeManager.store.db.exec("DROP TRIGGER reject_fixture_plan");
  assert.equal((await host().handle(confirm(draft))).status, "applied");
  assert.equal(rows(timeManager, "tasks"), 2);
});

test("completed blocks survive full-day replacement and a dated deferral persists without changing a later day's plan", async (t) => {
  const { timeManager, host, open } = fixture(t);
  const completed = timeManager.createTask({ title: "Finished install" });
  const previous = { title: completed.title, taskId: completed.id, startMinute: 540, endMinute: 600, note: "Original note" };
  timeManager.completeTask({ taskId: completed.id });
  timeManager.setDailyPlan({ date, intent: "Earlier work", blocks: [previous] });
  const draft = await host().handle(propose());
  assert.equal(draft.status, "proposed");
  assert.equal(draft.proposal.blocks[0].start, "10:00");
  assert.deepEqual(draft.proposal.retainedBlocks, [{ title: completed.title, start: "09:00", end: "10:00" }]);
  assert.equal((await host(open()).handle(confirm(draft))).status, "applied");
  const before = timeManager.getDailyPlan({ date });
  assert.deepEqual(before.plan.blocks[0], previous);

  const parked = await host().handle(propose({
    id: "park", todos: [{ title: "Order supplies", estimatedMinutes: 15, deferUntil: "2027-03-20" }],
  }));
  assert.equal(parked.status, "proposed");
  assert.equal(parked.proposal.replaceDailyPlan, false);
  assert.equal(parked.proposal.unscheduled[0].reason, "deferred");
  assert.equal((await host().handle(confirm(parked))).status, "applied");
  assert.deepEqual(timeManager.getDailyPlan({ date }), before);
  assert.equal(timeManager.listTasks().tasks.find(({ title }) => title === "Order supplies").deferUntil, "2027-03-20");
});

test("opted-in history visibly reserves room for implicit estimates without rewriting saved estimates", async (t) => {
  const { timeManager, host, modelCalls } = fixture(t);
  timeManager.upsertHealthLog({ date, light_sleep_min: 300, hrv: 512, notes: "Private health notes" });
  for (let index = 0; index < 5; index += 1) {
    const day = 10 + index;
    const { id } = timeManager.createTask({ title: `Private historical task ${index}`, estimatedMinutes: 30 });
    const { id: sessionId } = timeManager.startSession({ taskId: id, mode: "pomo", startedAt: `2027-03-${day}T09:00:00Z` });
    timeManager.stopSession({ sessionId, endedAt: `2027-03-${day}T09:45:00Z` });
    timeManager.completeTask({ taskId: id });
  }
  const old = timeManager.createTask({ title: "Inspect lamps", estimatedMinutes: 30 });
  const todos = ["Inspect lamps", { title: "Prepare labels", estimatedMinutes: 20 }];
  const noOptIn = await host().handle(propose({ todos }));
  assert.equal(noOptIn.proposal.blocks[0].end, "09:30");
  assert.equal(Object.hasOwn(modelCalls[0], "memory"), false);
  assert.equal(Object.hasOwn(modelCalls[0], "recovery"), false);
  const advice = await host().handle(propose({ id: "advisory", todos, includeMemory: true, includeRecovery: true }));
  assert.equal(advice.status, "proposed");
  assert.deepEqual(advice.proposal.context.estimateHistory, { sampleCount: 5, observedToEstimatedRatio: 1.5 });
  assert.deepEqual(advice.proposal.blocks.map(({ start, end, estimatedMinutes, bufferMinutes }) =>
    [start, end, estimatedMinutes, bufferMinutes]), [["09:00", "09:45", 30, 15], ["09:45", "10:05", 20, 0]]);
  assert.equal(modelCalls[1].recovery.pacing, "lower");
  assert.doesNotMatch(JSON.stringify(modelCalls), /Private|512|sleep_min|hrv/iu);
  assert.equal((await host().handle(confirm(advice))).status, "applied");
  const saved = timeManager.listTasks().tasks.find(({ id }) => id === old.id);
  assert.equal(saved.estimatedMinutes, 30);
});

test("invalid model references produce no durable proposal and implicit dates do not break delivery replay", async (t) => {
  const invalidFixture = fixture(t, { blocks: [{ task: 9, start: "09:00" }] });
  assert.equal((await invalidFixture.host().handle(propose())).status, "invalid_proposal");
  assert.equal(rows(invalidFixture.timeManager, "day_plan_proposals"), 0);
  assert.equal(rows(invalidFixture.timeManager, "tasks"), 0);
  const { host, setNow, modelCalls } = fixture(t);
  const request = propose({ date: undefined });
  const draft = await host().handle(request);
  setNow("2027-03-19T00:01:00Z");
  assert.deepEqual((await host().handle(request)).proposal, draft.proposal);
  assert.equal(modelCalls.length, 1);
});

const replan = (options = {}) => ({
  id: "afternoon-1", type: "propose_plan", scope: "window", date, dayStart: "12:00", dayEnd: "18:00",
  ...options,
});

function seedReplan(timeManager) {
  const task = (title, startMinute, endMinute, fields = {}) => ({
    title, taskId: timeManager.createTask({ title, estimatedMinutes: 25 }).id, startMinute, endMinute, ...fields,
  });
  const morning = task("Morning work", 540, 600, { key: "morning" });
  const crossing = task("Lunch handoff", 705, 735, { key: "crossing", note: "Keep intact" });
  const elapsed = task("Already started", 750, 770, { key: "elapsed" });
  const active = task("Paint touch-ups", 780, 825, { key: "active", color: "teal" });
  const lamps = task("Inspect lamps", 835, 865, { key: "lamps", workspaceFacts: { preserve: true } });
  const done = task("Proof done", 900, 915, { key: "done", note: "Done material" });
  const labels = task("Prepare labels", 945, 980, { key: "labels", note: "Keep this note" });
  const evening = task("Evening work", 1080, 1110, { key: "evening" });
  timeManager.completeTask({ taskId: done.taskId });
  timeManager.setDailyPlan({ date, intent: "Keep this plan metadata", blocks: [morning, crossing, elapsed, active, lamps, done, labels, evening] });
  return { morning, crossing, elapsed, active, lamps, done, labels, evening };
}

test("window approval preserves surrounding, completed and active blocks and never changes task or timer rows", async (t) => {
  const { timeManager, open, host, modelCalls, setNow } = fixture(t, {
    blocks: [{ task: 1, start: "13:20" }, { task: 2, start: "15:45" }],
  });
  setNow(`${date}T13:05:11Z`);
  const saved = seedReplan(timeManager);
  const timer = timeManager.startSession({ taskId: saved.active.taskId, mode: "pomo", plannedMinutes: 75, startedAt: `${date}T13:00:00Z` });
  const { blocks: fixed } = timeManager.syncCalendarBlocks({ events: [{
    eventId: "scoped-calendar", title: "Installed fixed event", startAt: `${date}T15:15:00Z`, endAt: `${date}T15:45:00Z`,
  }] });
  const before = timeManager.getDailyPlan({ date });
  const timerBefore = timeManager.store.getSession(timer.id);
  const tasksBefore = timeManager.listTasks({ includeCompleted: true });
  const request = replan({ text: "Keep the timing around the afternoon commitment." });
  const draft = await host().handle(request);
  assert.equal(draft.status, "proposed");
  assert.equal(draft.proposal.scope, "window");
  assert.deepEqual(draft.proposal.window, { start: "12:00", end: "18:00" });
  assert.equal(draft.proposal.availableFrom, "13:06");
  assert.equal(draft.proposal.replaceDailyPlan, false);
  assert.deepEqual(draft.proposal.activeTimer, { title: "Paint touch-ups", start: "13:00", end: "14:15" });
  assert.deepEqual(draft.proposal.retainedBlocks.map(({ title }) => title),
    [saved.morning, saved.crossing, saved.elapsed, saved.active, saved.done, saved.evening].map(({ title }) => title));
  assert.deepEqual(draft.proposal.blocks.map(({ title, start, end }) => [title, start, end]), [
    ["Inspect lamps", "14:15", "14:45"], ["Prepare labels", "15:45", "16:20"],
  ]);
  assert.deepEqual(modelCalls[0].tasks.map(({ title, currentStart, planningMinutes }) => [title, currentStart, planningMinutes]),
    [["Inspect lamps", "13:55", 30], ["Prepare labels", "15:45", 35]]);
  assert.deepEqual(timeManager.getDailyPlan({ date }), before);
  const reopened = open();
  const applied = await host(reopened).handle(confirm(draft));
  assert.equal(applied.status, "applied");
  assert.equal(applied.receipt.scope, "window");
  assert.equal(applied.receipt.changed, true);
  assert.deepEqual(applied.receipt.changedTasks, []);
  assert.equal(applied.receipt.planRevision, before.revision + 1);
  const persisted = reopened.getDailyPlan({ date });
  assert.equal(persisted.plan.intent, before.plan.intent);
  const byKey = (key) => persisted.plan.blocks.find((block) => block.key === key);
  for (const entry of [saved.morning, saved.crossing, saved.elapsed, saved.active, saved.done, saved.evening]) {
    assert.deepEqual(byKey(entry.key), entry);
  }
  assert.deepEqual(byKey("lamps"), { ...saved.lamps, startMinute: 855, endMinute: 885 });
  assert.deepEqual(byKey("labels"), saved.labels);
  assert.deepEqual(reopened.listTasks({ includeCompleted: true }), tasksBefore);
  assert.deepEqual(reopened.store.getSession(timer.id), timerBefore);
  assert.deepEqual(reopened.listFixedBlocks({ date }), fixed);
  assert.deepEqual((await host(open()).handle(confirm(draft, "retry-window"))).receipt, applied.receipt);
});

test("a selected window subset leaves other editable saved blocks in their original slots", async (t) => {
  const { timeManager, host } = fixture(t, { blocks: [{ task: 1, start: "13:55" }] });
  const { lamps, labels } = seedReplan(timeManager);
  const draft = await host().handle(replan({ todos: [labels.title] }));
  assert.equal(draft.status, "proposed");
  assert.deepEqual(draft.proposal.blocks.map(({ title }) => title), [labels.title]);
  assert.ok(draft.proposal.retainedBlocks.some(({ title }) => title === lamps.title));
  assert.equal((await host().handle(confirm(draft))).status, "applied");
  assert.deepEqual(timeManager.getDailyPlan({ date }).plan.blocks.find(({ key }) => key === "lamps"), lamps);
  assert.equal((await host().handle(replan({ id: "outside", todos: ["Evening work"] }))).status, "invalid");
});

test("a new active timer refuses scoped approval with a concrete conflict and keeps its terminal receipt", async (t) => {
  const { timeManager, open, host } = fixture(t, { blocks: [{ task: 1, start: "14:00" }] });
  const { lamps, morning } = seedReplan(timeManager);
  const draft = await host().handle(replan({ todos: [lamps.title] }));
  assert.equal(draft.status, "proposed");
  const before = timeManager.getDailyPlan({ date });
  const timer = open().startSession({ taskId: morning.taskId, mode: "pomo", plannedMinutes: 40, startedAt: `${date}T13:50:00Z` });
  const rejection = await host(open()).handle(confirm(draft));
  assert.equal(rejection.reason, "active_timer_conflict");
  assert.deepEqual(rejection.conflict, {
    title: lamps.title, start: "14:00", end: "14:30", timerTitle: morning.title, timerStart: "13:50", timerEnd: "14:30",
  });
  assert.deepEqual(timeManager.getDailyPlan({ date }), before);
  assert.equal(timeManager.store.getActiveSession().id, timer.id);
  timeManager.stopSession({ sessionId: timer.id, endedAt: `${date}T14:00:00Z` });
  const replay = await host(open()).handle(confirm(draft, "another-retry"));
  assert.deepEqual(replay.conflict, rejection.conflict);
  assert.deepEqual(timeManager.getDailyPlan({ date }), before);
});

test("an open-ended timer blocks a new draft and a late calendar change refuses confirmation", async (t) => {
  const { timeManager, host, modelCalls, open } = fixture(t, { blocks: [{ task: 1, start: "14:00" }] });
  const { lamps } = seedReplan(timeManager);
  const timer = timeManager.startSession({ mode: "stopwatch", startedAt: `${date}T13:55:00Z` });
  const request = replan({ todos: [lamps.title] });
  const openEnded = await host().handle(request);
  assert.equal(openEnded.status, "conflict");
  assert.equal(openEnded.reason, "active_timer_open");
  assert.equal(openEnded.conflict.timerEnd, null);
  assert.equal(modelCalls.length, 0);
  assert.equal(rows(timeManager, "day_plan_proposals"), 0);
  timeManager.stopSession({ sessionId: timer.id, endedAt: `${date}T14:00:00Z` });
  const draft = await host().handle(request);
  assert.equal(draft.status, "proposed");
  const before = timeManager.getDailyPlan({ date });
  open().syncCalendarBlocks({ events: [{
    eventId: "late-calendar", title: "Unexpected review", startAt: `${date}T14:15:00Z`, endAt: `${date}T14:45:00Z`,
  }] });
  const result = await host(open()).handle(confirm(draft));
  assert.equal(result.reason, "fixed_conflict");
  assert.equal(result.conflict.fixedTitle, "Unexpected review");
  assert.deepEqual(timeManager.getDailyPlan({ date }), before);
});

test("approval refuses a proposed start that already elapsed after draft generation", async (t) => {
  const { timeManager, host, setNow } = fixture(t, { blocks: [{ task: 1, start: "14:00" }] });
  const { lamps } = seedReplan(timeManager);
  const draft = await host().handle(replan({ todos: [lamps.title] }));
  assert.equal(draft.status, "proposed");
  const before = timeManager.getDailyPlan({ date });
  setNow(`${date}T14:00:01Z`);
  const result = await host().handle(confirm(draft));
  assert.equal(result.reason, "window_elapsed");
  assert.deepEqual(timeManager.getDailyPlan({ date }), before);
});
