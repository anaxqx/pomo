const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  TimeManagerPollerState,
  buildTimeManagerTriggerMessage,
  buildQuickActionNudge,
  countUntrackedNudgesToday,
  evaluateTimeManagerRules,
  isRuleSuppressedForLocalDay,
} = require("../src/app/time-manager-poller");

const NOW = new Date("2026-05-25T18:30:00.000Z");

test("time manager poller detects overdue breaks", () => {
  const triggers = evaluateTimeManagerRules({
    status: {
      active: {
        mode: "short_break",
        startAt: "2026-05-25T18:20:00.000Z",
        elapsedSeconds: 600,
        plannedMinutes: 5,
      },
    },
    tasks: [],
    today: { actual: [] },
  }, { breakOverdueMinutes: 3 }, NOW);

  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].key, "break_overdue");
});

test("time manager poller detects drift and idle open tasks", () => {
  const drift = evaluateTimeManagerRules({
    status: {
      active: {
        mode: "drift",
        startAt: "2026-05-25T18:00:00.000Z",
        elapsedSeconds: 1800,
        plannedMinutes: 0,
      },
    },
    tasks: [],
    today: { actual: [] },
  }, { driftOverdueMinutes: 10 }, NOW);
  assert.equal(drift[0].key, "drift_overdue");

  const idle = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [{
      id: "task-1",
      title: "Read",
      createdAt: "2026-05-25T18:00:00.000Z",
      completedAt: null,
      hiddenAt: null,
      deletedAt: null,
    }],
    today: { actual: [] },
  }, { idleWithTasksMinutes: 20 }, NOW);
  assert.equal(idle[0].key, "idle_with_open_tasks");
});

test("parked tasks do not arm idle or missing-plan nudges until their date", () => {
  const parkedTask = {
    id: "task-1",
    title: "Sort flat stuff",
    createdAt: "2026-05-23T18:00:00.000Z",
    completedAt: null,
    hiddenAt: null,
    deletedAt: null,
    deferUntil: "2026-05-26",
  };
  const triggers = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [parkedTask],
    today: { date: "2026-05-25", plan: null, actual: [] },
    fixedBlocks: [],
  }, { idleWithTasksMinutes: 20, timeZone: "UTC" }, NOW);
  assert.deepEqual(triggers, []);

  const dueDay = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [parkedTask],
    today: { date: "2026-05-26", plan: null, actual: [] },
    fixedBlocks: [],
  }, { idleWithTasksMinutes: 20, timeZone: "UTC" }, new Date("2026-05-26T12:30:00.000Z"));
  assert.ok(dueDay.some((trigger) => trigger.key === "idle_with_open_tasks"));
});

test("open-task nudges ignore a parent when all remaining leaf work is parked", () => {
  const parent = { id: "parent", title: "Deliver report", createdAt: "2026-05-23T18:00:00.000Z", completedAt: null, childCount: 2 };
  const done = { id: "done", parentTaskId: "parent", completedAt: "2026-05-24T12:00:00.000Z", childCount: 0 };
  const parked = { id: "parked", parentTaskId: "parent", createdAt: "2026-05-23T18:00:00.000Z", completedAt: null, deferUntil: "2026-05-26", childCount: 0 };
  const context = { status: { active: null }, tasks: [parent, done, parked], today: { date: "2026-05-25", plan: null, actual: [] }, fixedBlocks: [] };
  const rules = { idleWithTasksMinutes: 20, timeZone: "UTC" };
  assert.deepEqual(evaluateTimeManagerRules(context, rules, NOW), []);
  const due = evaluateTimeManagerRules(context, rules, new Date("2026-05-26T12:30:00.000Z"));
  assert.ok(due.some((trigger) => trigger.key === "idle_with_open_tasks"));
});

test("idle-with-open-tasks stays quiet during the late-night window", () => {
  const context = {
    status: { active: null },
    tasks: [{
      id: "task-1",
      title: "Read",
      createdAt: "2026-05-25T18:00:00.000Z",
      completedAt: null,
      hiddenAt: null,
      deletedAt: null,
    }],
    today: { actual: [] },
  };
  const lateNight = evaluateTimeManagerRules(
    context,
    { idleWithTasksMinutes: 20, timeZone: "UTC" },
    new Date("2026-05-26T00:30:00.000Z"),
  );
  assert.deepEqual(lateNight.filter((trigger) => trigger.key === "idle_with_open_tasks"), []);
});

test("small daytime estimate misses stay silent; material overruns interrupt", () => {
  const context = {
    status: {
      active: {
        mode: "pomo",
        taskId: "task-1",
        startAt: "2026-05-25T18:00:00.000Z",
        elapsedSeconds: 1800,
        plannedMinutes: 25,
        task: {
          id: "task-1",
          title: "Draft",
          completedSeconds: 1800,
          estimatedMinutes: 50,
        },
      },
    },
    tasks: [],
    today: { actual: [] },
  };
  const smallMiss = evaluateTimeManagerRules(context, {
    taskOverEstimateMinutes: 5,
    interruptOverEstimateMinutes: 25,
    timeZone: "UTC",
  }, NOW);
  assert.equal(smallMiss.some((trigger) => trigger.key === "task_over_estimate:task-1"), false);

  context.status.active.elapsedSeconds = 3000;
  const triggers = evaluateTimeManagerRules(context, {
    taskOverEstimateMinutes: 5,
    interruptOverEstimateMinutes: 25,
    timeZone: "UTC",
  }, NOW);

  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].key, "task_over_estimate:task-1");
  assert.equal(triggers[0].tier, "interrupt");
  assert.match(triggers[0].reason, /Draft/);
  assert.doesNotMatch(triggers[0].reason, /Task|against|over by/);
});

test("accepted plan suppresses idle nudges before focus and during life blocks", () => {
  const task = {
    id: "task-1",
    title: "Check poster dimensions",
    createdAt: "2026-05-25T08:00:00.000Z",
    completedAt: null,
    hiddenAt: null,
    deletedAt: null,
  };
  const plan = {
    id: "plan-1",
    plan: {
      blocks: [
        { title: "Church and lunch", startAt: "2026-05-25T09:00:00Z", endAt: "2026-05-25T13:00:00Z", kind: "commitment" },
        { title: "Check poster dimensions", startAt: "2026-05-25T14:00:00Z", endAt: "2026-05-25T15:00:00Z", kind: "focus", taskId: "task-1" },
      ],
    },
  };
  for (const at of ["2026-05-25T08:30:00Z", "2026-05-25T10:30:00Z", "2026-05-25T13:30:00Z"]) {
    const triggers = evaluateTimeManagerRules({
      status: { active: null },
      tasks: [task],
      today: { date: "2026-05-25", plan, actual: [] },
      fixedBlocks: [],
    }, { idleWithTasksMinutes: 20, timeZone: "UTC" }, new Date(at));
    assert.equal(triggers.some((trigger) => trigger.key === "idle_with_open_tasks"), false, at);
  }
});

test("accepted focus block starts the idle clock at its own start", () => {
  const triggers = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [{
      id: "task-1",
      title: "Check poster dimensions",
      createdAt: "2026-05-25T08:00:00.000Z",
      completedAt: null,
      hiddenAt: null,
      deletedAt: null,
    }],
    today: {
      date: "2026-05-25",
      plan: { plan: { blocks: [{
        title: "Check poster dimensions",
        startAt: "2026-05-25T14:00:00Z",
        endAt: "2026-05-25T15:00:00Z",
        kind: "focus",
        taskId: "task-1",
      }] } },
      actual: [],
    },
    fixedBlocks: [],
  }, { idleWithTasksMinutes: 20, timeZone: "UTC" }, new Date("2026-05-25T14:25:00Z"));
  assert.ok(triggers.some((trigger) => trigger.key === "idle_with_open_tasks"));
});

test("time manager poller prompts for a missing daily plan in the morning", () => {
  const triggers = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [{ id: "task-1", title: "Write", completedAt: null, hiddenAt: null, deletedAt: null }],
    today: { date: "2026-05-25", plan: null, actual: [] },
    fixedBlocks: [],
  }, { timeZone: "UTC", idleWithTasksMinutes: 999 }, new Date("2026-05-25T10:00:00Z"));

  assert.equal(triggers[0].key, "missing_daily_plan:2026-05-25");
});

test("time manager poller detects an upcoming fixed block", () => {
  const triggers = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", plan: { id: "plan-1" }, actual: [] },
    fixedBlocks: [{ id: "block-1", title: "Meeting", startAt: "2026-05-25T10:10:00Z" }],
  }, { timeZone: "UTC" }, new Date("2026-05-25T10:00:00Z"));

  assert.equal(triggers[0].key, "fixed_block_due:block-1");
});

test("time manager poller state cools down repeated rule triggers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-time-poller-test-"));
  const state = new TimeManagerPollerState({ filePath: path.join(dir, "poller-state.json") });

  assert.equal(state.isCoolingDown("drift_overdue", NOW, 30), false);
  state.markTriggered("drift_overdue", NOW);
  assert.equal(state.isCoolingDown("drift_overdue", new Date("2026-05-25T18:45:00.000Z"), 30), true);
  assert.equal(state.isCoolingDown("drift_overdue", new Date("2026-05-25T19:01:00.000Z"), 30), false);
});

test("time manager trigger message gives the agent queryable context", () => {
  const text = buildTimeManagerTriggerMessage({
    trigger: { key: "drift_overdue", reason: "Drift has been active for 30m." },
    context: {
      status: { active: null },
      today: { actual: [{ mode: "pomo", endAt: "2026-05-25T18:00:00.000Z", actualSeconds: 1500 }] },
      tasks: [{
        title: "Read",
        completedAt: null,
        hiddenAt: null,
        deletedAt: null,
        completedPomos: 1,
        estimatedPomos: 2,
        completedMinutes: 25,
        estimatedMinutes: 50,
        project: { name: "Study" },
      }],
    },
    config: { timeZone: "America/New_York" },
    now: NOW,
  });

  assert.match(text, /Time-management rule triggered/);
  assert.match(text, /mcp__cyberboss_tools__cyberboss_call.*op now/);
  assert.match(text, /Read \[Study\]/);
});

test("buildQuickActionNudge maps tiers to button sets", () => {
  const { buildQuickActionNudge } = require("../src/app/time-manager-poller");

  const light = buildQuickActionNudge({
    trigger: { key: "task_over_estimate:abc", tier: "light", reason: "over by 6m" },
    context: { status: { active: { task: { title: "Read" } } } },
  });
  assert.equal(light.actions.length, 0);
  assert.match(light.text, /over by 6m/);

  const interrupt = buildQuickActionNudge({
    trigger: { key: "task_over_estimate:abc", tier: "interrupt", reason: "over by 30m" },
    context: { status: { active: { task: { title: "Read" } } } },
  });
  const interruptVerbs = interrupt.actions.map((action) => action.verb);
  assert.ok(interruptVerbs.includes("done"));
  assert.ok(interruptVerbs.includes("switch"));
  assert.ok(interruptVerbs.includes("talk"));

  const wrapup = buildQuickActionNudge({
    trigger: { key: "task_over_estimate:abc", tier: "wrapup", reason: "over by 30m" },
    context: { status: { active: { task: { title: "Read" } } } },
  });
  assert.ok(wrapup.actions.map((action) => action.verb).includes("stop"));
  assert.match(wrapup.text, /Read/);

  const plan = buildQuickActionNudge({
    trigger: { key: "missing_daily_plan:2026-07-17", tier: "interrupt", reason: "no plan" },
    context: {},
  });
  assert.ok(plan.actions.map((action) => action.verb).includes("plan"));
});

test("idle pooled nudge receives a real open-task name", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nudge-pool-name-"));
  const { NudgePool } = require("../src/core/nudge-pool");
  const pool = new NudgePool({ filePath: path.join(dir, "pool.json") });
  pool.save({ messages: { "idle_with_open_tasks:interrupt": ["我来确认一下：{task} 是今天还要做吗？"] } });
  const nudge = buildQuickActionNudge({
    trigger: { key: "idle_with_open_tasks", tier: "interrupt", reason: "idle" },
    context: {
      status: { active: null },
      today: { date: "2026-05-25", plan: null },
      tasks: [{ id: "task-1", title: "Check poster dimensions", completedAt: null }],
    },
    nudgePool: pool,
  });
  assert.match(nudge.text, /Check poster dimensions/);
  assert.doesNotMatch(nudge.text, /\{task\}/);
});

test("untracked presence triggers on the absence of a record, not on audio", () => {
  const base = {
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", actual: [] },
    fixedBlocks: [],
    untrackedMinutes: Infinity,
  };

  // Silent work still counts: audio was never the point.
  const silent = evaluateTimeManagerRules({
    ...base,
    presence: {
      presence: { value: "active" },
      present_minutes_recent: 45,
      sustained_audio_minutes: 0,
      audio_density_percent: 0,
    },
  }, {}, NOW).find((c) => c.key === "untracked_presence");
  assert.ok(silent, "silent untracked work must still be noticed");
  assert.equal(silent.withMedia, false);
  assert.ok(!/音频/.test(silent.reason));

  // With audio it says so, as description rather than as the reason.
  const noisy = evaluateTimeManagerRules({
    ...base,
    presence: {
      presence: { value: "active" },
      present_minutes_recent: 45,
      sustained_audio_minutes: 20,
      audio_density_percent: 80,
    },
  }, {}, NOW).find((c) => c.key === "untracked_presence");
  assert.equal(noisy.withMedia, true);
  assert.match(noisy.reason, /音频/);
});

test("just arriving at the machine is not untracked drift", () => {
  const triggers = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", actual: [] },
    fixedBlocks: [],
    untrackedMinutes: Infinity,
    presence: { presence: { value: "active" }, present_minutes_recent: 4 },
  }, {}, NOW);
  assert.equal(triggers.some((c) => c.key === "untracked_presence"), false);
});

test("no observer summary is never read as untracked drift", () => {
  const triggers = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", actual: [] },
    fixedBlocks: [],
    untrackedMinutes: Infinity,
  }, {}, NOW);
  assert.equal(triggers.some((c) => c.key === "untracked_presence"), false);
});

test("audio while she is away is not supervision-worthy", () => {
  const triggers = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", actual: [] },
    fixedBlocks: [],
    untrackedMinutes: Infinity,
    presence: {
      presence: { value: "possibly_away" },
      present_minutes_recent: 50,
      sustained_audio_minutes: 40,
    },
  }, {}, NOW);
  assert.equal(triggers.some((c) => c.key === "untracked_presence"), false);
});

test("finishing a pomodoro is never answered with 'nothing recorded'", () => {
  // Real incident 2026-07-30: three tracked pomodoros ending 17:53, and the
  // rule fired at 17:53 — punishing exactly the behavior it encourages.
  for (const untrackedMinutes of [0, 10, 19]) {
    const triggers = evaluateTimeManagerRules({
      status: { active: null },
      tasks: [],
      today: { date: "2026-05-25", actual: [] },
      fixedBlocks: [],
      untrackedMinutes,
      presence: {
        presence: { value: "active" },
        present_minutes_recent: 55,
        sustained_audio_minutes: 40,
        audio_density_percent: 90,
      },
    }, {}, NOW);
    assert.equal(
      triggers.some((c) => c.key === "untracked_presence"),
      false,
      `fired ${untrackedMinutes}m after tracked work ended`
    );
  }
});

test("the reported figure is presence time, not audio time", () => {
  // The rule now measures how long she was around with nothing recorded; audio
  // only decides whether the line mentions it.
  const trigger = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", actual: [] },
    fixedBlocks: [],
    untrackedMinutes: 40,
    presence: {
      presence: { value: "active" },
      present_minutes_recent: 38,
      sustained_audio_minutes: 6,
    },
  }, {}, NOW).find((c) => c.key === "untracked_presence");
  assert.ok(trigger);
  assert.match(trigger.reason, /38m/);
  assert.ok(!/6m/.test(trigger.reason), `audio time leaked into the figure: ${trigger.reason}`);
});

test("reported presence is clipped to the untracked stretch", () => {
  const trigger = evaluateTimeManagerRules({
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", actual: [] },
    fixedBlocks: [],
    untrackedMinutes: 30,
    presence: {
      presence: { value: "active" },
      present_minutes_recent: 59,
      sustained_audio_minutes: 0,
    },
  }, {}, NOW).find((candidate) => candidate.key === "untracked_presence");
  assert.ok(trigger);
  assert.match(trigger.reason, /30m/);
  assert.ok(!/59m/.test(trigger.reason));
});

test("untracked repeat count follows the configured local date, not a rolling window", () => {
  const service = {
    store: {
      listRecentAgentEvents() {
        return [
          { cooldown_key: "rule:untracked_presence", triggered_at: "2026-08-01T03:30:00.000Z" },
          { cooldown_key: "rule:untracked_presence", triggered_at: "2026-08-01T04:30:00.000Z" },
        ];
      },
    },
  };
  const now = new Date("2026-08-01T05:00:00.000Z");
  assert.equal(countUntrackedNudgesToday(service, now, "America/New_York"), 1);
});

test("date-scoped dismiss event suppresses only that local day", () => {
  const keys = new Set(["dismiss:rule:untracked_presence:2026-07-31"]);
  const service = {
    store: {
      countAgentEventsSince(key) {
        return keys.has(key) ? 1 : 0;
      },
    },
  };
  assert.equal(
    isRuleSuppressedForLocalDay(
      service,
      "untracked_presence",
      new Date("2026-08-01T02:00:00.000Z"),
      "America/New_York"
    ),
    true
  );
  assert.equal(
    isRuleSuppressedForLocalDay(
      service,
      "untracked_presence",
      new Date("2026-08-01T14:00:00.000Z"),
      "America/New_York"
    ),
    false
  );
});

test("a repeated nudge escalates instead of resending the same line", () => {
  const presence = {
    presence: { value: "active" },
    present_minutes_recent: 50,
    sustained_audio_minutes: 10,
  };
  const base = {
    status: { active: null },
    tasks: [],
    today: { date: "2026-05-25", actual: [] },
    fixedBlocks: [],
    untrackedMinutes: Infinity,
    presence,
  };
  const first = evaluateTimeManagerRules({ ...base, untrackedNudgesToday: 0 }, {}, NOW)
    .find((c) => c.key === "untracked_presence");
  const third = evaluateTimeManagerRules({ ...base, untrackedNudgesToday: 2 }, {}, NOW)
    .find((c) => c.key === "untracked_presence");
  assert.equal(first.tier, "light");
  assert.equal(third.tier, "interrupt");

  const firstNudge = buildQuickActionNudge({ trigger: first, context: { status: { active: null } } });
  const thirdNudge = buildQuickActionNudge({ trigger: third, context: { status: { active: null } } });
  assert.notEqual(firstNudge.text, thirdNudge.text);
  assert.match(thirdNudge.actions.map((a) => a.label).join(" "), /今天就这样/);
  assert.ok(thirdNudge.actions.some((action) => action.verb === "dismiss_day"));
  // Escalation raises directness, never shaming.
  assert.ok(!/懒|没救|又来了|不像话/.test(thirdNudge.text));
});

test("the nudge asks what she is doing and offers a work escape hatch", () => {
  const nudge = buildQuickActionNudge({
    trigger: { key: "untracked_presence", tier: "light", reason: "你在电脑前差不多 45m 了，这段时间没有任何计时记录。" },
    context: { status: { active: null } },
  });
  const labels = nudge.actions.map((action) => action.label).join(" ");
  assert.match(labels, /在工作/);
  assert.match(labels, /开个计时/);
  assert.ok(!/浪费|又在|别再/.test(nudge.text), "wording must not scold");
});
