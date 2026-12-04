/**
 * Pure-JS recommender: no AI, no external deps.
 * Scores open tasks by deadline urgency, goal alignment, priority, window fit,
 * historical completion, and energy match.
 */

const { buildEnergyOverview } = require("./energy-overview");

/**
 * @param {object} options
 * @param {object} options.service   TimeManagerService instance
 * @param {Date}   [options.now]     Current time (defaults to new Date())
 * @param {number} [options.limit]   Max candidates to return (defaults to 5)
 * @returns {object} { now, freeWindowMinutes, nextFixedBlock, candidates }
 */
function recommend({ service, now = new Date(), limit = 5 } = {}) {
  const settings = service.getSettings();
  const pomoMinutes = settings.pomodoroMinutes || 25;

  const timeZone = service.resolveTimeZone();
  const localDate = formatLocalDate(now, timeZone);
  const currentHour = getLocalHour(now, timeZone);

  // 1. Find next fixed block to determine free window
  const rawBlocks = service.store.listFixedBlocksForDate(localDate);
  const todayBlocks = rawBlocks.filter((b) => !b.deleted_at);
  const upcoming = todayBlocks
    .filter((b) => new Date(b.start_at) > now)
    .sort((a, b) => new Date(a.start_at) - new Date(b.start_at));
  const nextBlock = upcoming[0] || null;
  // Default window: minutes from now until 23:00 local time (min 25, max 4h)
  const minutesUntilEndOfDay = Math.max(25, Math.min(4 * 60, (23 - currentHour) * 60));
  const freeWindowMinutes = nextBlock
    ? Math.max(0, Math.floor((new Date(nextBlock.start_at) - now) / 60000))
    : minutesUntilEndOfDay;

  // 2. Get open tasks (exclude deferred/parked tasks not yet due)
  const { tasks } = service.listTasks({ includeCompleted: false });
  const open = tasks.filter((t) => {
    if (t.hiddenAt || t.deletedAt || t.abandonedAt || t.childCount) return false;
    if (t.deferUntil && t.deferUntil > localDate) return false;
    return true;
  });

  // 3. Get patterns for energy data
  const energyOverview = buildEnergyOverview({ service, now, days: 14 });
  const peakHours = energyOverview.peakHours;
  const latestEnergy = energyOverview.latestEnergy;
  const latestEnergyAgeMs = latestEnergy ? now.getTime() - Date.parse(latestEnergy.recordedAt) : Infinity;
  const currentEnergy = latestEnergyAgeMs >= 0 && latestEnergyAgeMs <= 6 * 60 * 60 * 1000
    ? latestEnergy.level
    : "";
  const recoveryEnergy = currentEnergy ? "" : recoveryPacingToEnergy(energyOverview.recovery);
  const effectiveEnergy = currentEnergy || recoveryEnergy;

  // 4. Get active goals for alignment
  const activeGoals = service.store.getActiveGoals();

  // 5. Score each task
  const scored = open.map((task) => {
    const estimatedMinutes = task.estimatedMinutes || pomoMinutes;

    // Filter out tasks that won't fit in the window
    if (estimatedMinutes > freeWindowMinutes) {
      return null;
    }

    // deadlineUrgency
    let deadlineUrgency = 0.2;
    if (task.deadline) {
      const daysLeft = (new Date(task.deadline) - now) / (1000 * 60 * 60 * 24);
      deadlineUrgency = 1 - Math.max(0, Math.min(1, daysLeft / 14));
    }

    // goalAlignment
    const goalAlignment = computeGoalAlignment(task, activeGoals);

    // priorityNorm: priority is 0-3
    const priority = typeof task.priority === "number" ? task.priority : 1;
    const priorityNorm = priority / 3;

    // fitsWindowExact: already filtered → 1
    const fitsWindowExact = 1;

    // historicalCompletion: simplified for P1
    const historicalCompletion = 0.5;

    // energyMatch
    const isHighEnergy = peakHours.includes(currentHour);
    const defaultHighHours = [13, 14, 15];
    const isHighHour = isHighEnergy || defaultHighHours.includes(currentHour);
    const isLowHour = [21, 22, 23].includes(currentHour);
    let energyMatch = 0.5;
    const energyLevel = task.energyLevel || task.energy_level || "medium";
    if (effectiveEnergy) {
      const energyRank = { low: 0, medium: 1, high: 2 };
      const distance = Math.abs((energyRank[energyLevel] ?? 1) - (energyRank[effectiveEnergy] ?? 1));
      energyMatch = distance === 0 ? 1 : (distance === 1 ? 0.55 : 0.15);
    } else if (energyLevel === "high" && isHighHour) {
      energyMatch = 1;
    } else if (energyLevel === "low" && isLowHour) {
      energyMatch = 1;
    } else if (energyLevel === "medium" && !isHighHour && !isLowHour) {
      energyMatch = 0.8;
    }

    const score = 0.30 * deadlineUrgency
      + 0.20 * goalAlignment
      + 0.15 * priorityNorm
      + 0.15 * fitsWindowExact
      + 0.10 * historicalCompletion
      + 0.10 * energyMatch;

    const reasons = [];
    if (task.deadline) {
      reasons.push(`deadline ${String(task.deadline).slice(0, 10)}`);
    }
    if (goalAlignment > 0) {
      reasons.push("linked to active goal");
    }
    if (priority >= 2) {
      reasons.push("high priority");
    }
    if (isHighHour && energyLevel === "high") {
      reasons.push("peak energy hour");
    }
    if (currentEnergy && currentEnergy === energyLevel) {
      reasons.push(`matches reported ${currentEnergy} energy`);
    } else if (recoveryEnergy && recoveryEnergy === energyLevel) {
      reasons.push(`fits ${energyOverview.recovery.pacing} recovery pacing`);
    }

    return {
      taskId: task.id,
      title: task.title,
      estimatedMinutes,
      fitsWindow: true,
      score: Math.round(score * 100) / 100,
      reasons,
    };
  }).filter(Boolean);

  scored.sort((a, b) => b.score - a.score);

  let note = "";
  if (scored.length === 0) {
    if (open.length === 0) {
      note = "No open tasks.";
    } else {
      const smallest = open.reduce(
        (min, t) => Math.min(min, t.estimatedMinutes || pomoMinutes),
        Infinity,
      );
      note = `${open.length} open task(s), but smallest (${smallest}min) exceeds window (${freeWindowMinutes}min).`;
    }
  }

  return {
    now: now.toISOString(),
    freeWindowMinutes,
    nextFixedBlock: nextBlock
      ? {
          title: nextBlock.title,
          startAt: nextBlock.start_at,
          minutesUntil: Math.max(0, Math.floor((new Date(nextBlock.start_at) - now) / 60000)),
        }
      : null,
    currentEnergy: currentEnergy || null,
    currentEnergySource: currentEnergy ? "subjective" : recoveryEnergy ? "recovery" : null,
    recovery: energyOverview.recovery,
    candidates: scored.slice(0, limit),
    note,
  };
}

function recoveryPacingToEnergy(recovery) {
  if (!recovery || !["current", "fallback"].includes(recovery.status)) return "";
  if (recovery.pacing === "lower") return "low";
  if (recovery.pacing === "moderate") return "medium";
  return "";
}

function computeGoalAlignment(task, activeGoals) {
  if (!activeGoals || activeGoals.length === 0) {
    return 0;
  }

  // Direct goal_ref match
  if (task.goalRef || task.goal_ref) {
    const ref = task.goalRef || task.goal_ref;
    const matched = activeGoals.some((g) => g.id === ref || g.markdown_path + "#" + g.heading === ref);
    if (matched) {
      return 1;
    }
  }

  // Keyword overlap with active monthly goals
  const monthlyGoals = activeGoals.filter((g) => g.level === "monthly");
  if (monthlyGoals.length === 0) {
    return 0;
  }

  const taskWords = extractWords(task.title);
  for (const goal of monthlyGoals) {
    const goalWords = extractWords(goal.title || goal.heading || "");
    if (taskWords.some((w) => goalWords.includes(w) && w.length >= 4)) {
      return 0.5;
    }
  }

  return 0;
}

function extractWords(text) {
  if (!text || typeof text !== "string") {
    return [];
  }
  return text.toLowerCase().split(/\W+/).filter((w) => w.length >= 3);
}

function formatLocalDate(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function getLocalHour(date, timeZone) {
  const hourStr = new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZone || "America/New_York",
    hour: "2-digit",
    hour12: false,
  }).format(date);
  const n = Number.parseInt(hourStr, 10);
  return Number.isFinite(n) ? n % 24 : date.getHours();
}

module.exports = { recommend };
