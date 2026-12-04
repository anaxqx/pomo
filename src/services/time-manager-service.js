const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const presenceScore = require("./presence-score");
const { parseAbsoluteTime } = require("./reminder-service");

const TIMER_MODES = new Set([
  "pomo",
  "short_break",
  "long_break",
  "stopwatch",
  "drift",
  "admin",
  "meal",
]);

const DEFAULT_MODE_MINUTES = {
  pomo: 25,
  short_break: 5,
  long_break: 15,
  meal: 30,
  admin: 15,
  drift: 0,
  stopwatch: 0,
};

const DEFAULT_SETTINGS = {
  pomodoroMinutes: 25,
  shortBreakMinutes: 5,
  longBreakMinutes: 15,
  autoStartBreaks: false,
  autoStartPomodoros: false,
  longBreakInterval: 4,
  autoCheckTasks: false,
  checkToBottom: false,
  alarmSound: "bell",
  alarmRepeat: 3,
  focusSound: "none",
  focusVolume: 100,
  hourFormat: "24",
  darkModeWhenRunning: false,
  whiteNoiseUrl: "",
};

class TimeManagerService {
  constructor({ config, now = () => new Date() }) {
    this.config = config;
    this.now = now;
    this.store = new TimeManagerStore({ filePath: config.timeManagerDbFile });
  }

  createTask({
    title = "",
    projectId = "",
    projectName = "",
    notes = "",
    estimatedPomos = 1,
    estimatedMinutes = undefined,
    estimateUnit = "pomo",
    sortOrder = 0,
    deadline = undefined,
    priority = undefined,
    energy_level = undefined,
    goal_ref = undefined,
    defer_until = undefined,
    parentTaskId = undefined,
  } = {}) {
    const normalizedTitle = normalizeText(title);
    if (!normalizedTitle) {
      throw new Error("Task title cannot be empty.");
    }

    const now = this.nowIso();
    const resolvedProjectId = this.resolveProjectId({ projectId, projectName, now });
    const normalizedParentTaskId = normalizeText(parentTaskId);
    if (normalizedParentTaskId && !this.store.getTask(normalizedParentTaskId)) {
      throw new Error("Parent task not found.");
    }
    const task = {
      id: crypto.randomUUID(),
      project_id: resolvedProjectId,
      title: normalizedTitle,
      notes: normalizeText(notes),
      estimated_pomos: normalizeNonNegativeInteger(estimatedPomos, 1),
      estimated_minutes: normalizeEstimatedMinutes({ estimatedMinutes, estimatedPomos }),
      estimate_unit: normalizeEstimateUnit(estimateUnit),
      completed_at: null,
      sort_order: normalizeInteger(sortOrder, 0),
      created_at: now,
      updated_at: now,
      deadline: normalizeIsoTime(deadline) || null,
      priority: normalizePriority(priority),
      energy_level: normalizeEnergyLevel(energy_level),
      goal_ref: normalizeText(goal_ref) || null,
      defer_until: normalizeIsoDate(defer_until) || null,
      parent_task_id: normalizedParentTaskId || null,
    };
    this.store.insertTask(task);
    if (task.parent_task_id) this.reopenAncestors(task.parent_task_id);
    return this.buildTaskResult(this.store.getTask(task.id));
  }

  updateTask({
    taskId = "",
    title = undefined,
    projectId = undefined,
    projectName = undefined,
    notes = undefined,
    estimatedPomos = undefined,
    estimatedMinutes = undefined,
    estimateUnit = undefined,
    sortOrder = undefined,
    completed = undefined,
    deadline = undefined,
    priority = undefined,
    energy_level = undefined,
    goal_ref = undefined,
    defer_until = undefined,
    parentTaskId = undefined,
  } = {}) {
    const id = normalizeText(taskId);
    const current = this.store.getTask(id);
    if (!current) {
      throw new Error("Task not found.");
    }

    const now = this.nowIso();
    let nextProjectId = current.project_id;
    if (projectName !== undefined || projectId !== undefined) {
      nextProjectId = this.resolveProjectId({ projectId, projectName, now });
    }
    const nextParentTaskId = parentTaskId === undefined
      ? (current.parent_task_id || null)
      : (normalizeText(parentTaskId) || null);
    if (nextParentTaskId) {
      if (nextParentTaskId === id) {
        throw new Error("A task cannot be its own parent.");
      }
      if (!this.store.getTask(nextParentTaskId)) {
        throw new Error("Parent task not found.");
      }
      if (this.store.wouldCreateTaskCycle({ taskId: id, parentTaskId: nextParentTaskId })) {
        throw new Error("Parent task would create a cycle.");
      }
    }

    const next = {
      id,
      project_id: nextProjectId || null,
      title: title === undefined ? current.title : normalizeText(title),
      notes: notes === undefined ? current.notes : normalizeText(notes),
      estimated_pomos: estimatedPomos === undefined
        ? current.estimated_pomos
        : normalizeNonNegativeInteger(estimatedPomos, current.estimated_pomos),
      estimated_minutes: estimatedMinutes === undefined
        ? current.estimated_minutes
        : normalizeNonNegativeInteger(estimatedMinutes, current.estimated_minutes),
      estimate_unit: estimateUnit === undefined
        ? current.estimate_unit
        : normalizeEstimateUnit(estimateUnit),
      completed_at: completed === undefined
        ? current.completed_at
        : (completed ? (current.completed_at || now) : null),
      sort_order: sortOrder === undefined ? current.sort_order : normalizeInteger(sortOrder, current.sort_order),
      updated_at: now,
      deadline: deadline === undefined
        ? (current.deadline || null)
        : (normalizeIsoTime(deadline) || null),
      priority: priority === undefined
        ? (current.priority !== undefined ? current.priority : 1)
        : normalizePriority(priority),
      energy_level: energy_level === undefined
        ? (current.energy_level || "medium")
        : normalizeEnergyLevel(energy_level),
      goal_ref: goal_ref === undefined
        ? (current.goal_ref || null)
        : (normalizeText(goal_ref) || null),
      defer_until: defer_until === undefined
        ? (current.defer_until || null)
        : (normalizeIsoDate(defer_until) || null),
      parent_task_id: nextParentTaskId,
    };
    if (!next.title) {
      throw new Error("Task title cannot be empty.");
    }
    if (completed === true && this.store.getChildTaskStats(id).child_count > 0
      && this.store.getDescendantTasks(id).some((child) => !child.completed_at)) {
      throw new Error("Complete all child tasks before closing the parent deliverable.");
    }

    this.store.updateTask(next);
    if (completed === false && next.parent_task_id) this.reopenAncestors(next.parent_task_id);
    if (nextParentTaskId && nextParentTaskId !== current.parent_task_id && !next.completed_at) {
      this.reopenAncestors(nextParentTaskId);
    }
    return this.buildTaskResult(this.store.getTask(id));
  }

  reopenAncestors(parentTaskId) {
    let id = parentTaskId;
    while (id) {
      const parent = this.store.getTask(id);
      if (!parent) break;
      if (parent.completed_at) this.store.updateTask({ ...parent, completed_at: null, updated_at: this.nowIso() });
      id = parent.parent_task_id;
    }
  }

  abandonTask({ taskId = "" } = {}) {
    const id = normalizeText(taskId);
    const current = this.store.getTask(id);
    if (!current) {
      throw new Error("Task not found.");
    }
    const now = this.nowIso();
    this.store.setTaskAbandoned({ id, abandonedAt: now, updatedAt: now });

    // Emit agent event
    const cooldownKey = `event:task_abandoned:${id}`;
    if (!this.store.isAgentEventCoolingDown(cooldownKey, now, 60)) {
      this.store.insertAgentEvent({
        id: crypto.randomUUID(),
        kind: "event:task_abandoned",
        cooldownKey,
        payloadJson: JSON.stringify({ taskId: id, title: current.title }),
        triggeredAt: now,
        createdAt: now,
      });
    }

    return this.buildTaskResult(this.store.getTask(id));
  }

  recommendCandidates({ now, limit } = {}) {
    const { recommend } = require("./recommender");
    return recommend({
      service: this,
      now: now ? new Date(now) : this.now(),
      limit: limit || 5,
    });
  }

  completeTask({ taskId = "", completed = true } = {}) {
    return this.updateTask({ taskId, completed });
  }

  listProjects() {
    return {
      projects: this.store.listProjects().map(mapProjectRow),
    };
  }

  createProject({ name = "" } = {}) {
    const normalizedName = normalizeText(name);
    if (!normalizedName) throw new Error("Project name cannot be empty.");
    const existing = this.store.findProjectByName(normalizedName);
    if (existing) return mapProjectRow(existing);
    const now = this.nowIso();
    const project = {
      id: crypto.randomUUID(),
      name: normalizedName,
      color: pickProjectColor(normalizedName),
      created_at: now,
      updated_at: now,
      archived_at: null,
    };
    this.store.insertProject(project);
    return mapProjectRow(this.store.getProject(project.id));
  }

  archiveProject({ projectId = "", archived = true } = {}) {
    const id = normalizeText(projectId);
    const current = this.store.getProject(id);
    if (!current) throw new Error("Project not found.");
    const archivedAt = archived ? (current.archived_at || this.nowIso()) : null;
    this.store.setProjectArchived({ id, archivedAt, updatedAt: this.nowIso() });
    return mapProjectRow(this.store.getProject(id));
  }

  getSettings() {
    return this.store.getSettings();
  }

  updateSettings(settings = {}) {
    const next = normalizeSettings({
      ...this.getSettings(),
      ...(settings && typeof settings === "object" ? settings : {}),
    });
    this.store.saveSettings(next, this.nowIso());
    return next;
  }

  hideTask({ taskId = "", hidden = true } = {}) {
    const id = normalizeText(taskId);
    const current = this.store.getTask(id);
    if (!current) {
      throw new Error("Task not found.");
    }
    this.store.setTaskHidden({
      id,
      hiddenAt: hidden ? this.nowIso() : null,
      updatedAt: this.nowIso(),
    });
    return this.buildTaskResult(this.store.getTask(id));
  }

  deleteTask({ taskId = "" } = {}) {
    const id = normalizeText(taskId);
    const current = this.store.getTask(id);
    if (!current) {
      throw new Error("Task not found.");
    }
    const deletedAt = this.nowIso();
    this.store.setTaskDeleted({
      id,
      deletedAt,
      updatedAt: deletedAt,
    });
    return {
      id,
      deletedAt,
    };
  }

  deleteSession({ sessionId = "" } = {}) {
    const id = normalizeText(sessionId);
    const current = this.store.getSession(id);
    if (!current || current.deleted_at) {
      throw new Error("Timer record not found.");
    }
    if (current.active || !current.end_at) {
      throw new Error("Stop the timer before deleting its record.");
    }
    const deletedAt = this.nowIso();
    this.store.setSessionDeleted({ id, deletedAt, updatedAt: deletedAt });
    return { id, deletedAt };
  }

  listTasks({ includeCompleted = false, includeHidden = false, includeAbandoned = false, projectId = "" } = {}) {
    return {
      tasks: this.store.listTasks({
        includeCompleted: Boolean(includeCompleted),
        includeHidden: Boolean(includeHidden),
        includeAbandoned: Boolean(includeAbandoned),
        projectId: normalizeText(projectId),
      }).map((row) => this.buildTaskResult(row)),
    };
  }

  startSession({
    mode = "pomo",
    taskId = "",
    projectId = "",
    projectName = "",
    plannedMinutes = undefined,
    startedAt = "",
    note = "",
    autoStarted = false,
  } = {}) {
    const normalizedMode = normalizeMode(mode);
    const normalizedTaskId = normalizeText(taskId);
    const task = normalizedTaskId ? this.store.getTask(normalizedTaskId) : null;
    if (normalizedTaskId && !task) {
      throw new Error("Task not found.");
    }
    if (task && this.store.getChildTaskStats(task.id).child_count > 0) {
      throw new Error("Start a timer on a leaf task, not a parent deliverable.");
    }
    const active = this.store.getActiveSession();
    let autoStoppedSessionId = null;
    if (active) {
      // Validate the new task before stopping the current session.
      this.stopSession({ sessionId: active.id });
      autoStoppedSessionId = active.id;
    }

    const now = this.nowIso();
    const resolvedProjectId = task?.project_id
      || this.resolveProjectId({ projectId, projectName, now });
    const session = {
      id: crypto.randomUUID(),
      task_id: normalizedTaskId || null,
      project_id: resolvedProjectId || null,
      mode: normalizedMode,
      start_at: normalizeIsoTime(startedAt) || now,
      end_at: null,
      planned_minutes: normalizePlannedMinutes(plannedMinutes, normalizedMode, this.getSettings()),
      note: normalizeText(note),
      active: 1,
      paused_at: null,
      paused_seconds: 0,
      auto_started: autoStarted ? 1 : 0,
      created_at: now,
      updated_at: now,
    };
    this.store.insertSession(session);
    const result = this.buildSessionResult(this.store.getSession(session.id));
    if (autoStoppedSessionId) {
      result.autoStoppedSessionId = autoStoppedSessionId;
    }
    return result;
  }

  stopSession({ sessionId = "", endedAt = "", note = "" } = {}) {
    const id = normalizeText(sessionId);
    const current = id ? this.store.getSession(id) : this.store.getActiveSession();
    if (!current || current.end_at) {
      throw new Error("No active timer session found.");
    }

    const endAt = normalizeIsoTime(endedAt) || this.nowIso();
    if (Date.parse(endAt) < Date.parse(current.start_at)) {
      throw new Error("Session end time cannot be before start time.");
    }

    const pausedSeconds = computePausedSecondsAt(current, endAt);
    const nextNote = normalizeText(note) || current.note || "";
    this.store.stopSession({
      id: current.id,
      endAt,
      note: nextNote,
      pausedSeconds,
      updatedAt: this.nowIso(),
    });
    return this.buildSessionResult(this.store.getSession(current.id));
  }

  advanceElapsedSession({ at = "" } = {}) {
    const active = this.store.getActiveSession();
    if (!active || active.paused_at || !active.planned_minutes) {
      return { transitioned: false, stopped: null, started: null };
    }

    const nowIso = normalizeIsoTime(at) || this.nowIso();
    const plannedEndMs = Date.parse(active.start_at)
      + (active.planned_minutes * 60 + normalizeNonNegativeInteger(active.paused_seconds, 0)) * 1000;
    if (!Number.isFinite(plannedEndMs) || Date.parse(nowIso) < plannedEndMs) {
      return { transitioned: false, stopped: null, started: null };
    }

    // The server owns expiry. Credit exactly the configured duration even if
    // the process notices a little late; a backgrounded browser must not turn
    // that delay into extra focus time.
    const stopped = this.stopSession({
      sessionId: active.id,
      endedAt: new Date(plannedEndMs).toISOString(),
    });
    const settings = this.getSettings();
    let completedTask = null;

    if (settings.autoCheckTasks && stopped.mode === "pomo" && stopped.task) {
      const estimate = normalizeNonNegativeInteger(stopped.task.estimatedPomos, 0);
      if (!stopped.task.childCount && estimate > 0 && stopped.task.completedPomos >= estimate && !stopped.task.completedAt) {
        completedTask = this.completeTask({ taskId: stopped.task.id });
      }
    }

    let nextMode = "";
    let nextTaskId = "";
    let autoLoopCapped = false;
    if (settings.autoStartBreaks && stopped.mode === "pomo") {
      const completedToday = this.getTodayTimeline().actual
        .filter((session) => session.mode === "pomo" && session.endAt).length;
      const interval = normalizePositiveInteger(
        settings.longBreakInterval,
        DEFAULT_SETTINGS.longBreakInterval
      );
      nextMode = completedToday > 0 && completedToday % interval === 0
        ? "long_break"
        : "short_break";
      // Keep the focus-task association through the break so the next
      // auto-start can resume it when it is still open.
      nextTaskId = stopped.task?.childCount ? "" : (stopped.taskId || "");
    } else if (
      settings.autoStartPomodoros
      && (stopped.mode === "short_break" || stopped.mode === "long_break")
    ) {
      nextMode = "pomo";
      nextTaskId = this.resolveNextFocusTaskId(stopped.taskId);
    }

    // Unattended auto-start chains stop at a cap (D57): every auto-started
    // session in the trailing run counts, and any manual start/stop resets the
    // run. Without this, autoStartBreaks + autoStartPomodoros cycle forever.
    if (nextMode) {
      const cap = this.resolveAutoLoopMaxSessions();
      if (cap > 0 && this.store.countTrailingAutoStartedSessions() >= cap) {
        nextMode = "";
        autoLoopCapped = true;
      }
    }

    const started = nextMode
      ? this.startSession({ mode: nextMode, taskId: nextTaskId, autoStarted: true })
      : null;
    return {
      transitioned: true,
      stopped,
      started,
      completedTask,
      autoLoopCapped,
    };
  }

  resolveAutoLoopMaxSessions() {
    const raw = this.config?.timerAutoLoopMaxSessions;
    return Number.isInteger(raw) && raw >= 0 ? raw : 8;
  }

  resolveNextFocusTaskId(preferredTaskId = "") {
    const today = formatDate(this.now(), this.resolveTimeZone());
    const openTasks = this.listTasks().tasks
      .filter((task) => task.childCount === 0 && (!task.deferUntil || task.deferUntil <= today));
    const preferred = openTasks.find((task) => task.id === normalizeText(preferredTaskId));
    return preferred?.id || openTasks[0]?.id || "";
  }

  pauseSession({ sessionId = "", pausedAt = "" } = {}) {
    const id = normalizeText(sessionId);
    const current = id ? this.store.getSession(id) : this.store.getActiveSession();
    if (!current || current.end_at) {
      throw new Error("No active timer session found.");
    }
    if (current.paused_at) {
      return this.buildSessionResult(current);
    }
    const nextPausedAt = normalizeIsoTime(pausedAt) || this.nowIso();
    if (Date.parse(nextPausedAt) < Date.parse(current.start_at)) {
      throw new Error("Session pause time cannot be before start time.");
    }
    this.store.pauseSession({
      id: current.id,
      pausedAt: nextPausedAt,
      updatedAt: this.nowIso(),
    });
    return this.buildSessionResult(this.store.getSession(current.id));
  }

  setSessionPauseReason({ sessionId = "", reason = "" } = {}) {
    const id = normalizeText(sessionId);
    const current = id ? this.store.getSession(id) : this.store.getActiveSession();
    if (!current) {
      throw new Error("Session not found.");
    }
    const normalizedReason = normalizeText(reason).slice(0, 200);
    this.store.setSessionPauseReason({ id: current.id, reason: normalizedReason || null, updatedAt: this.nowIso() });
    return this.buildSessionResult(this.store.getSession(current.id));
  }

  resumeSession({ sessionId = "", resumedAt = "" } = {}) {
    const id = normalizeText(sessionId);
    const current = id ? this.store.getSession(id) : this.store.getActiveSession();
    if (!current || current.end_at) {
      throw new Error("No active timer session found.");
    }
    if (!current.paused_at) {
      return this.buildSessionResult(current);
    }
    const nextResumedAt = normalizeIsoTime(resumedAt) || this.nowIso();
    if (Date.parse(nextResumedAt) < Date.parse(current.paused_at)) {
      throw new Error("Session resume time cannot be before pause time.");
    }
    const pausedSeconds = computePausedSecondsAt(current, nextResumedAt);
    this.store.resumeSession({
      id: current.id,
      pausedSeconds,
      updatedAt: this.nowIso(),
    });
    return this.buildSessionResult(this.store.getSession(current.id));
  }

  getStatus() {
    const active = this.store.getActiveSession();
    if (!active) {
      return {
        active: null,
        state: "idle",
      };
    }
    const session = this.buildSessionResult(active);
    return {
      state: active.paused_at ? "paused" : "running",
      active: {
        ...session,
        elapsedSeconds: computeActiveElapsedSeconds(active, this.nowIso()),
        remainingSeconds: computeRemainingSeconds(
          active.start_at,
          active.planned_minutes,
          this.nowIso(),
          active.paused_seconds,
          active.paused_at
        ),
      },
    };
  }

  getTodayTimeline({ date = "" } = {}) {
    const targetDate = normalizeDate(date) || formatDate(this.now(), this.resolveTimeZone());
    const sessions = this.store.listSessions().map((row) => this.buildSessionResult(row));
    const actual = sessions.filter((session) => sessionTouchesDate(session, targetDate, this.resolveTimeZone()));
    const plan = this.store.getDailyPlan(targetDate);
    return {
      date: targetDate,
      plan: plan ? mapDailyPlanRow(plan) : null,
      actual,
      active: this.getStatus().active,
    };
  }

  getDailySummary(date) {
    const targetDate = normalizeDate(date) || formatDate(this.now(), this.resolveTimeZone());
    const row = this.store.getDailySummaryRow(targetDate);
    return row ? mapDailySummaryRow(row) : null;
  }

  getDailySummaryRange(from, to) {
    const fromDate = normalizeDate(from);
    const toDate = normalizeDate(to);
    if (!fromDate || !toDate) {
      throw new Error("Invalid date range. Use YYYY-MM-DD.");
    }
    return this.store.getDailySummaryRange(fromDate, toDate).map(mapDailySummaryRow);
  }

  listRecentAgentEvents(limit = 20) {
    return this.store.listRecentAgentEvents(normalizeNonNegativeInteger(limit, 20));
  }

  annotateDailySummary({ date, narrative } = {}) {
    const targetDate = normalizeDate(date) || formatDate(this.now(), this.resolveTimeZone());
    const text = typeof narrative === "string" ? narrative : "";
    const row = this.store.updateDailyNarrative(targetDate, text, this.nowIso());
    return mapDailySummaryRow(row);
  }

  getWeeklySummary(isoWeek) {
    const key = normalizeText(isoWeek);
    if (!key) {
      throw new Error("isoWeek is required (e.g. 2026-W21).");
    }
    const row = this.store.getWeeklySummaryRow(key);
    return row ? mapWeeklySummaryRow(row) : null;
  }

  annotateWeeklySummary({ isoWeek, narrative } = {}) {
    const key = normalizeText(isoWeek);
    if (!key) {
      throw new Error("isoWeek is required (e.g. 2026-W21).");
    }
    const text = typeof narrative === "string" ? narrative : "";
    const row = this.store.updateWeeklyNarrative(key, text, this.nowIso());
    return mapWeeklySummaryRow(row);
  }

  getPatterns() {
    return this.store.getAllPatterns();
  }

  listGoals({ level = "", status = "active" } = {}) {
    const allowedLevels = new Set(["", "three_year", "yearly", "monthly", "weekly", "project"]);
    const lvl = allowedLevels.has(level) ? level : "";
    const allowedStatus = new Set(["", "active", "completed", "archived"]);
    const st = allowedStatus.has(status) ? status : "active";
    return this.store.listGoals({ level: lvl, status: st }).map(mapGoalRow);
  }

  async runDailyRollup({ date } = {}) {
    const job = require("../jobs/daily-rollup");
    const report = await job.run(this.config, { date });
    return report;
  }

  async runWeeklyRollup({ isoWeek } = {}) {
    const job = require("../jobs/weekly-rollup");
    const report = await job.run(this.config, { isoWeek });
    return report;
  }

  async runPatternsRecompute() {
    const job = require("../jobs/patterns-recompute");
    const report = await job.run(this.config);
    return report;
  }

  async runGoalsSync() {
    const job = require("../jobs/goals-sync");
    const report = await job.run(this.config);
    return report;
  }

  async completeGoal({ goalId = "", completed = true } = {}) {
    const job = require("../jobs/goals-sync");
    return job.setGoalCompletion(this.config, {
      goalId: normalizeText(goalId),
      completed: Boolean(completed),
    });
  }

  async completeGoalMilestone({ goalId = "", milestoneId = "", completed = true } = {}) {
    const job = require("../jobs/goals-sync");
    return job.setGoalMilestoneCompletion(this.config, {
      goalId: normalizeText(goalId),
      milestoneId: normalizeText(milestoneId),
      completed: Boolean(completed),
    });
  }

  async addGoal({ title = "", parentGoalId = "" } = {}) {
    const job = require("../jobs/goals-sync");
    return job.addGoal(this.config, {
      title: normalizeText(title),
      parentGoalId: normalizeText(parentGoalId),
    });
  }

  async addGoalMilestone({ goalId = "", text = "" } = {}) {
    const job = require("../jobs/goals-sync");
    return job.addGoalMilestone(this.config, {
      goalId: normalizeText(goalId),
      text: normalizeText(text),
    });
  }

  async editGoalMilestone({ goalId = "", milestoneId = "", text = "" } = {}) {
    const job = require("../jobs/goals-sync");
    return job.editGoalMilestone(this.config, {
      goalId: normalizeText(goalId),
      milestoneId: normalizeText(milestoneId),
      text: normalizeText(text),
    });
  }

  async deleteGoalMilestone({ goalId = "", milestoneId = "" } = {}) {
    const job = require("../jobs/goals-sync");
    return job.deleteGoalMilestone(this.config, {
      goalId: normalizeText(goalId),
      milestoneId: normalizeText(milestoneId),
    });
  }

  recordEnergyCheckin({ level = "medium", note = "", recordedAt = "", source = "user" } = {}) {
    const now = this.nowIso();
    const checkin = {
      id: crypto.randomUUID(),
      level: normalizeEnergyLevel(level),
      note: normalizeText(note),
      recorded_at: normalizeIsoTime(recordedAt) || now,
      source: normalizeText(source) || "user",
      created_at: now,
    };
    this.store.insertEnergyCheckin(checkin);
    return mapEnergyCheckinRow(checkin);
  }

  listEnergyCheckins({ limit = 20, from = "", to = "" } = {}) {
    return this.store.listEnergyCheckins({
      limit: Math.min(100, Math.max(1, normalizeNonNegativeInteger(limit, 20))),
      from: normalizeIsoTime(from),
      to: normalizeIsoTime(to),
    }).map(mapEnergyCheckinRow);
  }

  getLatestEnergyCheckin() {
    return mapEnergyCheckinRow(this.store.getLatestEnergyCheckin());
  }

  handleEventAction({ eventId, action } = {}) {
    const normalizedId = normalizeText(eventId);
    if (!normalizedId) {
      throw new Error("eventId is required.");
    }
    const validActions = new Set(["dismiss", "discuss", "approve"]);
    const normalizedAction = normalizeText(action);
    if (!validActions.has(normalizedAction)) {
      throw new Error("action must be dismiss, discuss, or approve.");
    }
    const now = this.nowIso();
    this.store.markAgentEventActed(normalizedId, now);

    if (normalizedAction === "discuss") {
      // Enqueue a system message asking agent to discuss this event
      try {
        const { resolveChannelAccount } = require("../adapters/channel/resolve-account");
        const { SessionStore } = require("../adapters/runtime/codex/session-store");
        const { resolvePreferredSenderId, resolvePreferredWorkspaceRoot } = require("../core/default-targets");
        const { SystemMessageQueueStore } = require("../core/system-message-queue-store");
        const crypto = require("crypto");

        const account = resolveChannelAccount(this.config);
        const sessionStore = new SessionStore({ filePath: this.config.sessionsFile });
        const senderId = resolvePreferredSenderId({
          config: this.config,
          accountId: account.accountId,
          explicitUser: process.env.CYBERBOSS_TIME_MANAGER_USER_ID || "",
          sessionStore,
        });
        const workspaceRoot = resolvePreferredWorkspaceRoot({
          config: this.config,
          accountId: account.accountId,
          senderId,
          explicitWorkspace: process.env.CYBERBOSS_TIME_MANAGER_WORKSPACE || "",
          sessionStore,
        });
        if (senderId && workspaceRoot) {
          const queue = new SystemMessageQueueStore({ filePath: this.config.systemMessageQueueFile });
          queue.enqueue({
            id: crypto.randomUUID(),
            accountId: account.accountId,
            senderId,
            workspaceRoot,
            text: `USER-INVITED ACTION\nUser wants to discuss time manager event ${normalizedId}. Use tools.mcp__cyberboss_tools__cyberboss_call through functions.exec with op events.recent, then start a concise conversation about it.`,
            createdAt: now,
          });
        }
      } catch {
        // Silently skip if config not available (e.g., in dev mode)
      }
    }

    return { eventId: normalizedId, action: normalizedAction, ackedAt: now };
  }

  listFixedBlocks({ date, from, to } = {}) {
    const normalizedDate = normalizeDate(date);
    if (normalizedDate) {
      return this.store.listFixedBlocksForDate(normalizedDate).map(mapFixedBlockRow);
    }
    const fromDate = normalizeDate(from);
    const toDate = normalizeDate(to);
    if (fromDate && toDate) {
      return this.store.listFixedBlocksForRange(fromDate, toDate).map(mapFixedBlockRow);
    }
    const today = formatDate(this.now(), this.resolveTimeZone());
    return this.store.listFixedBlocksForDate(today).map(mapFixedBlockRow);
  }

  createFixedBlock({
    title,
    date,
    startAt,
    endAt,
    kind,
    notes,
    source,
    sourceEventId,
    sourceCalendarId,
  } = {}) {
    const normalizedTitle = normalizeText(title);
    if (!normalizedTitle) {
      throw new Error("Fixed block title cannot be empty.");
    }
    const normalizedDate = normalizeDate(date) || formatDate(this.now(), this.resolveTimeZone());
    const normalizedStartAt = normalizeIsoTime(startAt);
    const normalizedEndAt = normalizeIsoTime(endAt);
    if (!normalizedStartAt || !normalizedEndAt) {
      throw new Error("Fixed block requires valid startAt and endAt.");
    }
    const now = this.nowIso();
    const normalizedSource = normalizeText(source) || "manual";
    const normalizedSourceEventId = normalizeText(sourceEventId) || null;
    const normalizedSourceCalendarId = normalizeText(sourceCalendarId) || null;
    if (normalizedSourceEventId) {
      const existing = this.store.findFixedBlockBySource({
        source: normalizedSource,
        sourceEventId: normalizedSourceEventId,
        sourceCalendarId: normalizedSourceCalendarId,
      });
      if (existing) {
        return mapFixedBlockRow(this.store.updateFixedBlock({
          id: existing.id,
          title: normalizedTitle,
          startAt: normalizedStartAt,
          endAt: normalizedEndAt,
          kind: normalizeText(kind) || "meeting",
          notes: normalizeText(notes),
          updatedAt: now,
        }));
      }
    }
    const block = {
      id: crypto.randomUUID(),
      date: normalizedDate,
      start_at: normalizedStartAt,
      end_at: normalizedEndAt,
      title: normalizedTitle,
      kind: normalizeText(kind) || "meeting",
      notes: normalizeText(notes),
      source: normalizedSource,
      source_event_id: normalizedSourceEventId,
      source_calendar_id: normalizedSourceCalendarId,
      prep_task_id: null,
      locked: 0,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    };
    this.store.insertFixedBlock(block);
    return mapFixedBlockRow(this.store.getFixedBlock(block.id));
  }

  syncCalendarBlocks({ calendarId = "primary", events = [] } = {}) {
    const normalizedCalendarId = normalizeText(calendarId) || "primary";
    const rows = Array.isArray(events) ? events.slice(0, 100) : [];
    const synced = [];
    for (const event of rows) {
      if (!event || typeof event !== "object") {
        continue;
      }
      const sourceEventId = normalizeText(event.eventId || event.id);
      if (!sourceEventId) {
        throw new Error("Every calendar event requires eventId.");
      }
      const startAt = normalizeIsoTime(event.startAt);
      const endAt = normalizeIsoTime(event.endAt);
      if (!startAt || !endAt) {
        throw new Error(`Calendar event ${sourceEventId} requires valid startAt and endAt.`);
      }
      synced.push(this.createFixedBlock({
        title: event.title,
        date: normalizeDate(event.date) || formatDate(new Date(startAt), this.resolveTimeZone()),
        startAt,
        endAt,
        kind: event.kind || "meeting",
        notes: event.notes || "",
        source: "gcal",
        sourceEventId,
        sourceCalendarId: normalizeText(event.calendarId) || normalizedCalendarId,
      }));
    }
    return { synced: synced.length, blocks: synced };
  }

  updateFixedBlock({ id, title, startAt, endAt, kind, notes, locked } = {}) {
    const normalizedId = normalizeText(id);
    const current = this.store.getFixedBlock(normalizedId);
    if (!current) {
      throw new Error("Fixed block not found.");
    }
    const updated = this.store.updateFixedBlock({
      id: normalizedId,
      title: title !== undefined ? normalizeText(title) : undefined,
      startAt: startAt !== undefined ? normalizeIsoTime(startAt) : undefined,
      endAt: endAt !== undefined ? normalizeIsoTime(endAt) : undefined,
      kind: kind !== undefined ? normalizeText(kind) : undefined,
      notes: notes !== undefined ? normalizeText(notes) : undefined,
      locked: locked !== undefined ? Boolean(locked) : undefined,
      updatedAt: this.nowIso(),
    });
    return mapFixedBlockRow(updated);
  }

  deleteFixedBlock({ id } = {}) {
    const normalizedId = normalizeText(id);
    const current = this.store.getFixedBlock(normalizedId);
    if (!current) {
      throw new Error("Fixed block not found.");
    }
    const deletedAt = this.nowIso();
    this.store.softDeleteFixedBlock({ id: normalizedId, deletedAt, updatedAt: deletedAt });
    return { id: normalizedId, deletedAt };
  }

  getDailyPlan({ date } = {}) {
    const targetDate = normalizeDate(date) || formatDate(this.now(), this.resolveTimeZone());
    const row = this.store.getDailyPlan(targetDate);
    return row ? mapDailyPlanRow(row) : null;
  }

  readPlanBlockEntries(blocks, date, timeZone) {
    return blocks.map((block) => ({
      block,
      task: block?.taskId ? this.store.getTask(block.taskId) : null,
      range: planBlockMinutes(block, date, timeZone),
    }));
  }

  getPlanningDayReview(date, { includeActive = false } = {}) {
    const targetDate = requirePlanDate(date);
    const timeZone = this.resolveTimeZone();
    const startAt = planWallTime(targetDate, 0, timeZone);
    const endAt = planWallTime(targetDate, 1440, timeZone);
    const current = this.getDailyPlan({ date: targetDate });
    const completed = [];
    const entries = this.readPlanBlockEntries(current?.plan?.blocks || [], targetDate, timeZone);
    const previousBlocks = entries.map(({ block, task, range }) => {
      const title = normalizeText(block?.title || task?.title || block?.kind) || "Plan block";
      if (task?.completed_at) completed.push({ block, title, start: range?.start ?? null, end: range?.end ?? null });
      return { title,
        start: range ? formatPlanMinute(range.start) : null,
        end: range ? formatPlanMinute(range.end) : null };
    });
    const fixed = this.store.listFixedBlocksOverlapping(startAt, endAt).map(mapFixedBlockRow);
    return { date: targetDate, timeZone, startAt, endAt, previousBlocks, completed, fixed, revision: current?.revision ?? 0,
      ...(includeActive ? { entries, active: this.store.getActiveSession() } : {}) };
  }

  assertDailyPlanRevision(date, expectedRevision) {
    if (expectedRevision === undefined) return;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new Error("Expected plan revision must be a nonnegative integer.");
    }
    if ((this.store.getDailyPlan(date)?.revision ?? 0) !== expectedRevision) {
      throw Object.assign(new Error("The daily plan changed. Read the latest plan and revision before replacing it."),
        { code: "PLAN_MOVE_STALE" });
    }
  }

  setDailyPlan({ date, blocks, intent, expectedRevision } = {}) {
    const targetDate = expectedRevision === undefined
      ? normalizeDate(date) || formatDate(this.now(), this.resolveTimeZone())
      : requirePlanDate(date);
    return this.store.withPlanTransaction(() => {
      this.assertDailyPlanRevision(targetDate, expectedRevision);
      if (expectedRevision !== undefined) {
        if (!Array.isArray(blocks)) throw new Error("A complete replacement requires an array of plan blocks.");
        const timeZone = this.resolveTimeZone();
        const ranges = blocks.map((block, index) => {
          const range = planBlockMinutes(block, targetDate, timeZone);
          if (!range) throw new Error(`Plan block ${index + 1} requires a valid start and end within the date.`);
          return range;
        }).sort((a, b) => a.start - b.start);
        if (ranges.some((range, index) => index && range.start < ranges[index - 1].end)) {
          throw new Error("Replacement plan blocks cannot overlap.");
        }
      }
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (block.taskId && this.store.getChildTaskStats(block.taskId).child_count > 0) {
          throw new Error("Plan focus blocks must link to leaf tasks, not parent deliverables.");
        }
      }
      return this.saveDailyPlan(targetDate, {
        version: 1,
        blocks: Array.isArray(blocks) ? blocks : [],
        intent: normalizeText(intent),
        createdBy: "user",
      });
    });
  }

  getChatPlanMoveOptions(date) {
    const targetDate = requirePlanDate(date);
    const timeZone = this.resolveTimeZone();
    const current = this.getDailyPlan({ date: targetDate });
    const entries = this.readPlanBlockEntries(current?.plan?.blocks || [], targetDate, timeZone);
    const blocks = entries.flatMap(({ block, task, range }) => {
      if (!task || task.deleted_at || task.abandoned_at || task.completed_at || !range) return [];
      return [{ title: normalizeText(block.title) || task.title, taskTitle: task.title,
        start: formatPlanMinute(range.start), end: formatPlanMinute(range.end) }];
    });
    return { date: targetDate, revision: current?.revision ?? 0, blocks };
  }

  getChatPlanMoveReceipt(deliveryKey) {
    if (!deliveryKey) return null;
    const row = this.store.db.prepare("SELECT receipt_json FROM chat_plan_move_receipts WHERE delivery_key = ?").get(deliveryKey);
    return row ? JSON.parse(row.receipt_json) : null;
  }

  commitChatPlanMove({ deliveryKey, expectedRevision, ...args }) {
    return this.store.withPlanTransaction(() => {
      const previous = this.getChatPlanMoveReceipt(deliveryKey);
      if (previous) return previous;
      let receipt;
      try {
        receipt = { ...this.movePlanBlock({ ...args, expectedRevision }), title: args.title };
      } catch (error) {
        if (error.code !== "PLAN_MOVE_CONFLICT") throw error;
        receipt = { conflict: error.details };
      }
      if (deliveryKey) {
        this.store.db.prepare("INSERT INTO chat_plan_move_receipts (delivery_key, receipt_json) VALUES (?, ?)")
          .run(deliveryKey, JSON.stringify(receipt));
      }
      return receipt;
    });
  }

  movePlanBlock({ date, title, start, expectedRevision } = {}) {
    const targetDate = requirePlanDate(date);
    const requestedTitle = normalizeText(title).toLowerCase();
    if (!requestedTitle) throw new Error("A plan block title is required.");
    const startMinute = parsePlanClock(start);
    if (startMinute === null) {
      throw new Error("Start must be a local time in HH:MM (00:00–23:59).");
    }
    const timeZone = this.resolveTimeZone();
    return this.store.withPlanTransaction(() => {
      this.assertDailyPlanRevision(targetDate, expectedRevision);
      const current = this.getDailyPlan({ date: targetDate });
      if (!Array.isArray(current?.plan?.blocks)) throw planMoveAmbiguous("No daily plan exists for this date.");
      const entries = this.readPlanBlockEntries(current.plan.blocks, targetDate, timeZone);
      const matches = entries.filter(({ block, task }) => [block?.title, task?.title]
        .some((value) => normalizeText(value).toLowerCase() === requestedTitle));
      if (matches.length > 1) throw planMoveAmbiguous("The title matches more than one plan block.");
      const match = matches[0];
      if (!match?.task || match.task.deleted_at || match.task.abandoned_at || match.task.completed_at) {
        throw planMoveAmbiguous("No uniquely matching unfinished task block exists on this date.");
      }
      if (!match.range) throw new Error("The matching task block has an invalid time range.");
      if (match.range.start === startMinute) {
        const block = clockedPlanBlock(match.block, match.range);
        return { verified: true, changed: false, date: targetDate, block, revision: current.revision };
      }
      const endMinute = startMinute + match.range.end - match.range.start;
      if (endMinute > 1440) throw planMoveAmbiguous("The moved block would extend beyond this date.");
      const titleLabel = ({ block, task }) => normalizeText(block.title) || normalizeText(task?.title) ||
        normalizeText(block.note) || normalizeText(block.kind) || "Plan block";
      const attempted = formatPlanRange(startMinute, endMinute);
      const unchanged = `No change saved. ${JSON.stringify(titleLabel(match))} remains ${formatPlanRange(match.range.start, match.range.end)} on ${targetDate}.`;
      const startAt = planWallTime(targetDate, startMinute, timeZone);
      const endAt = planWallTime(targetDate, endMinute, timeZone);
      if (endAt <= startAt) throw new Error("The new time range is invalid in this time zone.");
      const fixed = this.store.findFixedBlockOverlapping(startAt, endAt);
      if (fixed) {
        const fixedRange = [
          formatPlanInstant(fixed.start_at, timeZone, targetDate),
          formatPlanInstant(fixed.end_at, timeZone, targetDate),
        ].join("–");
        throw planMoveConflict({ unchanged, attempted, targetDate, match, titleLabel,
          conflictTitle: fixed.title, conflictRange: fixedRange, fixed: true });
      }
      for (const entry of entries) {
        if (entry === match) continue;
        if (!entry.range) throw new Error("Another plan block has an invalid time range.");
        if (startMinute < entry.range.end && endMinute > entry.range.start) {
          const conflicting = formatPlanRange(entry.range.start, entry.range.end);
          throw planMoveConflict({ unchanged, attempted, targetDate, match, titleLabel,
            conflictTitle: titleLabel(entry), conflictRange: conflicting, fixed: false });
        }
      }
      const moved = retimePlanBlock(match.block, startMinute, endMinute);
      const blocks = entries
        .filter((entry) => entry !== match)
        .map(({ block, range }) => ({ block, start: range.start }));
      blocks.push({ block: moved, start: startMinute });
      blocks.sort((a, b) => a.start - b.start);
      const plan = { ...current.plan, blocks: blocks.map(({ block }) => block) };
      const saved = this.saveDailyPlan(targetDate, plan);
      if (JSON.stringify(saved.plan) !== JSON.stringify(plan)) {
        throw new Error("The moved block could not be verified.");
      }
      const block = clockedPlanBlock(moved, { start: startMinute, end: endMinute });
      return { verified: true, changed: true, date: targetDate, block, revision: saved.revision };
    });
  }

  saveDailyPlan(targetDate, plan) {
    const planJson = JSON.stringify(plan);
    const current = this.store.getDailyPlan(targetDate);
    if (current?.plan_json === planJson) return mapDailyPlanRow(current);
    const now = this.nowIso();
    const row = this.store.upsertDailyPlan({ date: targetDate, planJson, updatedAt: now });

    // Emit event:plan_set with 5-min cooldown
    const cooldownKey = `event:plan_set:${targetDate}`;
    if (!this.store.isAgentEventCoolingDown(cooldownKey, now, 5)) {
      this.store.insertAgentEvent({
        id: crypto.randomUUID(),
        kind: "event:plan_set",
        cooldownKey,
        payloadJson: JSON.stringify({ date: targetDate }),
        triggeredAt: now,
        createdAt: now,
      });
    }

    return mapDailyPlanRow(row);
  }

  buildSessionResult(row) {
    if (!row) {
      return null;
    }
    return mapSessionRow(row, {
      task: row.task_id ? this.buildTaskResult(this.store.getTask(row.task_id)) : null,
      project: row.project_id ? mapProjectRow(this.store.getProject(row.project_id)) : null,
    });
  }

  buildTaskResult(row) {
    if (!row) {
      return null;
    }
    const project = row.project_id ? mapProjectRow(this.store.getProject(row.project_id)) : null;
    const childStats = this.store.getChildTaskStats(row.id);
    const descendants = childStats.child_count ? this.store.getDescendantTasks(row.id) : [];
    const parentIds = new Set(descendants.map((child) => child.parent_task_id));
    const leaves = descendants.filter((child) => !parentIds.has(child.id));
    const stats = childStats.child_count
      ? leaves.reduce((total, child) => {
          const own = this.store.getTaskStats(child.id);
          total.completed_pomos += own.completed_pomos;
          total.completed_seconds += own.completed_seconds;
          return total;
        }, { completed_pomos: 0, completed_seconds: 0 })
      : this.store.getTaskStats(row.id);
    return mapTaskRow(
      row,
      stats,
      project,
      childStats,
      childStats.child_count ? {
        estimatedPomos: leaves.reduce((sum, child) => sum + child.estimated_pomos, 0),
        estimatedMinutes: leaves.reduce((sum, child) => sum + child.estimated_minutes, 0),
      } : null,
    );
  }

  resolveProjectId({ projectId = "", projectName = "", now = this.nowIso() } = {}) {
    const normalizedProjectId = normalizeText(projectId);
    if (normalizedProjectId) {
      if (!this.store.getProject(normalizedProjectId)) {
        throw new Error("Project not found.");
      }
      return normalizedProjectId;
    }

    const normalizedProjectName = normalizeText(projectName);
    if (!normalizedProjectName) {
      return null;
    }
    const existing = this.store.findProjectByName(normalizedProjectName);
    if (existing) {
      return existing.id;
    }
    return this.createProject({ name: normalizedProjectName }).id;
  }

  nowIso() {
    return this.now().toISOString();
  }

  resolveTimeZone() {
    return normalizeText(this.config?.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  }

  // --- health log ---

  upsertHealthLog(fields) {
    return this.store.upsertHealthLog(fields);
  }

  getHealthLog(date) {
    return this.store.getHealthLog(date);
  }

  getHealthLogRange(from, to) {
    return this.store.getHealthLogRange(from, to);
  }

  // --- presence score (出现分) ---

  recordPresence(at = this.now()) {
    const timestamp = at instanceof Date ? at : new Date(at);
    const local = presenceScore.localDateAndMinutes(timestamp, this.resolveTimeZone());
    this.store.insertPresence({
      at: timestamp.toISOString(),
      localDate: local.date,
      localMinutes: local.minutes,
    });
    return local;
  }

  getPresenceScore({ date = "", historyDays = 60 } = {}) {
    const timeZone = this.resolveTimeZone();
    const today = /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? date
      : presenceScore.localDateAndMinutes(this.now(), timeZone).date;

    const earliestLogged = this.store.getEarliestPresenceDate();
    const windowStart = presenceScore.addDays(today, -(Math.max(1, historyDays) - 1));
    const firstDate = earliestLogged && earliestLogged > windowStart ? earliestLogged : windowStart;

    // +1 day of presence rows so late-night messages (00:00–01:59) can credit
    // the previous evening; sessions fetched on a widened UTC range and then
    // attributed to local dates.
    const presenceRows = this.store.getPresenceRange(firstDate, presenceScore.addDays(today, 1));
    const sessions = this.store.listSessionsStartedBetween(
      new Date(`${presenceScore.addDays(firstDate, -1)}T00:00:00Z`).toISOString(),
      this.nowIso()
    );

    const focusByDate = new Map();
    for (const session of sessions) {
      if (!FOCUS_SESSION_MODES.has(session.mode)) {
        continue;
      }
      const localDate = presenceScore.localDateAndMinutes(new Date(session.start_at), timeZone).date;
      const entry = focusByDate.get(localDate) || { starts: 0, minutes: 0 };
      entry.starts += 1;
      const endMs = session.end_at ? Date.parse(session.end_at) : Date.now();
      const durationMinutes = Math.max(0, Math.round((endMs - Date.parse(session.start_at)) / 60_000));
      entry.minutes += durationMinutes;
      focusByDate.set(localDate, entry);
    }

    const days = [];
    for (let cursor = firstDate; cursor <= today; cursor = presenceScore.addDays(cursor, 1)) {
      const focus = focusByDate.get(cursor) || { starts: 0, minutes: 0 };
      days.push(presenceScore.computeDayScore({
        date: cursor,
        presence: presenceRows,
        sessionStarts: focus.starts,
        focusMinutes: focus.minutes,
      }));
    }

    const streak = presenceScore.computeStreak(days);
    return {
      date: today,
      today: days[days.length - 1] || null,
      streak,
      recentDays: days.slice(-14),
      goodDayThreshold: presenceScore.GOOD_DAY_THRESHOLD,
    };
  }
}

const FOCUS_SESSION_MODES = new Set(["pomo", "stopwatch"]);

class TimeManagerStore {
  constructor({ filePath }) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    // The bridge, MCP host, and jobs share this file across processes. Wait for
    // short write transactions instead of failing startup on the first lock.
    this.db.exec("PRAGMA busy_timeout = 5000");
    try {
      this.initialize();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  initialize() {
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        settings_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#0f766e',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        estimated_pomos INTEGER NOT NULL DEFAULT 1,
        estimated_minutes INTEGER NOT NULL DEFAULT 25,
        estimate_unit TEXT NOT NULL DEFAULT 'pomo',
        completed_at TEXT,
        hidden_at TEXT,
        deleted_at TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS timer_sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        mode TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT,
        planned_minutes INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS timer_sessions_one_active
        ON timer_sessions(active)
        WHERE active = 1;

      CREATE INDEX IF NOT EXISTS timer_sessions_start_at_idx
        ON timer_sessions(start_at);

      CREATE TABLE IF NOT EXISTS daily_plans (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL UNIQUE,
        plan_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS chat_plan_move_receipts (
        delivery_key TEXT PRIMARY KEY,
        receipt_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS day_plan_proposals (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        request_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        proposal_json TEXT NOT NULL,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        UNIQUE (owner, request_id)
      );

      CREATE TABLE IF NOT EXISTS daily_summaries (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL UNIQUE,
        summary_text TEXT NOT NULL DEFAULT '',
        report_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fixed_blocks (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'meeting',
        notes TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        source_event_id TEXT,
        source_calendar_id TEXT,
        prep_task_id TEXT,
        locked INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS fixed_blocks_date_idx ON fixed_blocks(date);

      CREATE TABLE IF NOT EXISTS agent_events (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        cooldown_key TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        triggered_at TEXT NOT NULL,
        delivered_at TEXT,
        agent_response_text TEXT,
        agent_acted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS agent_events_pending_idx ON agent_events(delivered_at);
      CREATE INDEX IF NOT EXISTS agent_events_cooldown_idx ON agent_events(cooldown_key, triggered_at);

      CREATE TABLE IF NOT EXISTS weekly_summaries (
        id TEXT PRIMARY KEY,
        iso_week TEXT NOT NULL UNIQUE,
        week_start_date TEXT NOT NULL,
        total_focus_minutes INTEGER NOT NULL DEFAULT 0,
        total_drift_minutes INTEGER NOT NULL DEFAULT 0,
        total_pomos INTEGER NOT NULL DEFAULT 0,
        avg_focus_ratio REAL NOT NULL DEFAULT 0,
        best_day_date TEXT,
        worst_day_date TEXT,
        top_projects_json TEXT NOT NULL DEFAULT '[]',
        common_drift_hours_json TEXT NOT NULL DEFAULT '[]',
        narrative TEXT NOT NULL DEFAULT '',
        rolled_up_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS patterns (
        kind TEXT PRIMARY KEY,
        window_days INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        computed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS goals_mirror (
        id TEXT PRIMARY KEY,
        markdown_path TEXT NOT NULL,
        heading TEXT NOT NULL,
        level TEXT NOT NULL,
        title TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        progress REAL,
        status TEXT NOT NULL DEFAULT 'active',
        parent_id TEXT,
        milestones_json TEXT NOT NULL DEFAULT '[]',
        last_synced_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS review_signals (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_path TEXT NOT NULL,
        excerpt TEXT NOT NULL DEFAULT '',
        extracted_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS review_signals_date_idx ON review_signals(date);

      CREATE TABLE IF NOT EXISTS presence_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        local_date TEXT NOT NULL,
        local_minutes INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS presence_log_date_idx ON presence_log(local_date);

      CREATE TABLE IF NOT EXISTS energy_checkins (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        recorded_at TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS energy_checkins_recorded_at_idx
        ON energy_checkins(recorded_at DESC);

      CREATE TABLE IF NOT EXISTS health_log (
        date TEXT PRIMARY KEY,
        sleep_start TEXT,
        sleep_end TEXT,
        deep_sleep_min INTEGER,
        light_sleep_min INTEGER,
        rem_sleep_min INTEGER,
        hrv REAL,
        rhr INTEGER,
        spo2 REAL,
        steps INTEGER,
        active_zone_minutes INTEGER,
        active_energy_kcal REAL,
        weight REAL,
        notes TEXT,
        source TEXT NOT NULL DEFAULT 'manual',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      INSERT OR IGNORE INTO schema_migrations (version, applied_at)
      VALUES (1, datetime('now'));
    `);
    this.ensureProjectColumns();
    this.ensureTaskEstimateColumns();
    this.ensureSessionPauseColumns();
    this.ensureTaskExtendedColumns();
    this.ensureDailySummaryColumns();
    this.ensureGoalColumns();
    this.ensureDailyPlanRevision();
  }

  ensureDailyPlanRevision() {
    const hasRevision = () => this.db.prepare("PRAGMA table_info(daily_plans)").all()
      .some(({ name }) => name === "revision");
    if (hasRevision()) return;
    this.withPlanTransaction(() => {
      if (!hasRevision()) this.db.exec("ALTER TABLE daily_plans ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
    });
  }

  withPlanTransaction(action) {
    if (this.planTransactionActive) return action();
    this.db.exec("BEGIN IMMEDIATE");
    this.planTransactionActive = true;
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.planTransactionActive = false;
    }
  }

  ensureProjectColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(projects)").all().map((column) => column.name));
    if (!columns.has("color")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN color TEXT NOT NULL DEFAULT '#0f766e'");
      const projects = this.db.prepare("SELECT id, name FROM projects").all();
      const update = this.db.prepare("UPDATE projects SET color = ? WHERE id = ?");
      for (const project of projects) {
        update.run(pickProjectColor(project.name), project.id);
      }
    }
  }

  ensureTaskEstimateColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(tasks)").all().map((column) => column.name));
    if (!columns.has("estimated_minutes")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN estimated_minutes INTEGER NOT NULL DEFAULT 25");
      this.db.exec("UPDATE tasks SET estimated_minutes = estimated_pomos * 25 WHERE estimated_minutes = 25");
    }
    if (!columns.has("estimate_unit")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN estimate_unit TEXT NOT NULL DEFAULT 'pomo'");
    }
    if (!columns.has("hidden_at")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN hidden_at TEXT");
    }
    if (!columns.has("deleted_at")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN deleted_at TEXT");
    }
  }

  ensureSessionPauseColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(timer_sessions)").all().map((column) => column.name));
    if (!columns.has("paused_at")) {
      this.db.exec("ALTER TABLE timer_sessions ADD COLUMN paused_at TEXT");
    }
    if (!columns.has("paused_seconds")) {
      this.db.exec("ALTER TABLE timer_sessions ADD COLUMN paused_seconds INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("auto_started")) {
      this.db.exec("ALTER TABLE timer_sessions ADD COLUMN auto_started INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("pause_reason")) {
      this.db.exec("ALTER TABLE timer_sessions ADD COLUMN pause_reason TEXT");
    }
    if (!columns.has("deleted_at")) {
      this.db.exec("ALTER TABLE timer_sessions ADD COLUMN deleted_at TEXT");
    }
  }

  ensureTaskExtendedColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(tasks)").all().map((column) => column.name));
    if (!columns.has("deadline")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN deadline TEXT"); } catch {}
    }
    if (!columns.has("priority")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 1"); } catch {}
    }
    if (!columns.has("energy_level")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN energy_level TEXT NOT NULL DEFAULT 'medium'"); } catch {}
    }
    if (!columns.has("goal_ref")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN goal_ref TEXT"); } catch {}
    }
    if (!columns.has("abandoned_at")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN abandoned_at TEXT"); } catch {}
    }
    if (!columns.has("parent_block_id")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN parent_block_id TEXT"); } catch {}
    }
    if (!columns.has("defer_until")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN defer_until TEXT"); } catch {}
    }
    if (!columns.has("parent_task_id")) {
      try { this.db.exec("ALTER TABLE tasks ADD COLUMN parent_task_id TEXT"); } catch {}
    }
  }

  ensureDailySummaryColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(daily_summaries)").all().map((column) => column.name));
    const additions = [
      ["planned_minutes", "INTEGER NOT NULL DEFAULT 0"],
      ["focus_minutes", "INTEGER NOT NULL DEFAULT 0"],
      ["drift_minutes", "INTEGER NOT NULL DEFAULT 0"],
      ["admin_minutes", "INTEGER NOT NULL DEFAULT 0"],
      ["meal_minutes", "INTEGER NOT NULL DEFAULT 0"],
      ["break_minutes", "INTEGER NOT NULL DEFAULT 0"],
      ["pomos_completed", "INTEGER NOT NULL DEFAULT 0"],
      ["tasks_completed", "INTEGER NOT NULL DEFAULT 0"],
      ["tasks_planned", "INTEGER NOT NULL DEFAULT 0"],
      ["focus_ratio", "REAL NOT NULL DEFAULT 0"],
      ["peak_hour", "INTEGER"],
      ["adherence_score", "REAL"],
      ["narrative", "TEXT NOT NULL DEFAULT ''"],
      ["rolled_up_at", "TEXT"],
    ];
    for (const [col, def] of additions) {
      if (!columns.has(col)) {
        try { this.db.exec(`ALTER TABLE daily_summaries ADD COLUMN ${col} ${def}`); } catch {}
      }
    }
  }

  ensureGoalColumns() {
    const columns = new Set(this.db.prepare("PRAGMA table_info(goals_mirror)").all().map((column) => column.name));
    if (!columns.has("milestones_json")) {
      this.db.exec("ALTER TABLE goals_mirror ADD COLUMN milestones_json TEXT NOT NULL DEFAULT '[]'");
    }
  }

  // --- agent_events CRUD ---

  insertAgentEvent({ id, kind, cooldownKey, payloadJson, triggeredAt, createdAt }) {
    this.db.prepare(`
      INSERT INTO agent_events (id, kind, cooldown_key, payload_json, triggered_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, kind, cooldownKey, payloadJson || "{}", triggeredAt, createdAt);
  }

  isAgentEventCoolingDown(cooldownKey, nowIso, cooldownMinutes) {
    const row = this.db.prepare(`
      SELECT triggered_at FROM agent_events
      WHERE cooldown_key = ?
      ORDER BY triggered_at DESC
      LIMIT 1
    `).get(cooldownKey);
    if (!row) {
      return false;
    }
    const previous = Date.parse(row.triggered_at);
    if (!Number.isFinite(previous)) {
      return false;
    }
    const now = Date.parse(nowIso);
    return now - previous < cooldownMinutes * 60 * 1000;
  }

  /**
   * How many times a rule already fired since a cutoff. Used to escalate a
   * repeated nudge instead of repeating the identical message forever: the
   * third time is not the first time, and pretending otherwise is what makes a
   * reminder system feel like a machine.
   */
  countAgentEventsSince(cooldownKey, sinceIso) {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total FROM agent_events
      WHERE cooldown_key = ? AND triggered_at >= ?
    `).get(cooldownKey, sinceIso);
    return Number(row?.total || 0);
  }

  listPendingAgentEvents(limit = 5) {
    return this.db.prepare(`
      SELECT * FROM agent_events
      WHERE delivered_at IS NULL
      ORDER BY triggered_at ASC
      LIMIT ?
    `).all(limit);
  }

  markAgentEventDelivered(id, deliveredAt) {
    this.db.prepare(`
      UPDATE agent_events SET delivered_at = ? WHERE id = ?
    `).run(deliveredAt, id);
  }

  markAgentEventActed(id, updatedAt) {
    this.db.prepare(`
      UPDATE agent_events SET agent_acted = 1 WHERE id = ?
    `).run(id);
  }

  listRecentAgentEvents(limit = 20) {
    return this.db.prepare(`
      SELECT * FROM agent_events
      WHERE delivered_at IS NOT NULL
      ORDER BY triggered_at DESC
      LIMIT ?
    `).all(limit);
  }

  // --- fixed_blocks CRUD ---

  insertFixedBlock(block) {
    this.db.prepare(`
      INSERT INTO fixed_blocks (
        id, date, start_at, end_at, title, kind, notes, source,
        source_event_id, source_calendar_id, prep_task_id, locked,
        deleted_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      block.id, block.date, block.start_at, block.end_at,
      block.title, block.kind || "meeting", block.notes || "",
      block.source || "manual", block.source_event_id || null,
      block.source_calendar_id || null, block.prep_task_id || null,
      block.locked || 0, block.deleted_at || null,
      block.created_at, block.updated_at
    );
  }

  getFixedBlock(id) {
    return this.db.prepare("SELECT * FROM fixed_blocks WHERE id = ? AND deleted_at IS NULL").get(id) || null;
  }

  findFixedBlockBySource({ source, sourceEventId, sourceCalendarId = null }) {
    if (sourceCalendarId) {
      return this.db.prepare(`
        SELECT * FROM fixed_blocks
        WHERE source = ? AND source_event_id = ? AND source_calendar_id = ? AND deleted_at IS NULL
        LIMIT 1
      `).get(source, sourceEventId, sourceCalendarId) || null;
    }
    return this.db.prepare(`
      SELECT * FROM fixed_blocks
      WHERE source = ? AND source_event_id = ? AND deleted_at IS NULL
      LIMIT 1
    `).get(source, sourceEventId) || null;
  }

  listFixedBlocksForDate(date) {
    return this.db.prepare(`
      SELECT * FROM fixed_blocks
      WHERE date = ? AND deleted_at IS NULL
      ORDER BY start_at ASC
    `).all(date);
  }

  listFixedBlocksForRange(from, to) {
    return this.db.prepare(`
      SELECT * FROM fixed_blocks
      WHERE date >= ? AND date <= ? AND deleted_at IS NULL
      ORDER BY date ASC, start_at ASC
    `).all(from, to);
  }

  findFixedBlockOverlapping(startAt, endAt) {
    return this.db.prepare(`
      SELECT title, start_at, end_at FROM fixed_blocks
      WHERE deleted_at IS NULL AND start_at < ? AND end_at > ?
      ORDER BY start_at, id
      LIMIT 1
    `).get(endAt, startAt);
  }

  listFixedBlocksOverlapping(startAt, endAt) {
    return this.db.prepare(`
      SELECT * FROM fixed_blocks
      WHERE deleted_at IS NULL AND start_at < ? AND end_at > ?
      ORDER BY start_at, id
    `).all(endAt, startAt);
  }

  updateFixedBlock({ id, title, startAt, endAt, kind, notes, locked, updatedAt }) {
    const current = this.getFixedBlock(id);
    if (!current) {
      return null;
    }
    this.db.prepare(`
      UPDATE fixed_blocks
      SET title = ?, start_at = ?, end_at = ?, kind = ?, notes = ?, locked = ?, updated_at = ?
      WHERE id = ?
    `).run(
      title !== undefined ? title : current.title,
      startAt !== undefined ? startAt : current.start_at,
      endAt !== undefined ? endAt : current.end_at,
      kind !== undefined ? kind : current.kind,
      notes !== undefined ? notes : current.notes,
      locked !== undefined ? (locked ? 1 : 0) : current.locked,
      updatedAt,
      id
    );
    return this.getFixedBlock(id);
  }

  softDeleteFixedBlock({ id, deletedAt, updatedAt }) {
    this.db.prepare(`
      UPDATE fixed_blocks SET deleted_at = ?, updated_at = ? WHERE id = ?
    `).run(deletedAt, updatedAt, id);
  }

  // --- daily_summaries CRUD ---

  getDailySummaryRow(date) {
    return this.db.prepare("SELECT * FROM daily_summaries WHERE date = ?").get(date) || null;
  }

  getDailySummaryRange(from, to) {
    return this.db.prepare(`
      SELECT * FROM daily_summaries
      WHERE date >= ? AND date <= ?
      ORDER BY date ASC
    `).all(from, to);
  }

  upsertDailySummary({ id, date, focusMinutes, driftMinutes, adminMinutes, mealMinutes, breakMinutes,
    pomosCompleted, tasksCompleted, tasksPlanned, plannedMinutes, focusRatio,
    peakHour, adherenceScore, narrative, rolledUpAt, createdAt, updatedAt }) {
    const now = updatedAt || new Date().toISOString();
    const existing = this.getDailySummaryRow(date);
    if (existing) {
      const nextNarrative = narrative ? narrative : (existing.narrative || "");
      this.db.prepare(`
        UPDATE daily_summaries SET
          focus_minutes = ?, drift_minutes = ?, admin_minutes = ?, meal_minutes = ?,
          break_minutes = ?, pomos_completed = ?, tasks_completed = ?, tasks_planned = ?,
          planned_minutes = ?, focus_ratio = ?, peak_hour = ?, adherence_score = ?,
          narrative = ?, rolled_up_at = ?, updated_at = ?
        WHERE date = ?
      `).run(
        focusMinutes || 0, driftMinutes || 0, adminMinutes || 0, mealMinutes || 0,
        breakMinutes || 0, pomosCompleted || 0, tasksCompleted || 0, tasksPlanned || 0,
        plannedMinutes || 0, focusRatio || 0, peakHour !== undefined ? peakHour : null,
        adherenceScore !== undefined ? adherenceScore : null,
        nextNarrative, rolledUpAt || null, now, date
      );
    } else {
      const newId = id || crypto.randomUUID();
      const created = createdAt || now;
      this.db.prepare(`
        INSERT INTO daily_summaries (
          id, date, summary_text, report_json,
          focus_minutes, drift_minutes, admin_minutes, meal_minutes,
          break_minutes, pomos_completed, tasks_completed, tasks_planned,
          planned_minutes, focus_ratio, peak_hour, adherence_score,
          narrative, rolled_up_at, created_at, updated_at
        ) VALUES (?, ?, '', '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId, date,
        focusMinutes || 0, driftMinutes || 0, adminMinutes || 0, mealMinutes || 0,
        breakMinutes || 0, pomosCompleted || 0, tasksCompleted || 0, tasksPlanned || 0,
        plannedMinutes || 0, focusRatio || 0, peakHour !== undefined ? peakHour : null,
        adherenceScore !== undefined ? adherenceScore : null,
        narrative || "", rolledUpAt || null, created, now
      );
    }
    return this.getDailySummaryRow(date);
  }

  updateDailyNarrative(date, narrative, nowIso) {
    const existing = this.getDailySummaryRow(date);
    if (!existing) {
      throw new Error(`No daily_summaries row for ${date}; run rollup first.`);
    }
    this.db.prepare(`
      UPDATE daily_summaries SET narrative = ?, updated_at = ? WHERE date = ?
    `).run(narrative || "", nowIso, date);
    return this.getDailySummaryRow(date);
  }

  getWeeklySummaryRow(isoWeek) {
    return this.db.prepare("SELECT * FROM weekly_summaries WHERE iso_week = ?").get(isoWeek) || null;
  }

  updateWeeklyNarrative(isoWeek, narrative, nowIso) {
    const existing = this.getWeeklySummaryRow(isoWeek);
    if (!existing) {
      throw new Error(`No weekly_summaries row for ${isoWeek}; run rollup first.`);
    }
    this.db.prepare(`
      UPDATE weekly_summaries SET narrative = ?, updated_at = ? WHERE iso_week = ?
    `).run(narrative || "", nowIso, isoWeek);
    return this.getWeeklySummaryRow(isoWeek);
  }

  listGoals({ level = "", status = "" } = {}) {
    const clauses = [];
    const params = [];
    if (level) {
      clauses.push("level = ?");
      params.push(level);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db.prepare(`
      SELECT * FROM goals_mirror ${where} ORDER BY level ASC, last_synced_at DESC
    `).all(...params);
  }

  getSessionsForDate(date, timeZone) {
    // Get all sessions where local date of start_at matches
    const allSessions = this.db.prepare(`
      SELECT * FROM timer_sessions
      WHERE end_at IS NOT NULL
        AND deleted_at IS NULL
      ORDER BY start_at ASC
    `).all();
    const tz = timeZone || "America/New_York";
    return allSessions.filter((session) => {
      const localDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(session.start_at));
      return localDate === date;
    });
  }

  // --- daily_plans upsert ---

  upsertDailyPlan({ id, date, planJson, createdAt, updatedAt }) {
    const existing = this.getDailyPlan(date);
    if (existing) {
      this.db.prepare(`
        UPDATE daily_plans SET plan_json = ?, updated_at = ?, revision = revision + 1 WHERE date = ?
      `).run(planJson, updatedAt, date);
    } else {
      this.db.prepare(`
        INSERT INTO daily_plans (id, date, plan_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(id || crypto.randomUUID(), date, planJson, createdAt || updatedAt, updatedAt);
    }
    return this.getDailyPlan(date);
  }

  insertProject(project) {
    this.db.prepare(`
      INSERT INTO projects (id, name, color, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(project.id, project.name, project.color, project.created_at, project.updated_at, project.archived_at);
  }

  setProjectArchived({ id, archivedAt, updatedAt }) {
    this.db.prepare("UPDATE projects SET archived_at = ?, updated_at = ? WHERE id = ?")
      .run(archivedAt, updatedAt, id);
  }

  getProject(id) {
    return this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) || null;
  }

  findProjectByName(name) {
    return this.db.prepare("SELECT * FROM projects WHERE name = ?").get(name) || null;
  }

  listProjects() {
    return this.db.prepare(`
      SELECT * FROM projects
      WHERE archived_at IS NULL
      ORDER BY lower(name) ASC
    `).all();
  }

  getSettings() {
    const row = this.db.prepare("SELECT settings_json FROM settings WHERE id = 1").get();
    if (!row?.settings_json) {
      return { ...DEFAULT_SETTINGS };
    }
    try {
      return normalizeSettings(JSON.parse(row.settings_json));
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  saveSettings(settings, updatedAt) {
    this.db.prepare(`
      INSERT INTO settings (id, settings_json, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        settings_json = excluded.settings_json,
        updated_at = excluded.updated_at
    `).run(JSON.stringify(normalizeSettings(settings)), updatedAt);
  }

  insertTask(task) {
    this.db.prepare(`
      INSERT INTO tasks (
        id, project_id, title, notes, estimated_pomos, estimated_minutes, estimate_unit, completed_at,
        hidden_at, deleted_at, sort_order, created_at, updated_at,
        deadline, priority, energy_level, goal_ref, defer_until, parent_task_id
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id,
      task.project_id,
      task.title,
      task.notes,
      task.estimated_pomos,
      task.estimated_minutes,
      task.estimate_unit,
      task.completed_at,
      null,
      null,
      task.sort_order,
      task.created_at,
      task.updated_at,
      task.deadline !== undefined ? task.deadline : null,
      task.priority !== undefined ? task.priority : 1,
      task.energy_level !== undefined ? task.energy_level : "medium",
      task.goal_ref !== undefined ? task.goal_ref : null,
      task.defer_until !== undefined ? task.defer_until : null,
      task.parent_task_id !== undefined ? task.parent_task_id : null
    );
  }

  updateTask(task) {
    this.db.prepare(`
      UPDATE tasks
      SET project_id = ?, title = ?, notes = ?, estimated_pomos = ?, estimated_minutes = ?,
          estimate_unit = ?, completed_at = ?, sort_order = ?, updated_at = ?,
          deadline = ?, priority = ?, energy_level = ?, goal_ref = ?, defer_until = ?, parent_task_id = ?
      WHERE id = ?
    `).run(
      task.project_id,
      task.title,
      task.notes,
      task.estimated_pomos,
      task.estimated_minutes,
      task.estimate_unit,
      task.completed_at,
      task.sort_order,
      task.updated_at,
      task.deadline !== undefined ? task.deadline : null,
      task.priority !== undefined ? task.priority : 1,
      task.energy_level !== undefined ? task.energy_level : "medium",
      task.goal_ref !== undefined ? task.goal_ref : null,
      task.defer_until !== undefined ? task.defer_until : null,
      task.parent_task_id !== undefined ? task.parent_task_id : null,
      task.id
    );
  }

  setSessionPauseReason({ id, reason, updatedAt }) {
    this.db.prepare(`
      UPDATE timer_sessions SET pause_reason = ?, updated_at = ? WHERE id = ?
    `).run(reason, updatedAt, id);
  }

  setTaskAbandoned({ id, abandonedAt, updatedAt }) {
    this.db.prepare(`
      UPDATE tasks SET abandoned_at = ?, updated_at = ? WHERE id = ?
    `).run(abandonedAt, updatedAt, id);
  }

  getAllPatterns() {
    const rows = this.db.prepare("SELECT kind, payload_json FROM patterns").all();
    const result = {};
    for (const row of rows) {
      try {
        result[row.kind] = JSON.parse(row.payload_json);
      } catch {
        result[row.kind] = null;
      }
    }
    return result;
  }

  getActiveGoals() {
    return this.db.prepare("SELECT * FROM goals_mirror WHERE status = 'active'").all();
  }

  setTaskHidden({ id, hiddenAt, updatedAt }) {
    this.db.prepare(`
      UPDATE tasks
      SET hidden_at = ?, updated_at = ?
      WHERE id = ?
    `).run(hiddenAt, updatedAt, id);
  }

  setTaskDeleted({ id, deletedAt, updatedAt }) {
    this.db.prepare(`
      UPDATE tasks
      SET deleted_at = ?, updated_at = ?
      WHERE id = ?
    `).run(deletedAt, updatedAt, id);
  }

  getTask(id) {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL").get(id) || null;
  }

  wouldCreateTaskCycle({ taskId, parentTaskId }) {
    let currentId = parentTaskId;
    const seen = new Set();
    while (currentId) {
      if (currentId === taskId || seen.has(currentId)) {
        return true;
      }
      seen.add(currentId);
      currentId = this.getTask(currentId)?.parent_task_id || "";
    }
    return false;
  }

  getChildTaskStats(taskId) {
    return this.db.prepare(`
      SELECT
        COUNT(*) AS child_count,
        COALESCE(SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS completed_child_count
      FROM tasks
      WHERE parent_task_id = ? AND deleted_at IS NULL AND abandoned_at IS NULL
    `).get(taskId) || { child_count: 0, completed_child_count: 0 };
  }

  getDescendantTasks(taskId) {
    return this.db.prepare(`
      WITH RECURSIVE descendants AS (
        SELECT * FROM tasks WHERE parent_task_id = ? AND deleted_at IS NULL AND abandoned_at IS NULL
        UNION ALL
        SELECT child.* FROM tasks child JOIN descendants parent ON child.parent_task_id = parent.id
        WHERE child.deleted_at IS NULL AND child.abandoned_at IS NULL
      )
      SELECT * FROM descendants
    `).all(taskId);
  }

  listTasks({ includeCompleted = false, includeHidden = false, includeAbandoned = false, projectId = "" } = {}) {
    const clauses = ["deleted_at IS NULL"];
    const params = [];
    if (!includeCompleted) {
      clauses.push("completed_at IS NULL");
    }
    if (!includeHidden) {
      clauses.push("hidden_at IS NULL");
    }
    if (!includeAbandoned) {
      clauses.push("abandoned_at IS NULL");
    }
    if (projectId) {
      clauses.push("project_id = ?");
      params.push(projectId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db.prepare(`
      SELECT * FROM tasks
      ${where}
      ORDER BY completed_at IS NOT NULL, sort_order ASC, created_at ASC
    `).all(...params);
  }

  getTaskStats(taskId) {
    return this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN end_at IS NOT NULL AND mode = 'pomo' THEN 1 ELSE 0 END), 0) AS completed_pomos,
        COALESCE(SUM(CASE WHEN end_at IS NOT NULL THEN MAX(0, CAST((julianday(end_at) - julianday(start_at)) * 86400 AS INTEGER) - paused_seconds) ELSE 0 END), 0) AS completed_seconds
      FROM timer_sessions
      WHERE task_id = ?
        AND deleted_at IS NULL
    `).get(taskId) || { completed_pomos: 0, completed_seconds: 0 };
  }

  insertEnergyCheckin(checkin) {
    this.db.prepare(`
      INSERT INTO energy_checkins (id, level, note, recorded_at, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      checkin.id,
      checkin.level,
      checkin.note,
      checkin.recorded_at,
      checkin.source,
      checkin.created_at
    );
  }

  listEnergyCheckins({ limit = 20, from = "", to = "" } = {}) {
    const clauses = [];
    const params = [];
    if (from) {
      clauses.push("recorded_at >= ?");
      params.push(from);
    }
    if (to) {
      clauses.push("recorded_at <= ?");
      params.push(to);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);
    return this.db.prepare(`
      SELECT * FROM energy_checkins
      ${where}
      ORDER BY recorded_at DESC
      LIMIT ?
    `).all(...params);
  }

  getLatestEnergyCheckin() {
    return this.db.prepare(`
      SELECT * FROM energy_checkins ORDER BY recorded_at DESC LIMIT 1
    `).get() || null;
  }

  insertSession(session) {
    this.db.prepare(`
      INSERT INTO timer_sessions (
        id, task_id, project_id, mode, start_at, end_at,
        planned_minutes, note, active, paused_at, paused_seconds, auto_started, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      session.id,
      session.task_id,
      session.project_id,
      session.mode,
      session.start_at,
      session.end_at,
      session.planned_minutes,
      session.note,
      session.active,
      session.paused_at,
      session.paused_seconds,
      session.auto_started,
      session.created_at,
      session.updated_at
    );
  }

  countTrailingAutoStartedSessions() {
    const rows = this.db.prepare(`
      SELECT auto_started FROM timer_sessions
      WHERE deleted_at IS NULL
      ORDER BY start_at DESC, created_at DESC
      LIMIT 100
    `).all();
    let count = 0;
    for (const row of rows) {
      if (!row.auto_started) break;
      count += 1;
    }
    return count;
  }

  stopSession({ id, endAt, note, pausedSeconds, updatedAt }) {
    this.db.prepare(`
      UPDATE timer_sessions
      SET end_at = ?, note = ?, active = 0, paused_at = NULL, paused_seconds = ?, updated_at = ?
      WHERE id = ?
    `).run(endAt, note, pausedSeconds, updatedAt, id);
  }

  pauseSession({ id, pausedAt, updatedAt }) {
    this.db.prepare(`
      UPDATE timer_sessions
      SET paused_at = ?, updated_at = ?
      WHERE id = ?
    `).run(pausedAt, updatedAt, id);
  }

  resumeSession({ id, pausedSeconds, updatedAt }) {
    this.db.prepare(`
      UPDATE timer_sessions
      SET paused_at = NULL, paused_seconds = ?, updated_at = ?
      WHERE id = ?
    `).run(pausedSeconds, updatedAt, id);
  }

  setSessionDeleted({ id, deletedAt, updatedAt }) {
    this.db.prepare(`
      UPDATE timer_sessions
      SET deleted_at = ?, active = 0, updated_at = ?
      WHERE id = ?
    `).run(deletedAt, updatedAt, id);
  }

  getSession(id) {
    return this.db.prepare("SELECT * FROM timer_sessions WHERE id = ?").get(id) || null;
  }

  getActiveSession() {
    return this.db.prepare(
      "SELECT * FROM timer_sessions WHERE active = 1 AND deleted_at IS NULL LIMIT 1"
    ).get() || null;
  }

  listSessions() {
    return this.db.prepare(`
      SELECT * FROM timer_sessions
      WHERE deleted_at IS NULL
      ORDER BY start_at ASC, created_at ASC
    `).all();
  }

  getDailyPlan(date) {
    return this.db.prepare("SELECT * FROM daily_plans WHERE date = ?").get(date) || null;
  }

  // --- health_log CRUD ---

  upsertHealthLog(fields) {
    const date = fields.date;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error("date is required (YYYY-MM-DD).");
    }
    const allowed = [
      "sleep_start", "sleep_end", "deep_sleep_min", "light_sleep_min", "rem_sleep_min",
      "hrv", "rhr", "spo2", "steps", "active_zone_minutes", "active_energy_kcal",
      "weight", "notes", "source",
    ];
    const existing = this.db.prepare("SELECT * FROM health_log WHERE date = ?").get(date) || {};
    const merged = { ...existing };
    for (const key of allowed) {
      if (fields[key] != null) merged[key] = fields[key];
    }
    merged.source = merged.source || "manual";
    merged.updated_at = new Date().toISOString();
    if (!merged.created_at) merged.created_at = merged.updated_at;

    this.db.prepare(`
      INSERT INTO health_log (date, sleep_start, sleep_end, deep_sleep_min, light_sleep_min,
        rem_sleep_min, hrv, rhr, spo2, steps, active_zone_minutes, active_energy_kcal,
        weight, notes, source, created_at, updated_at)
      VALUES (@date, @sleep_start, @sleep_end, @deep_sleep_min, @light_sleep_min,
        @rem_sleep_min, @hrv, @rhr, @spo2, @steps, @active_zone_minutes, @active_energy_kcal,
        @weight, @notes, @source, @created_at, @updated_at)
      ON CONFLICT(date) DO UPDATE SET
        sleep_start = excluded.sleep_start,
        sleep_end = excluded.sleep_end,
        deep_sleep_min = excluded.deep_sleep_min,
        light_sleep_min = excluded.light_sleep_min,
        rem_sleep_min = excluded.rem_sleep_min,
        hrv = excluded.hrv,
        rhr = excluded.rhr,
        spo2 = excluded.spo2,
        steps = excluded.steps,
        active_zone_minutes = excluded.active_zone_minutes,
        active_energy_kcal = excluded.active_energy_kcal,
        weight = excluded.weight,
        notes = excluded.notes,
        source = excluded.source,
        updated_at = excluded.updated_at
    `).run({
      date,
      sleep_start: merged.sleep_start ?? null,
      sleep_end: merged.sleep_end ?? null,
      deep_sleep_min: merged.deep_sleep_min ?? null,
      light_sleep_min: merged.light_sleep_min ?? null,
      rem_sleep_min: merged.rem_sleep_min ?? null,
      hrv: merged.hrv ?? null,
      rhr: merged.rhr ?? null,
      spo2: merged.spo2 ?? null,
      steps: merged.steps ?? null,
      active_zone_minutes: merged.active_zone_minutes ?? null,
      active_energy_kcal: merged.active_energy_kcal ?? null,
      weight: merged.weight ?? null,
      notes: merged.notes ?? null,
      source: merged.source,
      created_at: merged.created_at,
      updated_at: merged.updated_at,
    });

    return this.db.prepare("SELECT * FROM health_log WHERE date = ?").get(date);
  }

  getHealthLog(date) {
    const d = date || new Date().toISOString().slice(0, 10);
    return this.db.prepare("SELECT * FROM health_log WHERE date = ?").get(d) || null;
  }

  getHealthLogRange(from, to) {
    return this.db.prepare(
      "SELECT * FROM health_log WHERE date >= ? AND date <= ? ORDER BY date ASC"
    ).all(from, to);
  }

  insertPresence({ at, localDate, localMinutes }) {
    this.db.prepare(
      "INSERT INTO presence_log (at, local_date, local_minutes) VALUES (?, ?, ?)"
    ).run(at, localDate, localMinutes);
  }

  getPresenceRange(from, to) {
    return this.db.prepare(
      "SELECT local_date, local_minutes FROM presence_log WHERE local_date >= ? AND local_date <= ? ORDER BY local_date ASC"
    ).all(from, to);
  }

  getEarliestPresenceDate() {
    const row = this.db.prepare("SELECT MIN(local_date) AS earliest FROM presence_log").get();
    return row?.earliest || "";
  }

  listSessionsStartedBetween(fromIso, toIso) {
    return this.db.prepare(
      "SELECT id, mode, start_at, end_at, active FROM timer_sessions WHERE deleted_at IS NULL AND start_at >= ? AND start_at <= ? ORDER BY start_at ASC"
    ).all(fromIso, toIso);
  }
}

function mapProjectRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    color: row.color || pickProjectColor(row.name),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at || null,
  };
}

function mapTaskRow(row, stats = {}, project = null, childStats = {}, rollup = null) {
  if (!row) {
    return null;
  }
  const completedSeconds = normalizeNonNegativeInteger(stats.completed_seconds, 0);
  return {
    id: row.id,
    projectId: row.project_id || "",
    project,
    title: row.title,
    notes: row.notes || "",
    estimatedPomos: rollup ? rollup.estimatedPomos : row.estimated_pomos,
    estimatedMinutes: rollup ? rollup.estimatedMinutes : row.estimated_minutes,
    estimateUnit: row.estimate_unit || "pomo",
    completedPomos: normalizeNonNegativeInteger(stats.completed_pomos, 0),
    completedMinutes: Math.round(completedSeconds / 60),
    completedSeconds,
    completedAt: row.completed_at || null,
    hiddenAt: row.hidden_at || null,
    deletedAt: row.deleted_at || null,
    abandonedAt: row.abandoned_at || null,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadline: row.deadline || null,
    priority: row.priority !== undefined && row.priority !== null ? row.priority : 1,
    energyLevel: row.energy_level || "medium",
    goalRef: row.goal_ref || null,
    energy_level: row.energy_level || "medium",
    goal_ref: row.goal_ref || null,
    deferUntil: row.defer_until || null,
    defer_until: row.defer_until || null,
    parentTaskId: row.parent_task_id || null,
    parent_task_id: row.parent_task_id || null,
    childCount: normalizeNonNegativeInteger(childStats.child_count, 0),
    completedChildCount: normalizeNonNegativeInteger(childStats.completed_child_count, 0),
  };
}

function mapEnergyCheckinRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    level: row.level,
    note: row.note || "",
    recordedAt: row.recorded_at,
    source: row.source || "user",
    createdAt: row.created_at,
  };
}

function mapSessionRow(row, { task = null, project = null } = {}) {
  const endAt = row.end_at || null;
  return {
    id: row.id,
    taskId: row.task_id || "",
    projectId: row.project_id || "",
    mode: row.mode,
    startAt: row.start_at,
    endAt,
    plannedMinutes: row.planned_minutes,
    actualSeconds: endAt ? computeElapsedSeconds(row.start_at, endAt, row.paused_seconds) : null,
    note: row.note || "",
    active: row.active === 1,
    pausedAt: row.paused_at || null,
    pausedSeconds: normalizeNonNegativeInteger(row.paused_seconds, 0),
    pauseReason: row.pause_reason || null,
    autoStarted: row.auto_started === 1,
    deletedAt: row.deleted_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    task,
    project,
  };
}

function mapDailySummaryRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    date: row.date,
    summaryText: row.summary_text || "",
    focusMinutes: row.focus_minutes || 0,
    driftMinutes: row.drift_minutes || 0,
    adminMinutes: row.admin_minutes || 0,
    mealMinutes: row.meal_minutes || 0,
    breakMinutes: row.break_minutes || 0,
    pomosCompleted: row.pomos_completed || 0,
    tasksCompleted: row.tasks_completed || 0,
    tasksPlanned: row.tasks_planned || 0,
    plannedMinutes: row.planned_minutes || 0,
    focusRatio: row.focus_ratio || 0,
    peakHour: row.peak_hour !== undefined ? row.peak_hour : null,
    adherenceScore: row.adherence_score !== undefined ? row.adherence_score : null,
    narrative: row.narrative || "",
    rolledUpAt: row.rolled_up_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapWeeklySummaryRow(row) {
  if (!row) {
    return null;
  }
  let topProjects = [];
  let driftHours = [];
  try { topProjects = JSON.parse(row.top_projects_json || "[]"); } catch {}
  try { driftHours = JSON.parse(row.common_drift_hours_json || "[]"); } catch {}
  return {
    id: row.id,
    isoWeek: row.iso_week,
    weekStartDate: row.week_start_date,
    totalFocusMinutes: row.total_focus_minutes || 0,
    totalDriftMinutes: row.total_drift_minutes || 0,
    totalPomos: row.total_pomos || 0,
    avgFocusRatio: row.avg_focus_ratio || 0,
    bestDayDate: row.best_day_date || null,
    worstDayDate: row.worst_day_date || null,
    topProjects,
    commonDriftHours: driftHours,
    narrative: row.narrative || "",
    rolledUpAt: row.rolled_up_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapGoalRow(row) {
  if (!row) {
    return null;
  }
  let milestones = [];
  try {
    milestones = JSON.parse(row.milestones_json || "[]");
  } catch {
    milestones = [];
  }
  return {
    id: row.id,
    markdownPath: row.markdown_path,
    heading: row.heading,
    level: row.level,
    title: row.title,
    target: row.target || "",
    progress: row.progress !== undefined && row.progress !== null ? row.progress : null,
    status: row.status,
    parentId: row.parent_id || null,
    milestones: Array.isArray(milestones) ? milestones : [],
    lastSyncedAt: row.last_synced_at,
  };
}

function mapFixedBlockRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    date: row.date,
    startAt: row.start_at,
    endAt: row.end_at,
    title: row.title,
    kind: row.kind,
    notes: row.notes || "",
    source: row.source,
    sourceEventId: row.source_event_id || null,
    sourceCalendarId: row.source_calendar_id || null,
    prepTaskId: row.prep_task_id || null,
    locked: row.locked === 1,
    deletedAt: row.deleted_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDailyPlanRow(row) {
  let plan = {};
  try {
    plan = JSON.parse(row.plan_json || "{}");
  } catch {
    plan = {};
  }
  return {
    id: row.id,
    date: row.date,
    plan,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}

function normalizeMode(value) {
  const mode = normalizeText(value) || "pomo";
  if (!TIMER_MODES.has(mode)) {
    throw new Error(`Invalid timer mode. Use one of: ${[...TIMER_MODES].join(", ")}.`);
  }
  return mode;
}

function normalizePlannedMinutes(value, mode, settings = DEFAULT_SETTINGS) {
  if (value === undefined || value === null || value === "") {
    return minutesForMode(mode, settings);
  }
  return normalizeNonNegativeInteger(value, minutesForMode(mode, settings));
}

function minutesForMode(mode, settings = DEFAULT_SETTINGS) {
  if (mode === "pomo") {
    return normalizePositiveInteger(settings.pomodoroMinutes, DEFAULT_SETTINGS.pomodoroMinutes);
  }
  if (mode === "short_break") {
    return normalizePositiveInteger(settings.shortBreakMinutes, DEFAULT_SETTINGS.shortBreakMinutes);
  }
  if (mode === "long_break") {
    return normalizePositiveInteger(settings.longBreakMinutes, DEFAULT_SETTINGS.longBreakMinutes);
  }
  return DEFAULT_MODE_MINUTES[mode] || 0;
}

function normalizeSettings(value = {}) {
  return {
    pomodoroMinutes: normalizePositiveInteger(value.pomodoroMinutes, DEFAULT_SETTINGS.pomodoroMinutes),
    shortBreakMinutes: normalizePositiveInteger(value.shortBreakMinutes, DEFAULT_SETTINGS.shortBreakMinutes),
    longBreakMinutes: normalizePositiveInteger(value.longBreakMinutes, DEFAULT_SETTINGS.longBreakMinutes),
    autoStartBreaks: Boolean(value.autoStartBreaks),
    autoStartPomodoros: Boolean(value.autoStartPomodoros),
    longBreakInterval: normalizePositiveInteger(value.longBreakInterval, DEFAULT_SETTINGS.longBreakInterval),
    autoCheckTasks: Boolean(value.autoCheckTasks),
    checkToBottom: Boolean(value.checkToBottom),
    alarmSound: normalizeText(value.alarmSound) || DEFAULT_SETTINGS.alarmSound,
    alarmRepeat: normalizePositiveInteger(value.alarmRepeat, DEFAULT_SETTINGS.alarmRepeat),
    focusSound: normalizeText(value.focusSound) || DEFAULT_SETTINGS.focusSound,
    focusVolume: clampInteger(value.focusVolume, 0, 100, DEFAULT_SETTINGS.focusVolume),
    hourFormat: normalizeText(value.hourFormat) === "12" ? "12" : "24",
    darkModeWhenRunning: Boolean(value.darkModeWhenRunning),
    whiteNoiseUrl: normalizeText(value.whiteNoiseUrl),
  };
}

function normalizeEstimateUnit(value) {
  const normalized = normalizeText(value);
  return normalized === "minute" ? "minute" : "pomo";
}

function normalizeEstimatedMinutes({ estimatedMinutes, estimatedPomos }) {
  if (estimatedMinutes !== undefined && estimatedMinutes !== null && estimatedMinutes !== "") {
    return normalizeNonNegativeInteger(estimatedMinutes, 25);
  }
  return normalizeNonNegativeInteger(estimatedPomos, 1) * 25;
}

function pickProjectColor(name) {
  const palette = [
    "#c2410c",
    "#0f766e",
    "#2563eb",
    "#7c3aed",
    "#be123c",
    "#047857",
    "#b45309",
    "#4338ca",
    "#0e7490",
    "#a21caf",
  ];
  const text = normalizeText(name);
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0;
  }
  return palette[Math.abs(hash) % palette.length];
}

function normalizeDate(value) {
  const normalized = normalizeText(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : "";
}

function requirePlanDate(value) {
  const date = normalizeDate(value);
  if (!isPlanDate(date)) {
    throw new Error("Use a valid plan date in YYYY-MM-DD.");
  }
  return date;
}

function isPlanDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

function nextPlanDate(date) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function parsePlanClock(value, endOfDay = false) {
  if (endOfDay && value === "24:00") return 1440;
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value)) return null;
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function formatPlanMinute(minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function formatPlanRange(start, end) {
  return `${formatPlanMinute(start)}–${formatPlanMinute(end)}`;
}

function clockedPlanBlock(block, range) {
  return {
    ...block, startMinute: range.start, endMinute: range.end,
    start: formatPlanMinute(range.start), end: formatPlanMinute(range.end),
  };
}

function retimePlanBlock(block, startMinute, endMinute) {
  const moved = { ...block, startMinute, endMinute };
  for (const key of ["startAt", "endAt", "start_at", "end_at"]) delete moved[key];
  return moved;
}

function formatPlanInstant(value, timeZone, planDate) {
  const instant = new Date(value);
  if (!Number.isFinite(+instant)) return "";
  const date = formatDate(instant, timeZone);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(instant);
  return date === planDate ? time : `${date} ${time}`;
}

function planBlockMinutes(block, date, timeZone) {
  if (!block || typeof block !== "object") return null;
  let formatter;
  const minuteOf = (value, absolute) => {
    if (value != null) return Number.isInteger(value) ? value : NaN;
    if (typeof absolute !== "string" || !absolute.trim()) return NaN;
    const parsed = new Date(absolute);
    if (!Number.isFinite(+parsed) || parsed.getUTCSeconds() || parsed.getUTCMilliseconds()) return NaN;
    formatter ??= new Intl.DateTimeFormat("en-GB", {
      timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    const localDate = formatDate(parsed, timeZone);
    const at = formatter.format(parsed);
    if (localDate === date) return parsePlanClock(at) ?? NaN;
    return localDate === nextPlanDate(date) && at === "00:00" ? 1440 : NaN;
  };
  const start = minuteOf(block.startMinute, block.startAt ?? block.start_at);
  const end = minuteOf(block.endMinute, block.endAt ?? block.end_at);
  return start >= 0 && end <= 1440 && start < end ? { start, end } : null;
}

function planWallTime(date, minute, timeZone) {
  const day = minute === 1440 ? nextPlanDate(date) : date;
  const wallTime = formatPlanMinute(minute % 1440);
  const timestamp = parseAbsoluteTime(`${day} ${wallTime}`, timeZone);
  // parseAbsoluteTime uses 0 both for invalid times and the UTC epoch.
  const instant = new Date(timestamp);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  if (formatDate(instant, timeZone) !== day || formatter.format(instant) !== wallTime) {
    throw planMoveAmbiguous("The new time does not exist in the configured time zone.");
  }
  const wallAsUtc = (ms) => {
    const value = new Date(ms);
    return Date.parse(`${formatDate(value, timeZone)}T${formatter.format(value)}:00Z`);
  };
  const local = wallAsUtc(timestamp);
  const offset = local - timestamp;
  for (const adjacent of [timestamp - 86_400_000, timestamp + 86_400_000]) {
    const alternate = timestamp + offset - (wallAsUtc(adjacent) - adjacent);
    if (alternate !== timestamp && wallAsUtc(alternate) === local) {
      throw planMoveAmbiguous("The new local time is ambiguous in the configured time zone.");
    }
  }
  return instant.toISOString();
}

function normalizeIsoTime(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

function normalizeIsoDate(value) {
  const s = normalizeText(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeInteger(value, fallback = 0) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeNonNegativeInteger(value, fallback = 0) {
  const parsed = normalizeInteger(value, fallback);
  return parsed >= 0 ? parsed : fallback;
}

function normalizePositiveInteger(value, fallback = 1) {
  const parsed = normalizeInteger(value, fallback);
  return parsed > 0 ? parsed : fallback;
}

function clampInteger(value, min, max, fallback) {
  const parsed = normalizeInteger(value, fallback);
  if (parsed < min) {
    return min;
  }
  if (parsed > max) {
    return max;
  }
  return parsed;
}

function normalizePriority(value) {
  if (value === undefined || value === null || value === "") {
    return 1;
  }
  const parsed = normalizeInteger(value, 1);
  return Math.max(0, Math.min(3, parsed));
}

function normalizeEnergyLevel(value) {
  const normalized = normalizeText(value).toLowerCase();
  if (normalized === "low" || normalized === "high") {
    return normalized;
  }
  return "medium";
}

function computeElapsedSeconds(startAt, endAt, pausedSeconds = 0) {
  const startMs = Date.parse(startAt);
  const endMs = Date.parse(endAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return 0;
  }
  return Math.max(0, Math.round((endMs - startMs) / 1000) - normalizeNonNegativeInteger(pausedSeconds, 0));
}

function computeActiveElapsedSeconds(session, nowIso) {
  const effectiveEnd = session.paused_at || nowIso;
  return computeElapsedSeconds(session.start_at, effectiveEnd, session.paused_seconds);
}

function computePausedSecondsAt(session, atIso) {
  const pausedSeconds = normalizeNonNegativeInteger(session.paused_seconds, 0);
  if (!session.paused_at) {
    return pausedSeconds;
  }
  return pausedSeconds + computeElapsedSeconds(session.paused_at, atIso);
}

function computeRemainingSeconds(startAt, plannedMinutes, nowIso, pausedSeconds = 0, pausedAt = "") {
  const plannedSeconds = normalizeNonNegativeInteger(plannedMinutes, 0) * 60;
  if (!plannedSeconds) {
    return null;
  }
  const effectiveEnd = pausedAt || nowIso;
  return Math.max(0, plannedSeconds - computeElapsedSeconds(startAt, effectiveEnd, pausedSeconds));
}

function sessionTouchesDate(session, date, timeZone) {
  const startDate = formatDate(new Date(session.startAt), timeZone);
  const endDate = session.endAt ? formatDate(new Date(session.endAt), timeZone) : startDate;
  return startDate === date || endDate === date;
}

function formatDate(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function planMoveAmbiguous(message) {
  return Object.assign(new Error(message), { code: "PLAN_MOVE_AMBIGUOUS" });
}

function planMoveConflict({ unchanged, attempted, targetDate, match, titleLabel, conflictTitle, conflictRange, fixed }) {
  const kind = fixed ? "a fixed commitment" : "another plan block";
  return Object.assign(new Error(`${unchanged} Requested ${attempted} overlaps ${kind}, ${JSON.stringify(conflictTitle)} (${conflictRange}).`), {
    code: "PLAN_MOVE_CONFLICT",
    details: { date: targetDate, title: titleLabel(match), current: formatPlanRange(match.range.start, match.range.end),
      attempted, conflictTitle, conflictRange, fixed },
  });
}

module.exports = {
  TimeManagerService,
  TimeManagerStore,
  TIMER_MODES,
  DEFAULT_MODE_MINUTES,
  DEFAULT_SETTINGS,
  computeActiveElapsedSeconds,
  computeElapsedSeconds,
  computePausedSecondsAt,
  computeRemainingSeconds,
  formatDate,
  formatPlanInstant,
  formatPlanMinute,
  isPlanDate,
  nextPlanDate,
  parsePlanClock,
  planWallTime,
  retimePlanBlock,
};
