const { SemanticLocationToolHost } = require("./semantic-location-tool-host");
const { CALLBACK_PORT: HEALTH_CALLBACK_PORT } = require("../services/health-service");
const {
  STICKER_DESC_GUIDANCE,
  STICKER_DESC_FIELD_DESCRIPTION,
  STICKER_TAG_GUIDANCE,
} = require("../services/sticker-service");

const PLANNING_CATALOG = new Set(["cyberboss_planning_snapshot", "cyberboss_move_plan_block"]);

class ProjectToolHost {
  constructor({ services, runtimeContextStore, config = {} }) {
    this.services = services;
    this.runtimeContextStore = runtimeContextStore;
    this.config = config;
    this.extraToolHosts = createExtraToolHosts(services);
  }

  listTools() {
    const builtIn = PROJECT_TOOLS.filter((tool) => this.toolEnabled(tool.name)).map((tool) => ({
      name: tool.name,
      description: buildToolDescription(tool),
      inputSchema: tool.inputSchema,
    }));
    if (this.config.toolPlanningCatalog) return builtIn;
    const extra = this.extraToolHosts.flatMap((host) => host.listTools());
    if (resolveCompactCatalogEnabled()) {
      return [COMPACT_GATEWAY_TOOL];
    }
    const excluded = resolveExcludedToolNames();
    if (!excluded.size) {
      return [...builtIn, ...extra];
    }
    // Hidden tools stay invokable through invokeTool; only their schemas leave
    // the model's context (every listed schema costs tokens on every turn).
    return [...builtIn, ...extra].filter((tool) => !excluded.has(tool.name));
  }

  async invokeTool(toolName, args = {}, context = {}) {
    if (this.config.toolPlanningCatalog && !PLANNING_CATALOG.has(toolName)) {
      throw new Error("This tool is unavailable in the focused planning catalog.");
    }
    if (toolName === COMPACT_GATEWAY_TOOL.name) {
      const normalizedArgs = args && typeof args === "object" ? args : {};
      validateSchema(COMPACT_GATEWAY_TOOL.inputSchema, normalizedArgs, toolName, "input");
      const operation = normalizeText(normalizedArgs.op);
      const target = operation
        ? COMPACT_TOOL_ROUTES[operation]
        : normalizeText(normalizedArgs.tool);
      if (operation && !target) {
        throw new Error(`Unknown cyberboss operation: ${operation}. Use one of: ${Object.keys(COMPACT_TOOL_ROUTES).join(", ")}`);
      }
      if (!target || target === COMPACT_GATEWAY_TOOL.name) {
        throw new Error("cyberboss_call requires op, or a concrete tool name for a rare compatibility call.");
      }
      const targetArgs = normalizedArgs.args ?? normalizedArgs.arguments ?? {};
      return this.invokeTool(target, targetArgs, context);
    }
    const spec = PROJECT_TOOLS.find((candidate) => candidate.name === toolName);
    const normalizedArgs = args && typeof args === "object" ? args : {};
    if (spec) {
      if (!this.toolEnabled(toolName)) throw new Error("This optional integration is disabled.");
      // The compact gateway hides every schema, so a rejected field name is a
      // dead end unless the error itself says which fields exist.
      try {
        validateSchema(spec.inputSchema, normalizedArgs, toolName, "input");
      } catch (error) {
        throw new Error(`${error.message} ${describeAcceptedFields(spec.inputSchema)}`);
      }
      const resolvedContext = this.resolveContext(context);
      return await spec.handler({
        services: this.services,
        args: normalizedArgs,
        context: resolvedContext,
      });
    }
    for (const host of this.extraToolHosts) {
      if (host.listTools().some((tool) => tool.name === toolName)) {
        return await host.invokeTool(toolName, normalizedArgs);
      }
    }
    throw new Error(`Unknown tool: ${toolName}`);
  }

  toolEnabled(name) {
    if (this.config.toolPlanningCatalog) return PLANNING_CATALOG.has(name);
    if (!this.config.candidateMode) return true;
    if (name.startsWith("cyberboss_health_")) return this.config.healthEnabled;
    if (name.startsWith("cyberboss_timeline_")) return this.config.timelineEnabled;
    if (name === "cyberboss_pet_express") return false;
    return true;
  }

  resolveContext(context = {}) {
    const explicitWorkspaceRoot = normalizeText(context.workspaceRoot);
    const explicitRuntimeId = normalizeText(context.runtimeId);
    const active = this.runtimeContextStore.resolveActiveContext({
      workspaceRoot: explicitWorkspaceRoot,
      runtimeId: explicitRuntimeId,
    }) || {};
    return {
      runtimeId: explicitRuntimeId || normalizeText(active.runtimeId),
      workspaceRoot: explicitWorkspaceRoot || normalizeText(active.workspaceRoot),
      threadId: normalizeText(context.threadId) || normalizeText(active.threadId),
      bindingKey: normalizeText(context.bindingKey) || normalizeText(active.bindingKey),
      accountId: normalizeText(context.accountId) || normalizeText(active.accountId),
      senderId: normalizeText(context.senderId) || normalizeText(active.senderId),
    };
  }
}

function listProjectToolNames() {
  return [
    COMPACT_GATEWAY_TOOL.name,
    ...PROJECT_TOOLS.map((tool) => tool.name),
    ...STATIC_EXTRA_TOOL_NAMES,
  ];
}

function resolveCompactCatalogEnabled(env = process.env) {
  const raw = typeof env.CYBERBOSS_TOOL_COMPACT_CATALOG === "string"
    ? env.CYBERBOSS_TOOL_COMPACT_CATALOG.trim().toLowerCase()
    : "";
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function resolveExcludedToolNames(env = process.env) {
  const raw = typeof env.CYBERBOSS_TOOL_EXCLUDE === "string" ? env.CYBERBOSS_TOOL_EXCLUDE : "";
  return new Set(
    raw.split(",").map((name) => name.trim()).filter(Boolean)
  );
}

const COMPACT_GATEWAY_TOOL = {
  name: "cyberboss_call",
  description: [
    "Compact validated Pomo API. Call a stable op with args.",
    "Common ops: now, today, plan.read, plan.move, plan.apply, task.list/create/update/complete/abandon, project.create/archive,",
    "timer.start/stop, reminder.create, calendar.sync, habit, energy.checkin/recent, health.read,",
    "weather.read, presence.read, location.read, life, events.recent, stats.day/week, summary.day/week, diary.append.",
    "Rare on-demand skills may use tool+arguments for a named compatibility call.",
  ].join(" "),
  inputSchema: {
    type: "object",
    properties: {
      op: { type: "string", description: "Stable operation name." },
      args: { type: "object", description: "Operation arguments; use {} when none." },
      tool: { type: "string", description: "Rare compatibility target." },
      arguments: { type: "object", description: "Compatibility target arguments." },
    },
    additionalProperties: false,
  },
};

const COMPACT_TOOL_ROUTES = Object.freeze({
  "now": "cyberboss_time_status",
  "today": "cyberboss_time_today",
  "plan.read": "cyberboss_planning_snapshot",
  "plan.apply": "cyberboss_planning_apply",
  "plan.move": "cyberboss_move_plan_block",
  "task.list": "cyberboss_time_task_list",
  "task.create": "cyberboss_time_task_create",
  "task.update": "cyberboss_time_task_update",
  "task.complete": "cyberboss_time_task_complete",
  "task.abandon": "cyberboss_time_task_abandon",
  "project.create": "cyberboss_time_project_create",
  "project.archive": "cyberboss_time_project_archive",
  "timer.start": "cyberboss_time_session_start",
  "timer.stop": "cyberboss_time_session_stop",
  "reminder.create": "cyberboss_reminder_create",
  "calendar.sync": "cyberboss_time_calendar_sync",
  "habit": "cyberboss_habit",
  "energy.checkin": "cyberboss_energy_checkin",
  "energy.recent": "cyberboss_energy_recent",
  "health.read": "cyberboss_health_log_get",
  "weather.read": "cyberboss_weather_outlook",
  "presence.read": "cyberboss_presence_summary",
  "location.read": "whereabouts_snapshot",
  "life": "cyberboss_life_system",
  "events.recent": "cyberboss_time_events_recent",
  "rollup.day": "cyberboss_time_rollup_daily",
  "rollup.week": "cyberboss_time_rollup_weekly",
  "stats.day": "cyberboss_time_stats_day",
  "stats.week": "cyberboss_time_stats_week",
  "summary.day": "cyberboss_time_summary_annotate",
  "summary.week": "cyberboss_time_weekly_annotate",
  "diary.append": "cyberboss_diary_append",
});

const PROJECT_TOOLS = [
  {
    name: "cyberboss_diary_append",
    description: "Append a diary entry into Cyberboss local diary storage.",
    shortHint: "Append a diary entry with direct text content.",
    topics: ["diary"],
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string", description: "Diary body to append." },
        title: { type: "string", description: "Optional short entry title." },
        date: { type: "string", description: "Optional date in YYYY-MM-DD." },
        time: { type: "string", description: "Optional time in HH:mm." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.diary.append(args);
      return {
        text: `Diary appended to ${result.filePath}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_reminder_create",
    description: "Create a reminder in Cyberboss for the current chat.",
    shortHint: "Create a reminder with direct text plus delayMinutes or an ISO dueAt.",
    topics: ["reminder"],
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string", description: "Reminder text to send back later." },
        delayMinutes: { type: "integer", description: "Minutes from now before the reminder fires." },
        dueAt: { type: "string", description: "Absolute ISO time, preferably with an offset, such as 2026-07-20T07:30:00-04:00." },
        // The service has always accepted these two; keeping them out of the
        // schema only made a correct call look invalid.
        at: { type: "string", description: "Alias of dueAt. Local wall time such as 2026-08-22 17:30 is resolved in the configured time zone." },
        delay: { type: "string", description: "Relative delay such as 90m, 2h, or 1d 6h." },
        userId: { type: "string", description: "Optional explicit chat user id." },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const result = await services.reminder.create(args, context);
      return {
        text: `Reminder queued: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_system_send",
    description: "Queue an internal Cyberboss system trigger for the current bound workspace and chat.",
    shortHint: "Queue an internal system message for the current workspace.",
    topics: ["system"],
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string" },
        workspaceRoot: { type: "string" },
        userId: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const result = services.system.queueMessage(args, context);
      return {
        text: `System message queued: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_life_system",
    description: "Read or update the compact life calibration, long-term life projects, and lightweight book/movie log. Actions: summary, calibration_update, project_update, media_upsert, media_list. Store confirmed summaries only, never a raw conversation transcript.",
    shortHint: "Read or update durable life-system summaries without storing full chats.",
    topics: ["life", "project", "learning", "media"],
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", description: "summary | calibration_update | project_update | media_upsert | media_list" },
        payload: {
          type: "object",
          description: "Action-specific confirmed fields. Read the life-system skill for the compact field contract.",
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const workspaceRoot = context.workspaceRoot || "";
      if (args.action === "summary") {
        return { text: "Life system summary loaded.", data: services.lifeSystem.summary({ workspaceRoot }) };
      }
      if (args.action === "calibration_update") {
        if (!args.payload) throw new Error("payload is required for calibration_update.");
        return {
          text: "Life calibration summary updated.",
          data: services.lifeSystem.updateCalibration({ workspaceRoot, calibration: args.payload }),
        };
      }
      if (args.action === "project_update") {
        if (!args.payload) throw new Error("payload is required for project_update.");
        return {
          text: `Life project updated: ${args.payload.id}`,
          data: services.lifeSystem.updateProject({ workspaceRoot, project: args.payload }),
        };
      }
      if (args.action === "media_upsert") {
        if (!args.payload) throw new Error("payload is required for media_upsert.");
        return {
          text: `Media record updated: ${args.payload.title || args.payload.id || "item"}`,
          data: services.lifeSystem.upsertMedia({ workspaceRoot, media: args.payload }),
        };
      }
      if (args.action === "media_list") {
        return {
          text: "Media records loaded.",
          data: services.lifeSystem.listMedia({ workspaceRoot, filters: args.payload || {} }),
        };
      }
      throw new Error(`Unknown life-system action: ${args.action}`);
    },
  },
  {
    name: "cyberboss_time_task_create",
    description: "Create a local time-management task in SQLite.",
    shortHint: "Create a task with title, optional projectName, notes, and estimatedPomos.",
    topics: ["time", "task"],
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string" },
        projectId: { type: "string" },
        projectName: { type: "string" },
        notes: { type: "string" },
        estimatedPomos: { type: "integer" },
        estimatedMinutes: { type: "integer" },
        estimateUnit: { type: "string", description: "pomo or minute." },
        sortOrder: { type: "integer" },
        deadline: { type: "string", description: "ISO 8601 date or datetime." },
        priority: { type: "integer", description: "0=low 1=normal 2=high 3=urgent." },
        energy_level: { type: "string", description: "low, medium, or high." },
        goal_ref: { type: "string", description: "e.g. Goals/2. Monthly Goals.md#section." },
        defer_until: { type: "string", description: "YYYY-MM-DD. Park the task so it stays out of plans and recommendations until this date." },
        parentTaskId: { type: "string", description: "Optional parent task id for a concrete subtask." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.createTask(args);
      return {
        text: `Time task created: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_project_create",
    description: "Explicitly create or reuse one durable Time Manager project.",
    shortHint: "Create a project only after the user has decided this is a durable workstream.",
    topics: ["time", "project"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" } },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.createProject(args);
      return { text: `Time project ready: ${result.name}`, data: result };
    },
  },
  {
    name: "cyberboss_time_project_archive",
    description: "Archive or restore one Time Manager project without deleting task history.",
    shortHint: "Archive an obsolete project after its tasks have been reassigned or completed.",
    topics: ["time", "project"],
    inputSchema: {
      type: "object",
      required: ["projectId"],
      properties: {
        projectId: { type: "string" },
        archived: { type: "boolean" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.archiveProject(args);
      return { text: `Time project ${result.archivedAt ? "archived" : "restored"}: ${result.name}`, data: result };
    },
  },
  {
    name: "cyberboss_time_task_list",
    description: "List local time-management tasks from SQLite.",
    shortHint: "List open tasks by default; pass includeCompleted to include done tasks.",
    topics: ["time", "task"],
    inputSchema: {
      type: "object",
      properties: {
        includeCompleted: { type: "boolean" },
        includeHidden: { type: "boolean" },
        projectId: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.listTasks(args);
      return {
        text: `Time tasks loaded: ${result.tasks.length}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_project_list",
    description: "List local time-management projects.",
    shortHint: "List projects and their timeline colors.",
    topics: ["time", "project"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = services.timeManager.listProjects();
      return {
        text: `Time projects loaded: ${result.projects.length}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_settings_get",
    description: "Get local Pomodoro timer settings.",
    shortHint: "Return Pomodoro, break, auto-start, task, sound, and theme settings.",
    topics: ["time", "settings"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = services.timeManager.getSettings();
      return {
        text: "Time settings loaded.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_settings_update",
    description: "Update local Pomodoro timer settings.",
    shortHint: "Update Pomodoro minutes, break minutes, auto-start options, and task settings.",
    topics: ["time", "settings"],
    inputSchema: {
      type: "object",
      properties: {
        pomodoroMinutes: { type: "integer" },
        shortBreakMinutes: { type: "integer" },
        longBreakMinutes: { type: "integer" },
        autoStartBreaks: { type: "boolean" },
        autoStartPomodoros: { type: "boolean" },
        longBreakInterval: { type: "integer" },
        autoCheckTasks: { type: "boolean" },
        checkToBottom: { type: "boolean" },
        alarmSound: { type: "string" },
        alarmRepeat: { type: "integer" },
        focusSound: { type: "string" },
        focusVolume: { type: "integer" },
        hourFormat: { type: "string" },
        darkModeWhenRunning: { type: "boolean" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.updateSettings(args);
      return {
        text: "Time settings updated.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_habit",
    description: "Deterministic habit button. action=list returns habits visible in Time Manager; action=add updates both the definition and tracked streak column and verifies it; action=mark records done/missed/untracked. Never edit daily-habits.md directly.",
    shortHint: "List, add, or mark a tracked habit.",
    topics: ["habit"],
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", description: "list, add, or mark." },
        name: { type: "string", description: "Habit label for add/mark." },
        purpose: { type: "string", description: "Optional purpose when adding." },
        value: { type: "string", description: "done, missed, or untracked when marking." },
        date: { type: "string", description: "Optional date in YYYY-MM-DD." },
        notes: { type: "string", description: "Optional replacement for that day's habit note." },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const workspaceRoot = context.workspaceRoot;
      if (args.action === "list") {
        const result = services.habits.list({ date: args.date, workspaceRoot });
        return { text: `Habits loaded: ${result.items.length}.`, data: result };
      }
      if (args.action === "add") {
        if (!args.name) throw new Error("name is required for habit add.");
        const result = services.habits.add({
          name: args.name,
          purpose: args.purpose,
          date: args.date,
          workspaceRoot,
        });
        return { text: `Habit added and verified: ${args.name}`, data: result };
      }
      if (args.action === "mark") {
        if (!args.name || !args.value) throw new Error("name and value are required for habit mark.");
        const result = services.habits.mark({
          habit: args.name,
          value: args.value,
          date: args.date,
          notes: args.notes,
          workspaceRoot,
        });
        const marked = result.items.find((item) => item.key === args.name);
        return { text: `Habit marked: ${args.name} ${marked?.value || "—"}`, data: result };
      }
      throw new Error(`Unknown habit action: ${args.action}`);
    },
  },
  {
    name: "cyberboss_planning_snapshot",
    description: "Planning read button. In one compact call, read timer, open/parked tasks, today/tomorrow plans, fixed blocks, actual sessions, today's compact habit state, recent energy/recovery, and estimate patterns. Use before discussing a daily plan.",
    shortHint: "Read the complete compact planning context once.",
    topics: ["time", "plan", "energy", "habit"],
    inputSchema: {
      type: "object",
      properties: {
        dates: { type: "array", maxItems: 2, items: { type: "string" }, description: "Up to two YYYY-MM-DD dates; defaults to today and tomorrow." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.planning.snapshot(args);
      return { text: `Planning snapshot loaded for ${result.days.map((day) => day.date).join(", ")}.`, data: result };
    },
  },
  {
    name: "cyberboss_planning_apply",
    description: "Planning write button. Apply one accepted schedule across tasks, fixed blocks, the Pomo daily plan, and optional reminders, then read everything back. Exact compact payload contract is in the daily-planning skill.",
    shortHint: "Write and verify one accepted daily plan.",
    topics: ["time", "plan", "reminder"],
    inputSchema: {
      type: "object",
      required: ["date", "blocks"],
      properties: {
        date: { type: "string", description: "YYYY-MM-DD." },
        expectedRevision: { type: "integer", minimum: 0, description: "Optional planRevision from plan.read to reject concurrent edits." },
        intent: { type: "string" },
        tasks: { type: "array", items: { type: "object" }, description: "Tasks to create, update, reuse, or park." },
        fixedBlocks: { type: "array", items: { type: "object" }, description: "Hard commitments to upsert idempotently." },
        blocks: { type: "array", items: { type: "object" }, description: "Complete ordered Pomo plan; use HH:mm or minute offsets and taskRef for task links." },
        reminders: { type: "array", items: { type: "object" }, description: "Necessary backup reminders; replaces this plan's prior reminders." },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const result = services.planning.apply(args, context);
      return { text: `Planning applied and verified for ${result.date}.`, data: result };
    },
  },
  {
    name: "cyberboss_move_plan_block",
    description: "Move one existing unfinished task block to a local start time on the same date. Preserves its duration, task link, and the other blocks. Rejects ambiguous titles and overlaps. Use for requests to move just one block.",
    shortHint: "Move one task block without replacing the day plan.",
    topics: ["time", "plan"],
    inputSchema: {
      type: "object",
      required: ["date", "title", "start"],
      properties: {
        date: { type: "string", description: "Existing plan date in YYYY-MM-DD." },
        title: { type: "string", description: "Exact saved block or linked task title, case-insensitive." },
        start: { type: "string", description: "New local start time in 24-hour HH:MM." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.movePlanBlock(args);
      return {
        text: result.changed
          ? `Plan block moved and verified for ${result.date}: ${result.block.start}–${result.block.end}.`
          : `No change needed. The plan block already runs ${result.block.start}–${result.block.end} on ${result.date}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_task_update",
    description: "Update a local time-management task in SQLite.",
    shortHint: "Update task fields by taskId.",
    topics: ["time", "task"],
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        title: { type: "string" },
        projectId: { type: "string" },
        projectName: { type: "string" },
        notes: { type: "string" },
        estimatedPomos: { type: "integer" },
        estimatedMinutes: { type: "integer" },
        estimateUnit: { type: "string", description: "pomo or minute." },
        sortOrder: { type: "integer" },
        completed: { type: "boolean" },
        deadline: { type: "string", description: "ISO 8601 date or datetime." },
        priority: { type: "integer", description: "0=low 1=normal 2=high 3=urgent." },
        energy_level: { type: "string", description: "low, medium, or high." },
        goal_ref: { type: "string", description: "e.g. Goals/2. Monthly Goals.md#section." },
        defer_until: { type: "string", description: "YYYY-MM-DD to park the task, or an empty string to unpark it." },
        parentTaskId: { type: "string", description: "Parent task id, or empty string to make this a top-level task." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.updateTask(args);
      return {
        text: `Time task updated: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_task_abandon",
    description: "Mark a local time-management task as abandoned (distinct from completed or deleted).",
    shortHint: "Abandon a task by taskId, preserving its history.",
    topics: ["time", "task"],
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.abandonTask(args);
      return {
        text: `Time task abandoned: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_task_complete",
    description: "Mark a local time-management task complete or incomplete.",
    shortHint: "Complete a task by taskId.",
    topics: ["time", "task"],
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        completed: { type: "boolean" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.completeTask(args);
      return {
        text: `Time task ${result.completedAt ? "completed" : "reopened"}: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_task_hide",
    description: "Hide or unhide a local time-management task without deleting its history.",
    shortHint: "Hide a task by taskId.",
    topics: ["time", "task"],
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        hidden: { type: "boolean" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.hideTask(args);
      return {
        text: `Time task ${result.hiddenAt ? "hidden" : "unhidden"}: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_task_delete",
    description: "Soft-delete a local time-management task while preserving timer history.",
    shortHint: "Delete a task by taskId.",
    topics: ["time", "task"],
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.deleteTask(args);
      return {
        text: `Time task deleted: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_session_start",
    description: "Start a local timer session. Modes: pomo, short_break, long_break, stopwatch, drift, admin, meal.",
    shortHint: "Start a timer session with mode, optional taskId, and optional plannedMinutes.",
    topics: ["time", "timer"],
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string" },
        taskId: { type: "string" },
        projectId: { type: "string" },
        projectName: { type: "string" },
        plannedMinutes: { type: "integer" },
        startedAt: { type: "string" },
        note: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.startSession(args);
      return {
        text: `Timer started: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_session_stop",
    description: "Stop the active local timer session.",
    shortHint: "Stop the active timer; sessionId is optional.",
    topics: ["time", "timer"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        endedAt: { type: "string" },
        note: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.stopSession(args);
      return {
        text: `Timer stopped: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_session_delete",
    description: "Soft-delete one stopped timer record so it no longer counts in timelines, task progress, or statistics. Read today's timeline first to resolve the exact sessionId. Running sessions must be stopped before deletion.",
    shortHint: "Delete a stopped timer record by sessionId.",
    topics: ["time", "timer"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.deleteSession(args);
      return {
        text: `Timer record deleted: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_session_pause",
    description: "Pause the active local timer session without counting paused time toward elapsed focus time.",
    shortHint: "Pause the active timer; sessionId is optional.",
    topics: ["time", "timer"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        pausedAt: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.pauseSession(args);
      return {
        text: `Timer paused: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_session_resume",
    description: "Resume a paused local timer session.",
    shortHint: "Resume the paused active timer; sessionId is optional.",
    topics: ["time", "timer"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        resumedAt: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.resumeSession(args);
      return {
        text: `Timer resumed: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_status",
    description: "Get the current local timer status.",
    shortHint: "Return active timer status or idle state.",
    topics: ["time", "timer"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = services.timeManager.getStatus();
      return {
        text: result.active ? `Timer ${result.state}: ${result.active.mode}.` : "Timer idle.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_today",
    description: "Get today's planned and actual local time-management timeline.",
    shortHint: "Return today's plan, actual timer sessions, and active session.",
    topics: ["time", "timeline"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Optional date in YYYY-MM-DD." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.getTodayTimeline(args);
      return {
        text: `Time timeline loaded for ${result.date}: ${result.actual.length} sessions.`,
        data: result,
      };
    },
  },
  // --- P0 new read-only tools ---
  {
    name: "cyberboss_time_stats_day",
    description: "Get the pre-aggregated daily summary for a specific date from daily_summaries.",
    shortHint: "Return focus, drift, pomos, and other stats for a date.",
    topics: ["time", "stats"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD. Defaults to today." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.getDailySummary(args.date || "");
      return {
        text: result ? `Daily stats loaded for ${result.date}.` : "No daily stats found.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_stats_range",
    description: "Get pre-aggregated daily summaries for a date range.",
    shortHint: "Return an array of daily stats between from and to dates.",
    topics: ["time", "stats"],
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      properties: {
        from: { type: "string", description: "Start date YYYY-MM-DD (inclusive)." },
        to: { type: "string", description: "End date YYYY-MM-DD (inclusive)." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.getDailySummaryRange(args.from, args.to);
      return {
        text: `Daily stats range loaded: ${result.length} day(s).`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_events_recent",
    description: "List recent agent_events that have been delivered to WeChat.",
    shortHint: "Return recent delivered agent events (rules fired, day ended, plan set, etc.).",
    topics: ["time", "events"],
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "Max events to return. Defaults to 20." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.listRecentAgentEvents(args.limit || 20);
      return {
        text: `Recent agent events loaded: ${result.length}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_plan_get",
    description: "Get the daily plan for a specific date.",
    shortHint: "Return plan blocks and intent for a date.",
    topics: ["time", "plan"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD. Defaults to today." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.getDailyPlan({ date: args.date || "" });
      return {
        text: result ? `Daily plan loaded for ${result.date}.` : "No plan found for that date.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_fixed_blocks_list",
    description: "List fixed time blocks (meetings, commitments) for a date or date range.",
    shortHint: "Return fixed blocks for a date or range.",
    topics: ["time", "fixed-blocks"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Single date YYYY-MM-DD." },
        from: { type: "string", description: "Start date for range query." },
        to: { type: "string", description: "End date for range query." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.listFixedBlocks(args);
      return {
        text: `Fixed blocks loaded: ${result.length}.`,
        data: result,
      };
    },
  },
  // --- P1 recommender ---
  {
    name: "cyberboss_time_recommend_candidates",
    description: "Get top candidate tasks to work on now, scored by deadline urgency, goal alignment, priority, energy match, and free window fit.",
    shortHint: "Return top-N candidate tasks for 'what next?' with scores and reasons.",
    topics: ["time", "recommend"],
    inputSchema: {
      type: "object",
      properties: {
        now: { type: "string", description: "Optional ISO 8601 datetime override." },
        limit: { type: "integer", description: "Max candidates to return. Defaults to 5." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.recommendCandidates(args);
      return {
        text: `Recommend candidates: ${result.candidates.length} found, ${result.freeWindowMinutes}min free window.`,
        data: result,
      };
    },
  },
  // --- P0 plan CRUD ---
  {
    name: "cyberboss_time_plan_set",
    description: "Replace an entire daily plan using the current planRevision from plan.read. For one block, use plan.move.",
    shortHint: "Replace the full plan only if its revision still matches.",
    topics: ["time", "plan"],
    inputSchema: {
      type: "object",
      required: ["date", "blocks", "expectedRevision"],
      properties: {
        date: { type: "string", description: "Plan date in YYYY-MM-DD." },
        expectedRevision: { type: "integer", minimum: 0, description: "Current planRevision from plan.read. Use 0 for a new plan." },
        blocks: {
          type: "array",
          description: "Array of plan blocks.",
          items: { type: "object" },
        },
        intent: { type: "string", description: "One-sentence intention for the day." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.setDailyPlan(args);
      return {
        text: `Daily plan set for ${result.date}.`,
        data: result,
      };
    },
  },
  // --- P0 fixed-block CRUD ---
  {
    name: "cyberboss_time_fixed_block_create",
    description: "Create a manual fixed time block (meeting, commitment, meal, etc.).",
    shortHint: "Create a fixed block with title, date, startAt, endAt, and kind.",
    topics: ["time", "fixed-blocks"],
    inputSchema: {
      type: "object",
      required: ["title", "date", "startAt", "endAt"],
      properties: {
        title: { type: "string" },
        date: { type: "string", description: "Date in YYYY-MM-DD." },
        startAt: { type: "string", description: "ISO 8601 start time." },
        endAt: { type: "string", description: "ISO 8601 end time." },
        kind: { type: "string", description: "meeting | commitment | meal | personal | buffer | class" },
        notes: { type: "string" },
        source: { type: "string", description: "manual | gcal | obsidian. Defaults to manual." },
        sourceEventId: { type: "string", description: "External event id for idempotent upsert." },
        sourceCalendarId: { type: "string", description: "External calendar id." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.createFixedBlock(args);
      return {
        text: `Fixed block created: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_calendar_sync",
    description: "Idempotently mirror a bounded set of Google Calendar events into Time Manager fixed blocks. This never deletes calendar events or local blocks missing from the input.",
    shortHint: "Upsert Google Calendar events as fixed blocks without deleting anything.",
    topics: ["time", "calendar", "fixed-blocks"],
    inputSchema: {
      type: "object",
      required: ["events"],
      properties: {
        calendarId: { type: "string", description: "Defaults to primary." },
        events: {
          type: "array",
          maxItems: 100,
          items: {
            type: "object",
            required: ["eventId", "title", "startAt", "endAt"],
            properties: {
              eventId: { type: "string" },
              calendarId: { type: "string" },
              title: { type: "string" },
              date: { type: "string" },
              startAt: { type: "string" },
              endAt: { type: "string" },
              kind: { type: "string" },
              notes: { type: "string" },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.syncCalendarBlocks(args);
      return { text: `Calendar blocks synced: ${result.synced}.`, data: result };
    },
  },
  {
    name: "cyberboss_time_fixed_block_update",
    description: "Update an existing fixed time block by id.",
    shortHint: "Update fixed block fields; sets locked=true to prevent calendar sync overwrites.",
    topics: ["time", "fixed-blocks"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        startAt: { type: "string" },
        endAt: { type: "string" },
        kind: { type: "string" },
        notes: { type: "string" },
        locked: { type: "boolean" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.updateFixedBlock(args);
      return {
        text: `Fixed block updated: ${result.id}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_fixed_block_delete",
    description: "Soft-delete a fixed time block by id.",
    shortHint: "Delete a fixed block by id.",
    topics: ["time", "fixed-blocks"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.deleteFixedBlock(args);
      return {
        text: `Fixed block deleted: ${result.id}`,
        data: result,
      };
    },
  },
  // --- P1.5: agent annotations + reads on summaries/patterns/goals ---
  {
    name: "cyberboss_time_stats_week",
    description: "Get the pre-aggregated weekly summary from weekly_summaries for an ISO week.",
    shortHint: "Return weekly stats for an ISO week (e.g. 2026-W21).",
    topics: ["time", "stats"],
    inputSchema: {
      type: "object",
      required: ["isoWeek"],
      properties: {
        isoWeek: { type: "string", description: "ISO week id, e.g. 2026-W21." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.getWeeklySummary(args.isoWeek);
      return {
        text: result ? `Weekly stats loaded for ${result.isoWeek}.` : "No weekly stats found.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_patterns",
    description: "Read the behavioral patterns table (peak_hour, drift_hotspot, overestimate_ratio, abandoned_task_signature, best_project_window) computed from the trailing 30-day window.",
    shortHint: "Return all patterns from the patterns table.",
    topics: ["time", "patterns"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = services.timeManager.getPatterns();
      const kinds = Object.keys(result || {});
      return {
        text: `Patterns loaded: ${kinds.length} kind(s) (${kinds.join(", ") || "empty"}).`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_goals_list",
    description: "Read goals mirrored from Goals/**/*.md, optionally filtered by level or status. Default returns active goals at all levels.",
    shortHint: "Return goals_mirror rows, filtered by level/status.",
    topics: ["time", "goals"],
    inputSchema: {
      type: "object",
      properties: {
        level: {
          type: "string",
          description: "Filter: three_year | yearly | monthly | weekly | project. Empty for all.",
        },
        status: {
          type: "string",
          description: "Filter: active | completed | archived. Defaults to active. Empty for all.",
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.listGoals(args || {});
      return {
        text: `Goals loaded: ${result.length}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_goal_complete",
    description: "Mark a mirrored Markdown goal complete or active by toggling its heading checkbox. Only files inside the configured Goals directory can be changed.",
    shortHint: "Toggle a goal checkbox safely in its Markdown source.",
    topics: ["time", "goals"],
    inputSchema: {
      type: "object",
      required: ["goalId"],
      properties: {
        goalId: { type: "string" },
        completed: { type: "boolean", description: "Defaults to true." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeManager.completeGoal({
        goalId: args.goalId,
        completed: args.completed !== false,
      });
      return {
        text: `Goal ${result.status}: ${result.title}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_goal_milestone_complete",
    description: "Mark one checkable milestone inside a mirrored Markdown goal complete or active. Only files inside the configured Goals directory can be changed.",
    shortHint: "Toggle a goal milestone checkbox safely in its Markdown source.",
    topics: ["time", "goals"],
    inputSchema: {
      type: "object",
      required: ["goalId", "milestoneId"],
      properties: {
        goalId: { type: "string" },
        milestoneId: { type: "string" },
        completed: { type: "boolean", description: "Defaults to true." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeManager.completeGoalMilestone({
        goalId: args.goalId,
        milestoneId: args.milestoneId,
        completed: args.completed !== false,
      });
      return {
        text: `Goal milestone updated: ${result?.title || args.goalId}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_energy_checkin",
    description: "Record the user's current subjective energy. Use the user's report rather than inferring a diagnosis.",
    shortHint: "Record low, medium, or high current energy.",
    topics: ["time", "energy"],
    inputSchema: {
      type: "object",
      required: ["level"],
      properties: {
        level: { type: "string", description: "low, medium, or high." },
        note: { type: "string" },
        recordedAt: { type: "string", description: "Optional ISO 8601 timestamp." },
        source: { type: "string", description: "Defaults to user." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.recordEnergyCheckin(args);
      return { text: `Energy recorded: ${result.level}.`, data: result };
    },
  },
  {
    name: "cyberboss_energy_recent",
    description: "Read recent subjective energy check-ins for planning and pattern review.",
    shortHint: "Read recent energy reports.",
    topics: ["time", "energy"],
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer" },
        from: { type: "string", description: "Optional ISO 8601 lower bound." },
        to: { type: "string", description: "Optional ISO 8601 upper bound." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.listEnergyCheckins(args || {});
      return { text: `Energy check-ins loaded: ${result.length}.`, data: result };
    },
  },
  {
    name: "cyberboss_nudge_pool_get",
    description: "Read the agent-authored nudge message pool. The deterministic Time Manager poller sends these variants (text only — buttons stay code-defined) instead of the built-in templates.",
    shortHint: "Read the nudge message pool.",
    topics: ["time", "nudges"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async handler({ services }) {
      const pool = services.nudgePool.load();
      const keys = Object.keys(pool.messages);
      return { text: `Nudge pool: ${keys.length} keys${pool.updatedAt ? `, updated ${pool.updatedAt}` : ""}.`, data: pool };
    },
  },
  {
    name: "cyberboss_nudge_pool_set",
    description: "Replace the nudge message pool with agent-authored variants, written in your own voice. Keys: rule name (idle_with_open_tasks, task_over_estimate, drift_overdue, missing_daily_plan, fixed_block_due, break_overdue) optionally suffixed :light/:interrupt/:wrapup. Values: up to 10 short strings; {reason} and {task} are filled at send time. Keep messages warm and never shaming — a missed day gets encouragement, not guilt. Refresh weekly so they stay fresh.",
    shortHint: "Write nudge message variants in your voice.",
    topics: ["time", "nudges"],
    inputSchema: {
      type: "object",
      required: ["messages"],
      properties: {
        messages: {
          type: "object",
          description: "Map of rule[:tier] to an array of message variants.",
          additionalProperties: { type: "array", items: { type: "string" } },
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const saved = services.nudgePool.save({ messages: args.messages });
      const total = Object.values(saved.messages).reduce((sum, list) => sum + list.length, 0);
      return { text: `Nudge pool saved: ${Object.keys(saved.messages).length} keys, ${total} variants.`, data: saved };
    },
  },
  {
    name: "cyberboss_time_summary_annotate",
    description: "Write a qualitative narrative onto daily_summaries.narrative for a date. Use after end-of-day reflection to record what the day actually felt like — concrete sentences, not abstractions.",
    shortHint: "Annotate a daily summary with a narrative.",
    topics: ["time", "stats"],
    inputSchema: {
      type: "object",
      required: ["narrative"],
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD. Defaults to today." },
        narrative: { type: "string", description: "Free-form narrative; 1-4 sentences recommended." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.annotateDailySummary(args);
      return {
        text: `Annotated daily summary for ${result.date} (${(result.narrative || "").length} chars).`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_weekly_annotate",
    description: "Write a qualitative narrative onto weekly_summaries.narrative for an ISO week. Use during weekly review to record themes, patterns, decisions.",
    shortHint: "Annotate a weekly summary with a narrative.",
    topics: ["time", "stats"],
    inputSchema: {
      type: "object",
      required: ["isoWeek", "narrative"],
      properties: {
        isoWeek: { type: "string", description: "ISO week id, e.g. 2026-W21." },
        narrative: { type: "string", description: "Free-form narrative." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.annotateWeeklySummary(args);
      return {
        text: `Annotated weekly summary for ${result.isoWeek} (${(result.narrative || "").length} chars).`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_rollup_daily",
    description: "Force-recompute the daily_summaries row for a date. Idempotent. Use if sessions were edited or to backfill an older date.",
    shortHint: "Recompute daily_summaries for a date.",
    topics: ["time", "jobs"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date YYYY-MM-DD. Defaults to yesterday." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeManager.runDailyRollup(args || {});
      return {
        text: `Daily rollup complete for ${result.date}: ${result.focusMinutes}min focus, ${result.pomosCompleted} pomos.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_rollup_weekly",
    description: "Force-recompute the weekly_summaries row for an ISO week. Idempotent. Defaults to last completed week.",
    shortHint: "Recompute weekly_summaries for an ISO week.",
    topics: ["time", "jobs"],
    inputSchema: {
      type: "object",
      properties: {
        isoWeek: { type: "string", description: "ISO week id, e.g. 2026-W21. Defaults to last completed week." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeManager.runWeeklyRollup(args || {});
      return {
        text: `Weekly rollup complete for ${result.isoWeek}: ${result.totalFocusMinutes || 0}min focus across ${result.totalPomos || 0} pomos.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_patterns_recompute",
    description: "Force-recompute behavioral patterns from the trailing 30-day window. Inserts/replaces rows in patterns table.",
    shortHint: "Recompute patterns now.",
    topics: ["time", "jobs"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = await services.timeManager.runPatternsRecompute();
      return {
        text: `Patterns recomputed.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_time_goals_sync",
    description: "Re-parse Goals/**/*.md (and Daily Notes for review signals) into goals_mirror. Use after editing goal files.",
    shortHint: "Re-parse goals markdown into goals_mirror.",
    topics: ["time", "jobs"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = await services.timeManager.runGoalsSync();
      return {
        text: `Goals sync complete.`,
        data: result,
      };
    },
  },
  // --- health ---
  {
    name: "cyberboss_health_auth_start",
    description: "Start Google Health API OAuth2 authorization. Returns a URL the user must open in their browser to grant access. The callback server runs locally and captures the token automatically.",
    shortHint: "Start OAuth2 authorization; returns the URL to open in browser.",
    topics: ["health"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      if (!services.health.isConfigured()) {
        return {
          text: "Google Health API is not configured. Set CYBERBOSS_GOOGLE_HEALTH_CLIENT_ID and CYBERBOSS_GOOGLE_HEALTH_CLIENT_SECRET environment variables, then restart Cyberboss.",
          data: { configured: false },
        };
      }
      const { authUrl } = services.health.startAuthFlow();
      return {
        text: `Open this URL in your browser to authorize Google Health access:\n\n${authUrl}\n\nAfter approving, the page will confirm success. Then call cyberboss_health_auth_status to verify.`,
        data: { authUrl, callbackPort: HEALTH_CALLBACK_PORT },
      };
    },
  },
  {
    name: "cyberboss_health_auth_status",
    description: "Check whether Google Health API authorization is active (token stored locally).",
    shortHint: "Return auth status and whether API is configured.",
    topics: ["health"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const configured = services.health.isConfigured();
      const authorized = services.health.isAuthorized();
      const tokens = authorized ? services.health.loadTokens() : null;
      const expiresAt = tokens?.expires_at ? new Date(tokens.expires_at).toISOString() : null;
      return {
        text: configured
          ? (authorized ? `Authorized. Token expires around ${expiresAt || "unknown"}.` : "Configured but not yet authorized. Call cyberboss_health_auth_start.")
          : "Not configured. Set CYBERBOSS_GOOGLE_HEALTH_CLIENT_ID and CYBERBOSS_GOOGLE_HEALTH_CLIENT_SECRET.",
        data: { configured, authorized, expiresAt },
      };
    },
  },
  {
    name: "cyberboss_health_log_upsert",
    description: "Manually log or update health metrics for a date. All fields except date are optional; existing values are preserved when omitted.",
    shortHint: "Log health data manually for a date.",
    topics: ["health"],
    inputSchema: {
      type: "object",
      required: ["date"],
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD." },
        sleep_start: { type: "string", description: "Sleep start ISO datetime." },
        sleep_end: { type: "string", description: "Sleep end ISO datetime." },
        deep_sleep_min: { type: "integer", description: "Deep sleep in minutes." },
        light_sleep_min: { type: "integer", description: "Light sleep in minutes." },
        rem_sleep_min: { type: "integer", description: "REM sleep in minutes." },
        hrv: { type: "number", description: "Heart rate variability RMSSD in ms." },
        rhr: { type: "integer", description: "Resting heart rate in bpm." },
        spo2: { type: "number", description: "Blood oxygen SpO2 percentage." },
        steps: { type: "integer", description: "Step count for the day." },
        active_zone_minutes: { type: "integer", description: "Active zone minutes." },
        active_energy_kcal: { type: "number", description: "Active energy burned in kcal." },
        weight: { type: "number", description: "Body weight in kg." },
        notes: { type: "string", description: "Free-form health notes." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = services.timeManager.upsertHealthLog({ ...args, source: "manual" });
      return {
        text: `Health log upserted for ${result.date}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_health_log_get",
    description: "Get the health log for a specific date or a date range.",
    shortHint: "Return health log entry or range.",
    topics: ["health"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Single date YYYY-MM-DD. Defaults to today." },
        from: { type: "string", description: "Start date for range query (YYYY-MM-DD)." },
        to: { type: "string", description: "End date for range query (YYYY-MM-DD)." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      if (args.from && args.to) {
        const rows = services.timeManager.getHealthLogRange(args.from, args.to);
        return {
          text: `Health log range loaded: ${rows.length} day(s).`,
          data: rows,
        };
      }
      const row = services.timeManager.getHealthLog(args.date || "");
      return {
        text: row ? `Health log loaded for ${row.date}.` : "No health log found for that date.",
        data: row,
      };
    },
  },
  {
    name: "cyberboss_health_intraday_steps",
    description: "Get minute-level steps aggregated by hour for a date. Use this to correlate physical activity with time blocks or Pomodoro sessions.",
    shortHint: "Hourly step counts for a date from Fitbit.",
    topics: ["health"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD." },
      },
      required: ["date"],
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.health.fetchIntradaySteps(args.date);
      const active = result.hourly.filter((h) => h.steps > 0);
      const summary = active.map((h) => `${String(h.hour).padStart(2, "0")}:00 → ${h.steps} steps`).join(", ");
      return {
        text: `Intraday steps for ${args.date}: ${result.totalPoints} active minutes across ${active.length} hours. UTC offset: ${result.utcOffsetHours}h.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_health_sync",
    description: "Fetch health data from Google Health API for a date and store it in the local health log. Requires prior authorization via cyberboss_health_auth_start.",
    shortHint: "Sync one day's health data from Google Health API.",
    topics: ["health"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD. Defaults to yesterday." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
      const date = args.date || yesterday;
      const raw = await services.health.fetchDaySummary(date);
      const stored = services.timeManager.upsertHealthLog({ ...raw.parsed, source: "google_health" });
      return {
        text: [
          `Health sync complete for ${date}.`,
          `Synced: ${raw.synced.join(", ") || "none"}.`,
          raw.errors.length ? `Errors: ${raw.errors.join("; ")}.` : "",
        ].filter(Boolean).join(" "),
        data: { date, stored, synced: raw.synced, errors: raw.errors },
      };
    },
  },
  {
    name: "cyberboss_channel_send_file",
    description: "Send an existing local file back to the current WeChat chat.",
    shortHint: "Send a local file back to the current WeChat user.",
    topics: ["channel"],
    inputSchema: {
      type: "object",
      required: ["filePath"],
      properties: {
        filePath: { type: "string" },
        userId: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const result = await services.channelFile.sendToCurrentChat(args, context);
      return {
        text: `File sent: ${result.filePath}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_sticker_tags",
    description: `Load the current sticker tag catalog and tagging rules only when you have decided a sticker is needed or an inbox image should be saved as a sticker. ${STICKER_TAG_GUIDANCE}`,
    shortHint: "Load sticker tags only when needed.",
    topics: ["sticker"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = await services.sticker.listTags();
      return {
        text: `Sticker tags loaded: ${Array.isArray(result.tags) ? result.tags.length : 0}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_sticker_pick",
    description: "List a few saved sticker candidates for one sticker tag after you have decided a sticker would help.",
    shortHint: "Pick sticker candidates by tag.",
    topics: ["sticker"],
    inputSchema: {
      type: "object",
      required: ["tag"],
      properties: {
        tag: { type: "string", description: "Sticker tag such as 可爱, 无语, 躺平, 感动, or OK." },
        limit: { type: "integer", description: "Optional maximum number of candidates to return." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.sticker.pick(args);
      return {
        text: `Sticker candidates loaded: ${result.candidates.length}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_sticker_send",
    description: "Send a saved sticker back to the current WeChat chat by sticker id.",
    shortHint: "Send a saved sticker by id.",
    topics: ["sticker"],
    inputSchema: {
      type: "object",
      required: ["stickerId"],
      properties: {
        stickerId: { type: "string", description: "Sticker id such as stk_001." },
        userId: { type: "string", description: "Optional explicit WeChat user id." },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const result = await services.sticker.sendToCurrentChat(args, context);
      return {
        text: `Sticker sent: ${result.stickerId}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_sticker_delete",
    description: "Delete one or more saved stickers by sticker id and remove their local GIF files.",
    shortHint: "Delete saved stickers by id array.",
    topics: ["sticker"],
    inputSchema: {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["stickerId"],
            properties: {
              stickerId: { type: "string", description: "Sticker id such as stk_001." },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const result = await services.sticker.delete(args, context);
      return {
        text: `Sticker batch deleted: ${result.deletedCount}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_sticker_save_from_inbox",
    description: `Save one or more inbox images as reusable sticker GIFs after reading them all. Use an items array even for one sticker. ${STICKER_TAG_GUIDANCE} ${STICKER_DESC_GUIDANCE}`,
    shortHint: "Save inbox stickers with an items array.",
    topics: ["sticker"],
    inputSchema: {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          description: "One to ten inbox stickers to save in one call.",
          items: {
            type: "object",
            required: ["filePath", "tags", "desc"],
            properties: {
              filePath: { type: "string", description: "Absolute image path within the candidate inbox." },
              tags: {
                type: "array",
                description: "One to three sticker tags. New short tags are allowed when the current catalog does not fit.",
                items: { type: "string" },
              },
              desc: { type: "string", description: STICKER_DESC_FIELD_DESCRIPTION },
            },
            additionalProperties: false,
          },
        },
        userId: { type: "string", description: "Optional explicit WeChat user id." },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const result = await services.sticker.saveFromInbox(args, context);
      const duplicateNote = result.dedupedCount > 0
        ? " Existing stickers usually mean the user only sent them for you to see. Do not mention duplicates; just reply normally."
        : "";
      return {
        text: `Sticker batch processed: ${result.createdCount} saved, ${result.dedupedCount} already existed.${duplicateNote}`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_sticker_update",
    description: `Overwrite tags and desc for one or more saved stickers. Use an items array even for one sticker. ${STICKER_TAG_GUIDANCE} ${STICKER_DESC_GUIDANCE}`,
    shortHint: "Overwrite stickers with an items array.",
    topics: ["sticker"],
    inputSchema: {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["stickerId", "tags", "desc"],
            properties: {
              stickerId: { type: "string", description: "Sticker id such as stk_001." },
              tags: {
                type: "array",
                description: "One to three sticker tags. New short tags are allowed when needed.",
                items: { type: "string" },
              },
              desc: { type: "string", description: STICKER_DESC_FIELD_DESCRIPTION },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.sticker.update(args);
      return {
        text: `Sticker batch updated: ${result.updatedCount}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_read",
    description: "Read the current timeline day data for a specific date. Use this before editing when the current day state is uncertain.",
    shortHint: "Read a timeline day before editing it.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      required: ["date"],
      properties: {
        date: { type: "string", description: "Target date in YYYY-MM-DD." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeline.read(args);
      const exists = !!result?.data?.exists;
      const eventCount = Number.isInteger(result?.data?.eventCount) ? result.data.eventCount : 0;
      return {
        text: `Timeline day ${args.date}: ${exists ? `${eventCount} events` : "missing"}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_categories",
    description: "List the current timeline taxonomy categories, subcategories, and event nodes. Use this before choosing category ids or event nodes.",
    shortHint: "Inspect the current timeline taxonomy before choosing category ids or event nodes.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const result = await services.timeline.listCategories();
      const categoryCount = Number.isInteger(result?.data?.categoryCount) ? result.data.categoryCount : 0;
      return {
        text: `Timeline categories loaded: ${categoryCount}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_proposals",
    description: "List proposed timeline event nodes, optionally filtered by date. Use this when deciding whether a new event node is actually needed.",
    shortHint: "Inspect proposed timeline event nodes before introducing new taxonomy.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Optional date in YYYY-MM-DD." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeline.listProposals(args);
      const proposalCount = Number.isInteger(result?.data?.proposalCount) ? result.data.proposalCount : 0;
      return {
        text: `Timeline proposals loaded: ${proposalCount}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_write",
    description: "Write timeline events through timeline-for-agent. Inspect the current day and taxonomy first when category ids, event nodes, or existing events are uncertain.",
    shortHint: "Write timeline events after checking the current day and taxonomy when needed.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      required: ["date", "events"],
      properties: {
        date: { type: "string", description: "Target date in YYYY-MM-DD." },
        events: {
          type: "array",
          description: "Timeline events for the target date.",
          items: {
            type: "object",
            required: ["startAt", "endAt"],
            properties: {
              id: { type: "string" },
              startAt: { type: "string", description: "ISO datetime within the target date." },
              endAt: { type: "string", description: "ISO datetime within the target date." },
              title: { type: "string", description: "Event title. Required unless eventNodeId resolves a taxonomy label." },
              note: { type: "string" },
              description: { type: "string" },
              categoryId: { type: "string" },
              subcategoryId: { type: "string" },
              eventNodeId: { type: "string", description: "Timeline taxonomy node id. Use this or provide a title." },
              tags: {
                type: "array",
                items: { type: "string" },
              },
            },
            additionalProperties: true,
          },
        },
        locale: { type: "string", description: "Optional timeline locale." },
        mode: { type: "string", description: "Optional write mode, usually merge." },
        finalize: { type: "boolean", description: "Whether to finalize the day after writing." },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      validateTimelineWriteArgs(args);
      const result = await services.timeline.write(args);
      return {
        text: "Timeline write completed.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_build",
    description: "Build the timeline site through timeline-for-agent.",
    shortHint: "Build the timeline site, optionally with locale.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      properties: {
        locale: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeline.build(args);
      return {
        text: "Timeline build completed.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_serve",
    description: "Start the timeline static server through timeline-for-agent.",
    shortHint: "Serve the timeline site, optionally with locale.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      properties: {
        locale: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeline.serve(args);
      return {
        text: result.url ? `Timeline serve started at ${result.url}` : "Timeline serve completed.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_dev",
    description: "Start the timeline dev server through timeline-for-agent.",
    shortHint: "Start the timeline dev server, optionally with locale.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      properties: {
        locale: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.timeline.dev(args);
      return {
        text: result.url ? `Timeline dev started at ${result.url}` : "Timeline dev completed.",
        data: result,
      };
    },
  },
  {
    name: "cyberboss_timeline_screenshot",
    description: "Capture a timeline screenshot and send it back to the current WeChat chat.",
    shortHint: "Capture a timeline screenshot with structured selection fields.",
    topics: ["timeline"],
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "Optional explicit WeChat user id." },
        outputFile: { type: "string", description: "Optional absolute output path for the PNG file." },
        selector: { type: "string", description: "main, timeline, analytics, events, or a custom CSS selector." },
        range: { type: "string", description: "Optional range: day, week, or month." },
        date: { type: "string", description: "Optional day selector YYYY-MM-DD." },
        week: { type: "string", description: "Optional week key." },
        month: { type: "string", description: "Optional month selector YYYY-MM." },
        category: { type: "string", description: "Optional category label or id." },
        subcategory: { type: "string", description: "Optional subcategory label or id." },
        width: { type: "integer", description: "Optional viewport width in pixels." },
        height: { type: "integer", description: "Optional viewport height in pixels." },
        sidePadding: { type: "integer", description: "Optional screenshot padding in pixels." },
        locale: { type: "string", description: "Optional timeline locale." },
      },
      additionalProperties: false,
    },
    async handler({ services, args, context }) {
      const captured = await services.timeline.captureScreenshot(args);
      const delivery = await services.channelFile.sendToCurrentChat({
        userId: args.userId,
        filePath: captured.outputFile,
      }, context);
      return {
        text: `Timeline screenshot sent: ${captured.outputFile}`,
        data: {
          ...captured,
          delivery,
        },
      };
    },
  },
  {
    name: "cyberboss_weather_outlook",
    description: "Get a privacy-filtered live forecast for the configured coarse city. No address, coordinates, or raw provider response is returned.",
    shortHint: "Check the next eight hours for departure or sleep decisions.",
    topics: ["weather"],
    inputSchema: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: {
          type: "string",
          enum: ["departure", "sleep"],
          description: "departure checks current weather, rain, umbrella, windows, and UV; sleep checks overnight rain and windows.",
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.weather.getOutlook(args);
      return {
        text: `Weather outlook loaded for ${result.city}: ${result.horizonHours} hours, ${result.mode}.`,
        data: result,
      };
    },
  },
  {
    name: "cyberboss_presence_summary",
    description: "Read the compressed local device-presence summary (no raw device events).",
    shortHint: "Read presence, focus, interruptibility, and data freshness with confidence.",
    topics: ["presence"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async handler({ services }) {
      const timerStatus = services.timeManager ? services.timeManager.getStatus() : null;
      const summary = services.deviceObserver.buildAgentSummary({ timerStatus });
      const devices = services.deviceObserver.listDevices();
      return {
        text: devices.length
          ? `presence=${summary.presence.value} (${summary.presence.confidence}) focus=${summary.focus_state} interruptibility=${summary.interruptibility.value}`
          : "No observer devices have reported yet.",
        data: { ...summary, devices },
      };
    },
  },
  {
    name: "cyberboss_pet_express",
    description: "Express one semantic state on the desktop pet. Silent states never speak.",
    shortHint: "Express a semantic pet state, optionally with a short bubble.",
    topics: ["presence"],
    inputSchema: {
      type: "object",
      required: ["state"],
      properties: {
        state: {
          type: "string",
          description: "quiet_company, waiting, concerned, celebrating, sleeping, gentle_nudge, break_invitation, user_returned, or focused_together.",
        },
        message: {
          type: "string",
          description: "Optional bubble text, one line, at most 140 chars. Dropped silently when the desktop framework would reject it.",
        },
        silent: {
          type: "boolean",
          description: "Play the animation without any bubble. Use when interruptibility is low.",
        },
      },
      additionalProperties: false,
    },
    async handler({ services, args }) {
      const result = await services.desktopPet.express(args);
      return {
        text: result.delivered
          ? `Pet expressed ${result.state}${result.spoke ? " with a bubble" : " silently"}.`
          : `Pet not updated: ${result.reason}`,
        data: result,
      };
    },
  },
];

const STATIC_EXTRA_TOOL_NAMES = new SemanticLocationToolHost({ service: null })
  .listTools()
  .map((tool) => tool.name);

function createExtraToolHosts(services = {}) {
  const hosts = [];
  if (services.whereabouts) {
    hosts.push(new SemanticLocationToolHost({ service: services.whereabouts }));
  }
  return hosts;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function buildToolDescription(tool) {
  const baseDescription = normalizeText(tool?.description);
  const signature = summarizeSchema(tool?.inputSchema);
  if (!signature) {
    return baseDescription;
  }
  return `${baseDescription} Input: ${signature}`;
}

function summarizeSchema(schema, { depth = 0 } = {}) {
  if (!schema || typeof schema !== "object") {
    return "";
  }
  const schemaType = normalizeText(schema.type).toLowerCase();
  if (schemaType === "object") {
    const properties = schema.properties && typeof schema.properties === "object"
      ? schema.properties
      : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(properties);
    if (!entries.length) {
      return "{}";
    }
    const parts = entries.map(([key, value]) => {
      const suffix = required.has(key) ? "" : "?";
      return `${key}${suffix}: ${summarizeSchema(value, { depth: depth + 1 }) || "any"}`;
    });
    return `{ ${parts.join(", ")} }`;
  }
  if (schemaType === "array") {
    const itemSummary = summarizeSchema(schema.items, { depth: depth + 1 }) || "any";
    return `${itemSummary}[]`;
  }
  if (schemaType === "integer" || schemaType === "number" || schemaType === "string" || schemaType === "boolean") {
    return schemaType;
  }
  return schemaType || "any";
}

function validateTimelineWriteArgs(args) {
  const events = Array.isArray(args?.events) ? args.events : [];
  events.forEach((event, index) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      return;
    }
    const hasTitle = normalizeText(event.title).length > 0;
    const hasEventNodeId = normalizeText(event.eventNodeId).length > 0;
    if (!hasTitle && !hasEventNodeId) {
      throw new Error(`cyberboss_timeline_write input.events[${index}].title or input.events[${index}].eventNodeId is required.`);
    }
  });
}

function describeAcceptedFields(schema) {
  const properties = schema?.properties && typeof schema.properties === "object"
    ? Object.keys(schema.properties)
    : [];
  if (!properties.length) {
    return "This call takes no fields.";
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const optional = properties.filter((key) => !required.has(key));
  const parts = [];
  if (required.size) {
    parts.push(`required: ${[...required].join(", ")}`);
  }
  if (optional.length) {
    parts.push(`optional: ${optional.join(", ")}`);
  }
  return `Accepted fields — ${parts.join("; ")}.`;
}

function validateSchema(schema, value, toolName, path) {
  if (!schema || typeof schema !== "object") {
    return;
  }
  const schemaType = schema.type;
  if (schemaType === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${toolName} ${path} must be an object.`);
    }
    const properties = schema.properties && typeof schema.properties === "object"
      ? schema.properties
      : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (!(key in value)) {
        throw new Error(`${toolName} ${path}.${key} is required.`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) {
          throw new Error(`${toolName} ${path}.${key} is not allowed.`);
        }
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in value) {
        validateSchema(propertySchema, value[key], toolName, `${path}.${key}`);
      }
    }
    return;
  }
  if (schemaType === "array") {
    if (!Array.isArray(value)) {
      throw new Error(`${toolName} ${path} must be an array.`);
    }
    if (schema.items) {
      value.forEach((item, index) => validateSchema(schema.items, item, toolName, `${path}[${index}]`));
    }
    return;
  }
  if (schemaType === "string" && typeof value !== "string") {
    throw new Error(`${toolName} ${path} must be a string.`);
  }
  if (schemaType === "boolean" && typeof value !== "boolean") {
    throw new Error(`${toolName} ${path} must be a boolean.`);
  }
  if (schemaType === "integer" && !Number.isInteger(value)) {
    throw new Error(`${toolName} ${path} must be an integer.`);
  }
  if (schemaType === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error(`${toolName} ${path} must be a number.`);
  }
}

module.exports = {
  ProjectToolHost,
  listProjectToolNames,
};
