const { formatPlanInstant, formatPlanMinute, parsePlanClock, planWallTime } = require("./time-manager-service");

function buildPlanningWindow(input, review, now) {
  const floor = dayMinute(now, review, true);
  const start = Math.max(input.start, floor);
  const timer = activeTimerInterval(input, review, now);
  const entries = review.entries.map(({ block, task, range }, index) => ({
    index, title: review.previousBlocks[index].title, taskTitle: task?.title,
    taskId: block?.taskId, range,
    editable: Boolean(range && task && !task.completed_at && !task.deleted_at && !task.abandoned_at &&
      (!task.defer_until || task.defer_until <= input.date) &&
      range.start >= start && range.end <= input.end && timer?.taskId !== task.id),
  }));

  return { start, timer, entries };
}

function selectWindowTasks({ entries }, todos, limit) {
  if (entries.some(({ range }) => !range)) throw windowIssue("A saved block has an unreadable time. Correct the plan before rearranging it.");
  const editable = entries.filter(({ editable }) => editable);
  const selected = todos.length ? todos.map(({ title }) => {
    const key = titleKey(title);
    const matches = editable.filter((entry) => [entry.title, entry.taskTitle].some((text) => titleKey(text) === key));
    if (matches.length !== 1) throw windowIssue(`Choose a unique editable block for “${title}”.`);
    return matches[0];
  }) : editable;
  if (selected.length > limit || new Set(selected.map(({ index }) => index)).size !== selected.length) {
    throw windowIssue(`Select up to ${limit} distinct blocks by title.`);
  }
  return selected.map(({ index, title, taskId, range }, position) => ({
    task: position + 1, index, title, taskId, estimatedMinutes: range.end - range.start,
    currentStart: formatPlanMinute(range.start), currentEnd: formatPlanMinute(range.end),
  }));
}

function retainedWindowEntries({ entries }, tasks) {
  const selected = new Set(tasks.map(({ index }) => index));
  return entries.filter(({ index }) => !selected.has(index))
    .map(({ title, range }) => ({ title, start: range.start, end: range.end }));
}

function activeTimerInterval({ start, end }, review, now) {
  const active = review.active;
  if (!active) return null;
  const beganAt = Date.parse(active.start_at);
  const plannedEnd = beganAt + active.planned_minutes * 60_000 + (active.paused_seconds || 0) * 1000;
  const windowEnd = Date.parse(planWallTime(review.date, end, review.timeZone));
  const windowStart = Date.parse(planWallTime(review.date, start, review.timeZone));
  const unbounded = Boolean(active.paused_at || !active.planned_minutes || plannedEnd <= +now);
  const endsAt = unbounded ? Infinity : plannedEnd;
  if (!(beganAt < windowEnd && endsAt > windowStart)) return null;
  const title = review.entries.find(({ task }) => task?.id === active.task_id)?.task?.title || "Active timer";
  return {
    id: active.id, taskId: active.task_id, title, mode: active.mode, pausedAt: active.paused_at || null,
    start: Math.max(start, dayMinute(new Date(beganAt), review, false)),
    end: unbounded ? end : Math.min(end, dayMinute(new Date(endsAt), review, true)),
    unbounded,
  };
}

function dayMinute(instant, review, roundUp) {
  const timestamp = +instant;
  if (timestamp <= Date.parse(review.startAt)) return 0;
  if (timestamp >= Date.parse(review.endAt)) return 1440;
  const minute = parsePlanClock(formatPlanInstant(instant, review.timeZone, review.date));
  return minute + (roundUp && timestamp % 60_000 !== 0 ? 1 : 0);
}

function timerConflict(blocks, timer) {
  if (!timer) return null;
  const block = blocks.find(({ startMinute, endMinute }) => startMinute < timer.end && endMinute > timer.start);
  if (!block) return null;
  return { title: block.title, start: formatPlanMinute(block.startMinute), end: formatPlanMinute(block.endMinute),
    timerTitle: timer.title, timerStart: formatPlanMinute(timer.start),
    timerEnd: timer.unbounded ? null : formatPlanMinute(timer.end) };
}

function titleKey(value) {
  return typeof value === "string" ? value.trim().normalize("NFKC").toLowerCase() : "";
}

function windowIssue(message) {
  return Object.assign(new Error(message), { proposalInput: true });
}

module.exports = { buildPlanningWindow, retainedWindowEntries, selectWindowTasks, timerConflict };
