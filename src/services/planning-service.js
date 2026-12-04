const { buildEnergyOverview } = require("./energy-overview");
const { parseAbsoluteTime } = require("./reminder-service");
const { formatDate, formatPlanInstant, formatPlanMinute, isPlanDate, nextPlanDate, parsePlanClock,
  retimePlanBlock } = require("./time-manager-service");

const MAX_DATES = 2;
const MAX_TASKS = 24;
const MAX_HABITS = 20;

class PlanningService {
  constructor({ config, timeManager, reminder, habits = null, now = () => new Date() }) {
    this.config = config;
    this.timeManager = timeManager;
    this.reminder = reminder;
    this.habits = habits;
    this.now = now;
  }

  snapshot({ dates = [] } = {}) {
    const timeZone = this.timeManager.resolveTimeZone();
    const today = formatDate(this.now(), timeZone);
    const requestedDates = normalizeDates(dates, today);
    const tasks = this.timeManager.listTasks().tasks.slice(0, MAX_TASKS).map(compactTask);
    const projects = this.timeManager.listProjects().projects.map(compactProject);
    const energy = buildEnergyOverview({ service: this.timeManager, now: this.now() });
    const patterns = this.timeManager.getPatterns() || {};
    const habits = this.habits?.list
      ? compactHabits(this.habits.list({ date: today }))
      : { date: today, items: [] };
    return {
      capturedAt: this.now().toISOString(),
      timeZone,
      timer: compactTimer(this.timeManager.getStatus()),
      projects,
      tasks,
      days: requestedDates.map((date) => {
        const timeline = this.timeManager.getTodayTimeline({ date });
        return {
          date,
          plan: compactPlan(timeline.plan, timeZone),
          planRevision: timeline.plan?.revision ?? 0,
          fixedBlocks: this.timeManager.listFixedBlocks({ date }).map((block) => ({
            ...compactFixedBlock(block),
            start: formatPlanInstant(block.startAt, timeZone, date),
            end: formatPlanInstant(block.endAt, timeZone, date),
          })),
          actual: timeline.actual.map(compactSession),
        };
      }),
      energy: {
        latest: energy.latestEnergy,
        recent: energy.recentEnergy.slice(0, 8),
        recovery: energy.recovery,
        peakHours: energy.peakHours,
      },
      habits,
      patterns: compactPatterns(patterns),
    };
  }

  apply({ date = "", intent = "", tasks = [], fixedBlocks = [], blocks = [], reminders = [], expectedRevision,
    preservePlan = false, preserveCompletedBlocks = false } = {}, context = {}) {
    const normalizedDate = normalizeDate(date);
    if (!normalizedDate) {
      throw new Error("Planning apply requires date in YYYY-MM-DD.");
    }
    return this.timeManager.store.withPlanTransaction(() => {
      this.timeManager.assertDailyPlanRevision(normalizedDate, expectedRevision);
      return this.applyDay({ date: normalizedDate, intent, tasks, fixedBlocks, blocks, reminders, preservePlan,
        preserveCompletedBlocks }, context);
    });
  }

  applyWindow({ date, expectedRevision, start, end, placements }) {
    return this.timeManager.store.withPlanTransaction(() => {
      this.timeManager.assertDailyPlanRevision(date, expectedRevision);
      const current = this.timeManager.getDailyPlan({ date });
      const entries = this.timeManager.readPlanBlockEntries(current.plan.blocks, date, this.timeManager.resolveTimeZone());
      const moves = new Map(placements.map((item) => [item.index, item]));
      if (moves.size !== placements.length || [...moves.keys()].some((index) => !entries[index])) {
        throw new Error("Invalid reviewed block selection.");
      }
      const updated = entries.map(({ block, range }, index) => {
        const move = moves.get(index);
        if (!move) return { block, range };
        const { startMinute, endMinute } = move;
        if (!range || range.start < start || range.end > end || startMinute < start || endMinute > end ||
          endMinute - startMinute !== range.end - range.start) throw new Error("Invalid reviewed block placement.");
        return { block: startMinute === range.start ? block : retimePlanBlock(block, startMinute, endMinute),
          range: { start: startMinute, end: endMinute } };
      });
      for (const index of moves.keys()) {
        const moving = updated[index];
        if (updated.some(({ range }, other) => other !== index && range &&
          moving.range.start < range.end && moving.range.end > range.start)) throw new Error("The reviewed block placements overlap.");
      }
      // Leave the original document untouched for a no-op. Otherwise order
      // the result by time while preserving each untouched block's fields.
      const blocks = updated.every(({ block }, index) => block === entries[index].block)
        ? current.plan.blocks
        : updated.sort((a, b) => a.range.start - b.range.start).map(({ block }) => block);
      const intended = { ...current.plan, blocks };
      const saved = this.timeManager.saveDailyPlan(date, intended);
      if (JSON.stringify(saved.plan) !== JSON.stringify(intended)) throw new Error("Planning read-back verification failed.");
      return { plan: compactPlan(saved), verified: true, tasks: [] };
    });
  }

  applyDay({ date: normalizedDate, intent, tasks, fixedBlocks, blocks, reminders, preservePlan, preserveCompletedBlocks }, context) {
    if (preservePlan && (blocks.length || fixedBlocks.length || reminders.length)) {
      throw new Error("A tasks-only apply cannot change schedule blocks or reminders.");
    }
    const currentTasks = this.timeManager.listTasks().tasks;
    const currentProjects = this.timeManager.listProjects().projects;
    const currentFixedBlocks = this.timeManager.listFixedBlocks({ date: normalizedDate });
    const prepared = this.validateAndPrepare({
      date: normalizedDate,
      tasks: Array.isArray(tasks) ? tasks : [],
      fixedBlocks: Array.isArray(fixedBlocks) ? fixedBlocks : [],
      blocks: Array.isArray(blocks) ? blocks : [],
      currentTasks,
      currentProjects,
      currentFixedBlocks,
    });
    const reminderInputs = Array.isArray(reminders) ? reminders : [];
    if (reminderInputs.length && !this.reminder) throw new Error("Planning reminders are unavailable in this host.");
    const preparedReminders = preservePlan ? null : this.reminder?.preparePlanningReminders({
      date: normalizedDate, reminders: reminderInputs,
    }, context);

    const taskMap = new Map();
    const changedTasks = [];
    for (const task of prepared.tasks) {
      const parentTaskId = task.parentRef
        ? taskMap.get(task.parentRef)
        : normalizeText(task.fields.parentTaskId);
      if (task.parentRef && !parentTaskId) {
        throw new Error(`Unknown parentRef: ${task.parentRef}`);
      }
      const fields = {
        ...task.fields,
        ...(parentTaskId ? { parentTaskId } : {}),
      };
      const result = task.taskId
        ? this.timeManager.updateTask({ taskId: task.taskId, ...fields })
        : this.timeManager.createTask(fields);
      changedTasks.push(result);
      taskMap.set(task.key, result.id);
    }
    for (const task of currentTasks) taskMap.set(`id:${task.id}`, task.id);

    const changedFixedBlocks = prepared.fixedBlocks.map((block) => block.id
      ? this.timeManager.updateFixedBlock({ id: block.id, ...block.fields })
      : this.timeManager.createFixedBlock(block.fields));

    let planBlocks = prepared.blocks.map((block) => {
      const taskId = block.taskRef ? taskMap.get(block.taskRef) : block.taskId;
      return { ...block.fields, ...(taskId ? { taskId } : {}) };
    });
    if (preserveCompletedBlocks) {
      const { completed } = this.timeManager.getPlanningDayReview(normalizedDate);
      const allBlocks = [...completed, ...planBlocks.map((block) => ({ block, start: block.startMinute, end: block.endMinute }))];
      allBlocks.sort((a, b) => a.start - b.start);
      if (allBlocks.some(({ start, end }, index) => start === null || end === null || (index && start < allBlocks[index - 1].end))) {
        throw new Error("The proposed plan overlaps a completed block.");
      }
      planBlocks = allBlocks.map(({ block }) => block);
    }
    if (!preservePlan) this.timeManager.setDailyPlan({ date: normalizedDate, intent, blocks: planBlocks });
    if (preparedReminders) this.reminder.replacePlanningReminders(preparedReminders, context);

    const plan = this.timeManager.getDailyPlan({ date: normalizedDate });
    const fixedReadback = this.timeManager.listFixedBlocks({ date: normalizedDate });
    const reminderReadback = preparedReminders ? this.reminder.listPlanningReminders({ date: normalizedDate }, context) : [];
    if (!preservePlan) verifyPlan({ plan, expectedBlocks: planBlocks });
    verifyFixedBlocks({ changed: changedFixedBlocks, readback: fixedReadback });
    if (reminderReadback.length !== (preparedReminders?.reminders.length ?? 0)) {
      throw new Error("Planning reminder read-back verification failed.");
    }
    return {
      date: normalizedDate,
      verified: true,
      tasks: changedTasks.map(compactTask),
      fixedBlocks: changedFixedBlocks.map(compactFixedBlock),
      plan: compactPlan(plan),
      reminders: reminderReadback.map(compactReminder),
    };
  }

  validateAndPrepare({ date, tasks, fixedBlocks, blocks, currentTasks, currentProjects, currentFixedBlocks }) {
    const taskKeys = new Set();
    const preparedTasks = tasks.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new Error(`Invalid task at index ${index}.`);
      const key = normalizeText(raw.key) || `task-${index + 1}`;
      if (taskKeys.has(key)) throw new Error(`Duplicate task key: ${key}`);
      const parentRef = normalizeText(raw.parentRef);
      if (parentRef && !taskKeys.has(parentRef)) {
        throw new Error(`Task ${key} parentRef must name an earlier task key: ${parentRef}`);
      }
      taskKeys.add(key);
      const requestedId = normalizeText(raw.taskId);
      const title = normalizeText(raw.title);
      const parentTaskId = normalizeText(raw.parentTaskId);
      if (parentTaskId && !currentTasks.some((task) => task.id === parentTaskId)) {
        throw new Error(`Parent task not found: ${parentTaskId}`);
      }
      const projectName = normalizeText(raw.projectName);
      if (projectName && !currentProjects.some((project) => project.name === projectName)) {
        throw new Error(`Project not found: ${projectName}. Daily planning may reuse existing projects only; create a project explicitly first.`);
      }
      let existing = requestedId ? currentTasks.find((task) => task.id === requestedId) : null;
      if (requestedId && !existing) throw new Error(`Task not found: ${requestedId}`);
      if (!existing && title) {
        existing = currentTasks.find((task) => task.title === title && normalizeText(task.project?.name) === projectName) || null;
      }
      if (!existing && !title) throw new Error(`Task ${key} requires title or taskId.`);
      return {
        key,
        taskId: existing?.id || "",
        parentRef,
        fields: taskFields(raw, { requireTitle: !existing }),
      };
    });
    const knownTaskIds = new Set(currentTasks.map((task) => task.id));
    const fixedKeys = new Set();
    const preparedFixedBlocks = fixedBlocks.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new Error(`Invalid fixed block at index ${index}.`);
      const key = normalizeText(raw.key) || `fixed-${index + 1}`;
      if (fixedKeys.has(key)) throw new Error(`Duplicate fixed block key: ${key}`);
      fixedKeys.add(key);
      const id = normalizeText(raw.id);
      if (id && !currentFixedBlocks.some((block) => block.id === id)) throw new Error(`Fixed block not found: ${id}`);
      const startAt = normalizeDateTime(raw.startAt, date, this.timeManager.resolveTimeZone());
      const endAt = normalizeDateTime(raw.endAt, date, this.timeManager.resolveTimeZone());
      validateRange(startAt, endAt, `fixed block ${key}`);
      const title = normalizeText(raw.title);
      if (!id && !title) throw new Error(`Fixed block ${key} requires title.`);
      return {
        id,
        fields: {
          ...(title ? { title } : {}),
          date,
          startAt,
          endAt,
          kind: normalizeText(raw.kind) || "commitment",
          notes: normalizeText(raw.notes),
          ...(id ? {} : { source: "planning", sourceEventId: `${date}:${key}` }),
        },
      };
    });
    let previousEndMinute = -1;
    const preparedBlocks = blocks.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new Error(`Invalid plan block at index ${index}.`);
      const key = normalizeText(raw.key) || `block-${index + 1}`;
      const startMinute = normalizeMinute(raw.startMinute ?? raw.startAt);
      const endMinute = normalizeMinute(raw.endMinute ?? raw.endAt);
      if (!Number.isInteger(startMinute) || !Number.isInteger(endMinute) || endMinute <= startMinute) {
        throw new Error(`Invalid plan block time range: ${key}`);
      }
      if (startMinute < previousEndMinute) throw new Error(`Plan blocks must be ordered and non-overlapping: ${key}`);
      previousEndMinute = endMinute;
      const title = normalizeText(raw.title);
      if (!title) throw new Error(`Plan block ${key} requires title.`);
      const taskRefRaw = normalizeText(raw.taskRef);
      const taskId = normalizeText(raw.taskId);
      const taskRef = taskRefRaw ? (taskKeys.has(taskRefRaw) ? taskRefRaw : `id:${taskRefRaw}`) : "";
      if (taskRef && !taskKeys.has(taskRef) && !knownTaskIds.has(taskRefRaw)) throw new Error(`Unknown taskRef: ${taskRefRaw}`);
      if (taskId && !knownTaskIds.has(taskId)) throw new Error(`Task not found: ${taskId}`);
      return {
        taskRef,
        taskId,
        fields: {
          key,
          title,
          kind: normalizeText(raw.kind) || (taskRef || taskId ? "focus" : "checkpoint"),
          startMinute,
          endMinute,
          note: normalizeText(raw.note),
        },
      };
    });
    return { tasks: preparedTasks, fixedBlocks: preparedFixedBlocks, blocks: preparedBlocks };
  }
}

function taskFields(raw, { requireTitle }) {
  const fields = {};
  const mappings = [
    ["title", "title"], ["projectName", "projectName"], ["notes", "notes"],
    ["estimatedPomos", "estimatedPomos"], ["estimatedMinutes", "estimatedMinutes"],
    ["estimateUnit", "estimateUnit"], ["priority", "priority"],
    ["energy_level", "energy_level"], ["deadline", "deadline"],
    ["defer_until", "defer_until"], ["goal_ref", "goal_ref"],
    ["parentTaskId", "parentTaskId"],
  ];
  for (const [input, output] of mappings) {
    if (raw[input] !== undefined) fields[output] = raw[input];
  }
  if (requireTitle && !normalizeText(fields.title)) throw new Error("New planning task requires title.");
  return fields;
}

function normalizeDates(values, today) {
  const input = Array.isArray(values) && values.length ? values : [today, nextPlanDate(today)];
  const result = [];
  for (const value of input) {
    const date = normalizeDate(value);
    if (!date) throw new Error(`Invalid planning date: ${value}`);
    if (!result.includes(date)) result.push(date);
  }
  return result.slice(0, MAX_DATES);
}

function normalizeDate(value) {
  const text = normalizeText(value);
  return isPlanDate(text) ? text : "";
}

function normalizeDateTime(value, date, timeZone) {
  const text = normalizeText(value);
  const raw = /^\d{1,2}:\d{2}$/.test(text) ? `${date} ${text.padStart(5, "0")}` : text;
  const timestamp = parseAbsoluteTime(raw, timeZone);
  if (!timestamp) return "";
  return new Date(timestamp).toISOString();
}

function normalizeMinute(value) {
  if (Number.isInteger(value)) return value >= 0 && value <= 1440 ? value : null;
  const text = normalizeText(value);
  return parsePlanClock(text.length === 4 ? `0${text}` : text, true);
}

function validateRange(startAt, endAt, label) {
  if (!startAt || !endAt || Date.parse(endAt) <= Date.parse(startAt)) throw new Error(`Invalid ${label} time range.`);
}

function verifyPlan({ plan, expectedBlocks }) {
  const actual = plan?.plan?.blocks;
  if (!Array.isArray(actual) || actual.length !== expectedBlocks.length) throw new Error("Planning read-back verification failed.");
  for (let index = 0; index < expectedBlocks.length; index += 1) {
    const expected = expectedBlocks[index];
    const received = actual[index];
    if (expected.taskId && received?.taskId !== expected.taskId) throw new Error("Planning task link verification failed.");
    if (received?.title !== expected.title) throw new Error("Planning title verification failed.");
    if (received?.startMinute !== expected.startMinute || received?.endMinute !== expected.endMinute) throw new Error("Planning time verification failed.");
  }
}

function verifyFixedBlocks({ changed, readback }) {
  for (const block of changed) {
    const found = readback.find((candidate) => candidate.id === block.id);
    if (!found || found.startAt !== block.startAt || found.endAt !== block.endAt || found.title !== block.title) {
      throw new Error("Fixed block read-back verification failed.");
    }
  }
}

function compactTask(task) {
  return {
    id: task.id,
    title: task.title,
    project: task.project?.name || "",
    estimatedMinutes: task.estimatedMinutes,
    completedMinutes: task.completedMinutes,
    priority: task.priority,
    energy: task.energyLevel,
    deadline: task.deadline,
    deferUntil: task.deferUntil,
    parentTaskId: task.parentTaskId || null,
    childCount: task.childCount,
  };
}

function compactProject(project) {
  return { id: project.id, name: project.name };
}

function compactTimer(status) {
  if (!status?.active) return { state: status?.state || "idle", active: null };
  return { state: status.state, active: compactSession(status.active) };
}

function compactSession(session) {
  return {
    id: session.id,
    mode: session.mode,
    taskId: session.taskId || session.task?.id || "",
    task: session.task?.title || "",
    startAt: session.startAt,
    endAt: session.endAt,
    actualSeconds: session.actualSeconds,
    elapsedSeconds: session.elapsedSeconds,
    remainingSeconds: session.remainingSeconds,
    active: Boolean(session.active),
  };
}

function compactPlan(plan, timeZone) {
  if (!plan) return null;
  const blocks = plan.plan?.blocks || [];
  return {
    date: plan.date, intent: plan.plan?.intent || "",
    blocks: timeZone ? blocks.map((block) => {
      if (Number.isInteger(block?.startMinute) && Number.isInteger(block?.endMinute) &&
          block.startMinute >= 0 && block.endMinute <= 1440 && block.startMinute < block.endMinute) {
        return { ...block, start: formatPlanMinute(block.startMinute), end: formatPlanMinute(block.endMinute) };
      }
      return block;
    }) : blocks,
    updatedAt: plan.updatedAt, revision: plan.revision,
  };
}

function compactFixedBlock(block) {
  return { id: block.id, title: block.title, startAt: block.startAt, endAt: block.endAt, kind: block.kind, source: block.source };
}

function compactReminder(reminder) {
  return { key: String(reminder.dedupeKey || "").split(":").pop(), at: new Date(reminder.dueAtMs).toISOString(), text: reminder.text };
}

function compactHabits(result) {
  return {
    date: result?.date || "",
    items: (Array.isArray(result?.items) ? result.items : []).slice(0, MAX_HABITS).map((habit) => ({
      key: habit.key,
      purpose: habit.purpose || "",
      value: habit.value || "—",
      streak: Number.isFinite(habit.streak) ? habit.streak : 0,
    })),
  };
}

function compactPatterns(patterns) {
  return {
    peakHours: patterns.peak_hour?.top || [],
    driftHotspot: patterns.drift_hotspot || null,
    estimateRatio: patterns.overestimate_ratio ? {
      global: patterns.overestimate_ratio.globalRatio,
      byKeyword: patterns.overestimate_ratio.byKeyword || [],
    } : null,
  };
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { PlanningService, normalizeMinute };
