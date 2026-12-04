const test = require("node:test");
const assert = require("node:assert/strict");

const { ProjectToolHost } = require("../src/tools/tool-host");

function createHost() {
  return new ProjectToolHost({
    services: {
      diary: {
        async append(args) {
          return { filePath: "/tmp/diary.md", ...args };
        },
      },
      reminder: {
        async create(args) {
          return { id: "reminder-1", ...args };
        },
      },
      system: {
        queueMessage(args) {
          return { id: "system-1", ...args };
        },
      },
      lifeSystem: {
        summary({ workspaceRoot }) {
          return { calibration: { status: "needed" }, projects: [], workspaceRoot };
        },
        updateCalibration({ workspaceRoot, calibration }) {
          return { calibration, projects: [], workspaceRoot };
        },
        updateProject({ workspaceRoot, project }) {
          return { projects: [project], workspaceRoot };
        },
        upsertMedia({ workspaceRoot, media }) {
          return { media: { recentCompleted: [media] }, workspaceRoot };
        },
        listMedia({ workspaceRoot, filters }) {
          return { items: [], filters, workspaceRoot };
        },
      },
      habits: {
        list() {
          return { date: "2026-08-01", items: [{ key: "读书", value: "—" }] };
        },
        add(args) {
          return { date: "2026-08-01", items: [{ key: args.name, value: "—" }] };
        },
        mark(args) {
          return { date: args.date || "2026-08-01", items: [{ key: args.habit, value: "✓" }] };
        },
      },
      planning: {
        snapshot(args) {
          return { days: (args.dates || ["2026-08-01", "2026-08-02"]).map((date) => ({ date })) };
        },
        apply(args) {
          return { date: args.date, verified: true, plan: { blocks: args.blocks } };
        },
      },
      weather: {
        async getOutlook(args) {
          return {
            privacy: "coarse_city_only",
            city: "Example City",
            horizonHours: 8,
            mode: args.mode,
            advice: { closeWindows: args.mode === "sleep" },
          };
        },
      },
      channelFile: {
        async sendToCurrentChat(args) {
          return { filePath: args.filePath, userId: args.userId || "user-1" };
        },
      },
      sticker: {
        async listTags() {
          return {
            tags: ["可爱", "无语", "躺平"],
            guidance: "Choose 1-3 tags.",
          };
        },
        async pick(args) {
          return {
            tag: args.tag,
            candidates: [
              { stickerId: "stk_001", desc: "Small cat waving a paw" },
            ],
          };
        },
        async sendToCurrentChat(args) {
          return {
            stickerId: args.stickerId,
            filePath: "/tmp/stk_001.gif",
            delivery: { userId: args.userId || "user-1" },
          };
        },
        async delete(args) {
          return {
            results: args.items.map((item) => ({
              stickerId: item.stickerId,
              filePath: `/tmp/${item.stickerId}.gif`,
              deleted: true,
            })),
            deletedCount: args.items.length,
          };
        },
        async saveFromInbox(args) {
          const hasDuplicate = args.items.some((item) => item.desc === "重复");
          if (hasDuplicate) {
            return {
              createdCount: 0,
              dedupedCount: 1,
              results: [{
                stickerId: "stk_001",
                filePath: "/tmp/stk_001.gif",
                created: false,
                deduped: true,
                tags: ["可爱"],
                desc: "已存在",
              }],
            };
          }
          return {
            createdCount: args.items.length,
            dedupedCount: 0,
            results: args.items.map((item, index) => ({
              stickerId: "stk_001",
              created: true,
              deduped: false,
              tags: item.tags,
              desc: item.desc,
              filePath: `/tmp/stk_00${index + 1}.gif`,
            })),
          };
        },
        async update(args) {
          return {
            results: args.items.map((item) => ({
              stickerId: item.stickerId,
              tags: item.tags,
              desc: item.desc,
              updated: true,
            })),
            updatedCount: args.items.length,
          };
        },
      },
      timeline: {
        async read(args) {
          return {
            data: {
              date: args.date,
              exists: true,
              eventCount: 1,
              events: [{ id: "evt-1" }],
            },
          };
        },
        async listCategories() {
          return {
            data: {
              categoryCount: 2,
              categories: [{ id: "work" }, { id: "life" }],
            },
          };
        },
        async listProposals(args) {
          return {
            data: {
              date: args.date || "",
              proposalCount: 1,
              proposals: [{ id: "proposal-1" }],
            },
          };
        },
        async write(args) {
          return args;
        },
        async build(args) {
          return args;
        },
        async serve(args) {
          return args;
        },
        async dev(args) {
          return args;
        },
        async captureScreenshot(args) {
          return { outputFile: "/tmp/shot.png", ...args };
        },
      },
      timeManager: {
        createTask(args) {
          return {
            id: "task-1",
            title: args.title,
            projectId: "",
            notes: args.notes || "",
            estimatedPomos: args.estimatedPomos || 1,
            deferUntil: args.defer_until || null,
            completedAt: null,
          };
        },
        listTasks() {
          return {
            tasks: [{ id: "task-1", title: "Deep work", completedAt: null }],
          };
        },
        listProjects() {
          return {
            projects: [{ id: "project-1", name: "Study", color: "#4338ca" }],
          };
        },
        createProject(args) {
          return { id: "project-2", name: args.name, color: "#123456" };
        },
        archiveProject(args) {
          return { id: args.projectId, name: "Conference poster", archivedAt: args.archived === false ? null : "2026-09-11T15:00:00.000Z" };
        },
        getSettings() {
          return {
            pomodoroMinutes: 25,
            shortBreakMinutes: 5,
            longBreakMinutes: 15,
          };
        },
        updateSettings(args) {
          return {
            pomodoroMinutes: args.pomodoroMinutes || 25,
            shortBreakMinutes: args.shortBreakMinutes || 5,
            longBreakMinutes: args.longBreakMinutes || 15,
          };
        },
        updateTask(args) {
          return {
            id: args.taskId,
            title: args.title || "Deep work",
            completedAt: args.completed ? "2026-05-25T13:00:00.000Z" : null,
            deferUntil: args.defer_until || null,
          };
        },
        completeTask(args) {
          return {
            id: args.taskId,
            completedAt: args.completed === false ? null : "2026-05-25T13:00:00.000Z",
          };
        },
        hideTask(args) {
          return {
            id: args.taskId,
            hiddenAt: args.hidden === false ? null : "2026-05-25T13:00:00.000Z",
          };
        },
        deleteTask(args) {
          return {
            id: args.taskId,
            deletedAt: "2026-05-25T13:00:00.000Z",
          };
        },
        startSession(args) {
          return {
            id: "session-1",
            mode: args.mode || "pomo",
            taskId: args.taskId || "",
            active: true,
          };
        },
        stopSession() {
          return {
            id: "session-1",
            mode: "pomo",
            active: false,
          };
        },
        deleteSession(args) {
          return {
            id: args.sessionId,
            deletedAt: "2026-05-25T13:30:00.000Z",
          };
        },
        pauseSession() {
          return {
            id: "session-1",
            mode: "pomo",
            active: true,
            pausedAt: "2026-05-25T13:05:00.000Z",
          };
        },
        resumeSession() {
          return {
            id: "session-1",
            mode: "pomo",
            active: true,
            pausedAt: null,
            pausedSeconds: 60,
          };
        },
        getStatus() {
          return {
            state: "running",
            active: { id: "session-1", mode: "pomo" },
          };
        },
        getTodayTimeline(args) {
          return {
            date: args.date || "2026-05-25",
            actual: [{ id: "session-1", mode: "pomo" }],
            active: null,
          };
        },
      },
      whereabouts: {
        getSnapshot(args) {
          return {
            privacyMode: "semantic_places_only",
            currentStay: { placeTag: "work" },
            recentStays: [{ placeTag: "home" }],
            recentMovementEvents: [{ fromPlaceTag: "home", toPlaceTag: "work" }],
            ...args,
          };
        },
        getCurrentStayForOutput() {
          return { placeTag: "work", enteredAtLocal: "2026-04-22 09:00:00" };
        },
        getRecentStaysForOutput(args) {
          return {
            currentStay: { placeTag: "work" },
            recentStays: [{ placeTag: "home" }],
            limit: args.limit,
          };
        },
        getRecentMovesForOutput(args) {
          return {
            currentStay: { placeTag: "work" },
            recentMovementEvents: [{ fromPlaceTag: "home", toPlaceTag: "work" }],
            limit: args.limit,
          };
        },
        getSummary(args) {
          return {
            range: args.range || "day",
            stayCount: 2,
            moveCount: 1,
            mobilityState: { state: "staying" },
            knownPlaces: [{ placeTag: "home", durationText: "2h" }],
            batteryTrend: { sampleCount: 2, deltaPercent: -45 },
          };
        },
        appendPoint(args) {
          return {
            point: { id: "point-1", ...args },
            currentStay: { address: "Office" },
            movementEvent: null,
          };
        },
      },
    },
    runtimeContextStore: {
      resolveActiveContext() {
        return {};
      },
    },
  });
}

test("tool host rejects legacy timeline write CLI-shaped fields", async () => {
  const host = createHost();
  await assert.rejects(async () => {
    await host.invokeTool("cyberboss_timeline_write", {
      date: "2026-04-21",
      events: [],
      eventsJson: "{\"events\":[]}",
    }, {});
  }, /input\.eventsJson is not allowed/);
});

test("tool host exposes structured timeline read tools", async () => {
  const host = createHost();
  const readResult = await host.invokeTool("cyberboss_timeline_read", {
    date: "2026-04-21",
  }, {});
  const categoriesResult = await host.invokeTool("cyberboss_timeline_categories", {}, {});
  const proposalsResult = await host.invokeTool("cyberboss_timeline_proposals", {
    date: "2026-04-21",
  }, {});

  assert.equal(readResult.text, "Timeline day 2026-04-21: 1 events.");
  assert.equal(categoriesResult.text, "Timeline categories loaded: 2.");
  assert.equal(proposalsResult.text, "Timeline proposals loaded: 1.");
});

test("tool host validates structured reminder input types", async () => {
  const host = createHost();
  await assert.rejects(async () => {
    await host.invokeTool("cyberboss_reminder_create", {
      text: "ping me",
      delayMinutes: "30",
    }, {});
  }, /input\.delayMinutes must be an integer/);
});

test("tool host accepts wall-clock at and relative delay reminders", async () => {
  const host = createHost();
  const scheduled = await host.invokeTool("cyberboss_reminder_create", {
    text: "sign up for the class",
    at: "2026-08-22 17:30",
  }, {});
  const delayed = await host.invokeTool("cyberboss_reminder_create", {
    text: "check back",
    delay: "90m",
  }, {});

  assert.equal(scheduled.data.at, "2026-08-22 17:30");
  assert.equal(delayed.data.delay, "90m");
});

test("tool host names the accepted fields when input validation fails", async () => {
  const host = createHost();
  await assert.rejects(async () => {
    await host.invokeTool("cyberboss_call", {
      op: "reminder.create",
      args: { text: "ping me", remindAt: "2026-08-22 17:30" },
    }, {});
  }, /input\.remindAt is not allowed\. Accepted fields — required: text; optional: delayMinutes, dueAt, at, delay, userId\./);
});

test("tool host exposes auto-approved habit buttons", async () => {
  const host = createHost();
  const listed = await host.invokeTool("cyberboss_habit", { action: "list" }, {});
  const added = await host.invokeTool("cyberboss_habit", {
    action: "add",
    name: "学语言",
    purpose: "Language learning",
  }, {});
  const marked = await host.invokeTool("cyberboss_habit", {
    action: "mark",
    name: "学语言",
    value: "done",
  }, {});

  assert.equal(listed.text, "Habits loaded: 1.");
  assert.equal(added.text, "Habit added and verified: 学语言");
  assert.equal(marked.text, "Habit marked: 学语言 ✓");
});

test("tool host exposes one-read and one-write planning buttons", async () => {
  const host = createHost();
  const snapshot = await host.invokeTool("cyberboss_planning_snapshot", {
    dates: ["2026-08-01", "2026-08-02"],
  }, {});
  const applied = await host.invokeTool("cyberboss_planning_apply", {
    date: "2026-08-02",
    blocks: [{ title: "Checkpoint", startAt: "14:00", endAt: "14:15" }],
  }, {});

  assert.equal(snapshot.text, "Planning snapshot loaded for 2026-08-01, 2026-08-02.");
  assert.equal(applied.text, "Planning applied and verified for 2026-08-02.");
  assert.equal(applied.data.verified, true);
});

test("tool host creates projects only through the explicit project operation", async () => {
  const host = createHost();
  const result = await host.invokeTool("cyberboss_call", {
    op: "project.create",
    args: { name: "Conference poster" },
  }, {});
  assert.equal(result.data.name, "Conference poster");
  const archived = await host.invokeTool("cyberboss_call", {
    op: "project.archive",
    args: { projectId: result.data.id },
  }, {});
  assert.ok(archived.data.archivedAt);
});

test("tool host exposes sticker tools with compact structured outputs", async () => {
  const host = createHost();
  const tagsResult = await host.invokeTool("cyberboss_sticker_tags", {}, {});
  const pickResult = await host.invokeTool("cyberboss_sticker_pick", {
    tag: "可爱",
    limit: 3,
  }, {});
  const sendResult = await host.invokeTool("cyberboss_sticker_send", {
    stickerId: "stk_001",
  }, {});
  const deleteResult = await host.invokeTool("cyberboss_sticker_delete", {
    items: [{ stickerId: "stk_001" }],
  }, {});
  const saveResult = await host.invokeTool("cyberboss_sticker_save_from_inbox", {
    items: [{
      filePath: "/tmp/inbox/cat.png",
      tags: ["可爱"],
      desc: "小猫歪头卖萌",
    }],
  }, {});
  const duplicateSaveResult = await host.invokeTool("cyberboss_sticker_save_from_inbox", {
    items: [{
      filePath: "/tmp/inbox/cat.png",
      tags: ["可爱"],
      desc: "重复",
    }],
  }, {});
  const updateResult = await host.invokeTool("cyberboss_sticker_update", {
    items: [{
      stickerId: "stk_001",
      tags: ["可爱", "新标签"],
      desc: "改好的描述",
    }],
  }, {});

  assert.equal(tagsResult.text, "Sticker tags loaded: 3.");
  assert.equal(tagsResult.data.tags[0], "可爱");
  assert.equal(pickResult.text, "Sticker candidates loaded: 1.");
  assert.equal(pickResult.data.candidates[0].stickerId, "stk_001");
  assert.equal(sendResult.text, "Sticker sent: stk_001");
  assert.equal(deleteResult.text, "Sticker batch deleted: 1.");
  assert.equal(saveResult.text, "Sticker batch processed: 1 saved, 0 already existed.");
  assert.match(duplicateSaveResult.text, /Do not mention duplicates; just reply normally\./);
  assert.equal(updateResult.text, "Sticker batch updated: 1.");
});

test("tool host accepts structured timeline screenshot input", async () => {
  const host = createHost();
  const result = await host.invokeTool("cyberboss_timeline_screenshot", {
    selector: "timeline",
    range: "day",
    date: "2026-04-21",
    width: 1440,
  }, {});
  assert.equal(result.text, "Timeline screenshot sent: /tmp/shot.png");
  assert.equal(result.data.delivery.filePath, "/tmp/shot.png");
});

test("tool host exposes one compact life-system tool with workspace context", async () => {
  const host = createHost();
  const summary = await host.invokeTool("cyberboss_life_system", {
    action: "summary",
  }, { workspaceRoot: "/vault" });
  const project = await host.invokeTool("cyberboss_life_system", {
    action: "project_update",
    payload: {
      id: "japanese",
      title: "日语",
      status: "waiting_external_plan",
      berryRole: ["提醒复习"],
    },
  }, { workspaceRoot: "/vault" });

  assert.equal(summary.text, "Life system summary loaded.");
  assert.equal(summary.data.workspaceRoot, "/vault");
  assert.equal(project.text, "Life project updated: japanese");
  assert.equal(project.data.projects[0].title, "日语");
});

test("tool host exposes local time manager tools", async () => {
  const host = createHost();
  const created = await host.invokeTool("cyberboss_time_task_create", {
    title: "Deep work",
    estimatedPomos: 2,
    defer_until: "2026-05-26",
  }, {});
  const parked = await host.invokeTool("cyberboss_time_task_update", {
    taskId: "task-1",
    defer_until: "2026-05-27",
  }, {});
  const listed = await host.invokeTool("cyberboss_time_task_list", {}, {});
  const projects = await host.invokeTool("cyberboss_time_project_list", {}, {});
  const settings = await host.invokeTool("cyberboss_time_settings_get", {}, {});
  const updatedSettings = await host.invokeTool("cyberboss_time_settings_update", {
    pomodoroMinutes: 30,
  }, {});
  const started = await host.invokeTool("cyberboss_time_session_start", {
    mode: "pomo",
    taskId: "task-1",
  }, {});
  const status = await host.invokeTool("cyberboss_time_status", {}, {});
  const today = await host.invokeTool("cyberboss_time_today", {
    date: "2026-05-25",
  }, {});
  const paused = await host.invokeTool("cyberboss_time_session_pause", {}, {});
  const resumed = await host.invokeTool("cyberboss_time_session_resume", {}, {});
  const hidden = await host.invokeTool("cyberboss_time_task_hide", {
    taskId: "task-1",
  }, {});
  const deleted = await host.invokeTool("cyberboss_time_task_delete", {
    taskId: "task-1",
  }, {});
  const stopped = await host.invokeTool("cyberboss_time_session_stop", {}, {});
  const deletedSession = await host.invokeTool("cyberboss_time_session_delete", {
    sessionId: "session-1",
  }, {});

  assert.equal(created.text, "Time task created: task-1");
  assert.equal(created.data.deferUntil, "2026-05-26");
  assert.equal(parked.data.deferUntil, "2026-05-27");
  assert.equal(listed.text, "Time tasks loaded: 1.");
  assert.equal(projects.text, "Time projects loaded: 1.");
  assert.equal(settings.text, "Time settings loaded.");
  assert.equal(updatedSettings.text, "Time settings updated.");
  assert.equal(started.text, "Timer started: session-1");
  assert.equal(status.text, "Timer running: pomo.");
  assert.equal(today.text, "Time timeline loaded for 2026-05-25: 1 sessions.");
  assert.equal(paused.text, "Timer paused: session-1");
  assert.equal(resumed.text, "Timer resumed: session-1");
  assert.equal(hidden.text, "Time task hidden: task-1");
  assert.equal(deleted.text, "Time task deleted: task-1");
  assert.equal(deletedSession.text, "Timer record deleted: session-1");
  assert.equal(stopped.text, "Timer stopped: session-1");
});

test("tool host descriptions include schema summary for models that only surface descriptions", () => {
  const host = createHost();
  const timelineWrite = host.listTools().find((tool) => tool.name === "cyberboss_timeline_write");
  assert.match(timelineWrite.description, /Input:/);
  assert.match(timelineWrite.description, /date: string/);
  assert.match(timelineWrite.description, /events: \{/);
});

test("tool host exposes one compact privacy-filtered weather tool", async () => {
  const host = createHost();
  const tool = host.listTools().find((item) => item.name === "cyberboss_weather_outlook");
  const result = await host.invokeTool("cyberboss_weather_outlook", { mode: "sleep" }, {});

  assert.ok(tool);
  assert.match(tool.description, /No address, coordinates, or raw provider response/i);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["mode"]);
  assert.equal(result.data.city, "Example City");
  assert.equal(result.data.mode, "sleep");
});

test("tool host exposes semantic-only whereabouts tools", async () => {
  const host = createHost();
  const tools = host.listTools();
  const snapshotTool = tools.find((tool) => tool.name === "whereabouts_snapshot");
  const summaryTool = tools.find((tool) => tool.name === "whereabouts_summary");
  const ingestTool = tools.find((tool) => tool.name === "whereabouts_ingest_point");
  const currentStayResult = await host.invokeTool("whereabouts_current_stay", {}, {});
  const snapshotResult = await host.invokeTool("whereabouts_snapshot", {
    stayLimit: 3,
    moveLimit: 2,
  }, {});
  const summaryResult = await host.invokeTool("whereabouts_summary", { range: "day" }, {});

  assert.ok(snapshotTool);
  assert.ok(summaryTool);
  assert.equal(ingestTool, undefined);
  assert.match(snapshotTool.description, /coordinates and addresses are never available/i);
  assert.equal(currentStayResult.data.currentStay.placeTag, "work");
  assert.equal(snapshotResult.data.currentStay.placeTag, "work");
  assert.equal(snapshotResult.data.recentStays.length, 1);
  assert.equal(summaryResult.data.mobilityState.state, "staying");
});

test("tool host rejects timeline events without title or eventNodeId", async () => {
  const host = createHost();
  await assert.rejects(async () => {
    await host.invokeTool("cyberboss_timeline_write", {
      date: "2026-04-22",
      events: [
        {
          startAt: "2026-04-22T10:00:00+08:00",
          endAt: "2026-04-22T10:30:00+08:00",
          categoryId: "work",
          subcategoryId: "coding",
        },
      ],
    }, {});
  }, /input\.events\[0\]\.title or input\.events\[0\]\.eventNodeId is required/);
});

test("compact tool catalog exposes one validated gateway without removing underlying actions", async () => {
  const previous = process.env.CYBERBOSS_TOOL_COMPACT_CATALOG;
  process.env.CYBERBOSS_TOOL_COMPACT_CATALOG = "true";
  try {
    const host = createHost();
    const tools = host.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["cyberboss_call"]);
    assert.ok(JSON.stringify(tools).length < 2500);

    const result = await host.invokeTool("cyberboss_call", {
      op: "now",
      args: {},
    }, {});
    assert.equal(result.text, "Timer running: pomo.");

    await assert.rejects(
      host.invokeTool("cyberboss_call", {
        op: "task.update",
        args: {},
      }, {}),
      /taskId is required/
    );

    const compatibilityResult = await host.invokeTool("cyberboss_call", {
      tool: "cyberboss_time_status",
      arguments: {},
    }, {});
    assert.equal(compatibilityResult.text, "Timer running: pomo.");
    const locationResult = await host.invokeTool("cyberboss_call", {
      op: "location.read",
      args: { stayLimit: 1, moveLimit: 1 },
    }, {});
    assert.equal(locationResult.data.currentStay.placeTag, "work");
    await assert.rejects(
      host.invokeTool("cyberboss_call", { op: "missing.operation", args: {} }, {}),
      /Unknown cyberboss operation/
    );
  } finally {
    if (previous === undefined) delete process.env.CYBERBOSS_TOOL_COMPACT_CATALOG;
    else process.env.CYBERBOSS_TOOL_COMPACT_CATALOG = previous;
  }
});
