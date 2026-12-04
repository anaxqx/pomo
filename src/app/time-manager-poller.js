const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { resolveChannelAccount } = require("../adapters/channel/resolve-account");
const { SessionStore } = require("../adapters/runtime/codex/session-store");
const { CheckinConfigStore, resolveDefaultCheckinRange } = require("../core/checkin-config-store");
const { resolvePreferredSenderId, resolvePreferredWorkspaceRoot } = require("../core/default-targets");
const { SystemMessageQueueStore } = require("../core/system-message-queue-store");
const { ProactiveContactStore } = require("../core/proactive-contact-store");
const { QuickActionStore } = require("../core/quick-action-store");
const { NudgePool } = require("../core/nudge-pool");
const { encodeQuickActionId } = require("./quick-action-handler");
const { TimeManagerService } = require("../services/time-manager-service");
const { DeviceObserverService } = require("../services/device-observer-service");
const { isWithinQuietHours } = require("./system-checkin-poller");

// Must match presence-estimator DEFAULTS.audioDensityWindowMinutes.
const DENSITY_WINDOW_MINUTES = 30;

const DEFAULT_RULES = {
  pollIntervalSeconds: 60,
  cooldownMinutes: 30,
  breakOverdueMinutes: 3,
  driftOverdueMinutes: 10,
  adminOverdueMinutes: 30,
  idleWithTasksMinutes: 30,
  taskOverEstimateMinutes: 5,
  // Presence with no recorded session. 0 disables this reminder.
  untrackedPresenceMinutes: 30,
  // Escalated (interrupt-tier) repeats run on a tighter clock than ambient
  // "you came to mind" pacing. 0 keeps the global floor for everything.
  escalatedMinIntervalMinutes: 15,
  // Quiet window after tracked work ends. Someone who just logged a pomodoro is
  // on a break, not drifting, and being told "you have no timer" the second the
  // timer stops punishes exactly the behavior the rule exists to encourage.
  mediaGraceAfterTrackedMinutes: 20,
  // Tiering: how far over estimate counts as "interrupt" rather than "light".
  interruptOverEstimateMinutes: 25,
  // Late-night window (local time) where over-estimate work becomes a "wrapup" nudge.
  lateNightStartHour: 22,
  lateNightEndHour: 5,
  timeZone: "",
};

async function runTimeManagerPoller(config, { channelAdapter = null } = {}) {
  const account = resolveChannelAccount(config);
  const queue = new SystemMessageQueueStore({ filePath: config.systemMessageQueueFile });
  const quickActionStore = new QuickActionStore({ filePath: config.quickActionsFile });
  const nudgePool = new NudgePool({ filePath: config.nudgePoolFile });
  const proactiveContactStore = new ProactiveContactStore({
    filePath: config.proactiveContactFile,
    maxUnanswered: config.proactiveMaxUnanswered,
    minIntervalMinutes: config.proactiveMinIntervalMinutes,
  });
  const checkinConfigStore = new CheckinConfigStore({ filePath: config.checkinConfigFile });
  const sessionStore = new SessionStore({ filePath: config.sessionsFile });
  const service = new TimeManagerService({ config });
  // Presence rules stay optional: without the observer the poller behaves
  // exactly as it did before.
  const observer = config.startWithObserverServer ? new DeviceObserverService({ config }) : null;
  let target = resolvePollerTarget({ config, account, sessionStore });
  // Keep legacy state for backward compat, but DB-based cooldown is primary
  const state = new TimeManagerPollerState({ filePath: config.timeManagerPollerStateFile });
  const rules = resolveRules(config);

  console.log(`[cyberboss] time manager poller ready user=${target.senderId || "(unbound — waiting for first chat message)"} workspace=${target.workspaceRoot}`);
  console.log(`[cyberboss] time manager poll interval ${rules.pollIntervalSeconds}s`);

  while (true) {
    await sleep(rules.pollIntervalSeconds * 1000);

    const now = new Date();
    const checkinConfig = checkinConfigStore.getConfig(resolveDefaultCheckinRange());
    const timeZone = normalizeText(config?.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
    if (isWithinQuietHours(now, checkinConfig, timeZone)) {
      continue;
    }

    if (queue.hasPendingForAccount(account.accountId)) {
      console.log("[cyberboss] time manager poll skipped: pending system message still in queue");
      continue;
    }

    const context = collectTimeManagerContext(service, now, observer);
    const candidates = evaluateTimeManagerRules(context, rules, now);
    const trigger = candidates.find((candidate) => {
      const cooldownKey = `rule:${candidate.key}`;
      return !isRuleSuppressedForLocalDay(service, candidate.key, now, rules.timeZone)
        && !service.store.isAgentEventCoolingDown(cooldownKey, now.toISOString(), rules.cooldownMinutes);
    });
    if (!trigger) {
      continue;
    }

    if (!target.senderId) {
      // Re-resolve: on a fresh channel the chat binds on the first inbound message.
      target = resolvePollerTarget({ config, account, sessionStore });
      if (!target.senderId) {
        continue;
      }
      console.log(`[cyberboss] time manager poller bound user=${target.senderId}`);
    }

    const proactiveKind = `time_manager:${trigger.key}`;
    if (!proactiveContactStore.canSendProactive({
      accountId: account.accountId,
      senderId: target.senderId,
      kind: proactiveKind,
      // A rule that already escalated is no longer an ambient nudge.
      minIntervalMinutesOverride: trigger.tier === "interrupt"
        ? rules.escalatedMinIntervalMinutes
        : 0,
    })) {
      console.log(`[cyberboss] time manager trigger skipped rule=${trigger.key}: proactive retry limit or minimum interval`);
      continue;
    }

    const cooldownKey = `rule:${trigger.key}`;
    const eventId = crypto.randomUUID();

    // Write to agent_events (new DB-based state)
    try {
      service.store.insertAgentEvent({
        id: eventId,
        kind: `rule:${trigger.key}`,
        cooldownKey,
        payloadJson: JSON.stringify(trigger),
        triggeredAt: now.toISOString(),
        createdAt: now.toISOString(),
      });
    } catch (insertError) {
      console.error("[cyberboss] time manager failed to insert agent_event:", insertError);
    }

    // Preferred path: deterministic quick-action message with tap buttons,
    // sent directly on the channel with zero agent/token cost. The agent only
    // gets involved if the user taps "talk"/"plan" or replies with text.
    let deliveredVia = "";
    const quickActionsEnabled = config.timeManagerQuickActions !== false
      && typeof channelAdapter?.supportsQuickActions === "function"
      && channelAdapter.supportsQuickActions();
    if (quickActionsEnabled) {
      try {
        const nudge = buildQuickActionNudge({ trigger, context, nudgePool });
        const nudgeId = quickActionStore.register({
          ruleKey: trigger.key,
          cooldownKey,
          tier: trigger.tier,
          taskId: context?.status?.active?.taskId || "",
          sessionId: context?.status?.active?.id || "",
          reason: trigger.reason,
        }, now);
        await channelAdapter.sendQuickActions({
          userId: target.senderId,
          text: nudge.text,
          actions: nudge.actions.map((action) => ({
            id: encodeQuickActionId(action.verb, nudgeId),
            label: action.label,
          })),
        });
        deliveredVia = "quick_actions";
      } catch (error) {
        console.error(`[cyberboss] quick-action nudge failed, falling back to agent path: ${error.message}`);
      }
    }

    // Fallback (weixin, quick actions disabled, or send failure): enqueue the
    // trigger for the agent as before.
    if (!deliveredVia) {
      const queued = queue.enqueue({
        id: crypto.randomUUID(),
        accountId: account.accountId,
        senderId: target.senderId,
        workspaceRoot: target.workspaceRoot,
        text: buildTimeManagerTriggerMessage({ trigger, context, config, now }),
        createdAt: now.toISOString(),
      });
      deliveredVia = `queue:${queued.id}`;
    }

    proactiveContactStore.recordProactiveMessage({
      accountId: account.accountId,
      senderId: target.senderId,
      kind: proactiveKind,
      context: trigger.reason,
      at: now.toISOString(),
      // An escalated repeat is no longer ambient; the pet may catch the eye
      // for it (D63). Ambient nudges stay quiet.
      alert: trigger.tier === "interrupt",
    });

    // Mark delivered immediately since we delivered/enqueued directly
    try {
      service.store.markAgentEventDelivered(eventId, now.toISOString());
    } catch {}

    // Keep legacy state in sync for backward compat
    state.markTriggered(trigger.key, now);
    console.log(`[cyberboss] time manager trigger rule=${trigger.key} via=${deliveredVia}`);
  }
}

function collectTimeManagerContext(service, now = new Date(), observer = null) {
  const today = service.getTodayTimeline();
  const tasks = service.listTasks({ includeCompleted: true }).tasks;
  const status = service.getStatus();
  const fixedBlocks = service.listFixedBlocks({ date: today.date });
  return {
    now,
    status,
    today,
    tasks,
    fixedBlocks,
    // Absent when the observer is disabled; every presence rule must treat a
    // missing summary as "no evidence" rather than as a negative reading.
    presence: observer ? safePresenceSummary(observer, status) : null,
    untrackedNudgesToday: countUntrackedNudgesToday(service, now, configTimeZone(service)),
    untrackedMinutes: minutesSinceTrackedWork(today, status, now),
  };
}

/**
 * Minutes since any tracked session last covered the clock. Infinity when
 * nothing has been tracked today, which is the "nothing recorded at all" case
 * the rule is actually for.
 */
function minutesSinceTrackedWork(today, status, now) {
  if (status?.active) {
    return 0;
  }
  const sessions = Array.isArray(today?.actual) ? today.actual : [];
  let latestEnd = 0;
  for (const session of sessions) {
    if (session?.deletedAt) {
      continue;
    }
    const end = Date.parse(String(session?.endAt || ""));
    if (Number.isFinite(end) && end > latestEnd) {
      latestEnd = end;
    }
  }
  if (!latestEnd) {
    return Infinity;
  }
  return Math.max(0, (now.getTime() - latestEnd) / 60000);
}

function countUntrackedNudgesToday(service, now, timeZone = "") {
  try {
    const localDate = formatLocalDate(now, timeZone);
    return service.store.listRecentAgentEvents(500).filter((event) => {
      return event?.cooldown_key === "rule:untracked_presence"
        && formatLocalDate(new Date(event.triggered_at), timeZone) === localDate;
    }).length;
  } catch {
    return 0;
  }
}

function isRuleSuppressedForLocalDay(service, ruleKey, now, timeZone = "") {
  try {
    const key = `dismiss:rule:${ruleKey}:${formatLocalDate(now, timeZone)}`;
    return service.store.countAgentEventsSince(key, "1970-01-01T00:00:00.000Z") > 0;
  } catch {
    return false;
  }
}

function configTimeZone(service) {
  return normalizeText(service?.config?.timeZone);
}

function safePresenceSummary(observer, timerStatus) {
  try {
    return observer.buildAgentSummary({ timerStatus });
  } catch (error) {
    console.error(`[cyberboss] presence summary unavailable: ${error.message}`);
    return null;
  }
}

function evaluateTimeManagerRules(context, rules = DEFAULT_RULES, now = new Date()) {
  const resolvedRules = { ...DEFAULT_RULES, ...(rules || {}) };
  const status = context?.status || {};
  const tasks = Array.isArray(context?.tasks) ? context.tasks : [];
  const today = context?.today || {};
  const fixedBlocks = Array.isArray(context?.fixedBlocks) ? context.fixedBlocks : [];
  const active = status.active || null;
  // Parked tasks (defer_until in the future) are invisible to lanes and the
  // recommender, so they must not arm nudges either — same filter as recommender.
  const localDate = formatLocalDate(now, resolvedRules.timeZone);
  const openTasks = tasks.filter((task) => !task.completedAt && !task.hiddenAt && !task.deletedAt
    && !task.childCount
    && !(task.deferUntil && task.deferUntil > localDate));
  const planWindow = resolvePlanWindow(today, now, resolvedRules.timeZone);
  const candidates = [];

  const upcomingFixedBlock = fixedBlocks.find((block) => {
    const startMs = Date.parse(block?.startAt || "");
    const minutesUntil = (startMs - now.getTime()) / 60_000;
    return Number.isFinite(minutesUntil) && minutesUntil >= -10 && minutesUntil <= 15;
  });
  if (upcomingFixedBlock) {
    const minutesUntil = Math.round((Date.parse(upcomingFixedBlock.startAt) - now.getTime()) / 60_000);
    candidates.push({
      key: `fixed_block_due:${upcomingFixedBlock.id}`,
      severity: "nudge",
      tier: "interrupt",
      reason: minutesUntil > 0
        ? `Fixed block "${upcomingFixedBlock.title}" starts in about ${minutesUntil} minutes.`
        : `Fixed block "${upcomingFixedBlock.title}" has started and still needs acknowledgment.`,
    });
  }

  const localPlanningHour = localHour(now, resolvedRules.timeZone);
  if (!today.plan && (openTasks.length || fixedBlocks.length) && localPlanningHour >= 9 && localPlanningHour < 14) {
    candidates.push({
      key: `missing_daily_plan:${today.date || "today"}`,
      severity: "nudge",
      tier: "interrupt",
      reason: `Today has ${openTasks.length} open task(s) and ${fixedBlocks.length} fixed block(s), but no daily plan has been set. Offer to plan the day together and ask for the smallest decision needed to start.`,
    });
  }

  if (active) {
    if (active.pausedAt) {
      return candidates;
    }
    const elapsedSeconds = normalizeNonNegativeNumber(active.elapsedSeconds, secondsBetween(active.startAt, now));
    const plannedSeconds = normalizeNonNegativeNumber(active.plannedMinutes, 0) * 60;

    const lateNight = isLateNight(now, resolvedRules.timeZone, resolvedRules.lateNightStartHour, resolvedRules.lateNightEndHour);

    if ((active.mode === "short_break" || active.mode === "long_break")
      && plannedSeconds > 0
      && elapsedSeconds >= plannedSeconds + resolvedRules.breakOverdueMinutes * 60) {
      candidates.push({
        key: "break_overdue",
        severity: "nudge",
        tier: "light",
        reason: `${labelMode(active.mode)} has run ${formatMinutes(elapsedSeconds / 60)}, beyond the planned ${active.plannedMinutes}m break.`,
      });
    }

    if (active.mode === "drift" && elapsedSeconds >= resolvedRules.driftOverdueMinutes * 60) {
      candidates.push({
        key: "drift_overdue",
        severity: "nudge",
        tier: "interrupt",
        reason: `Drift has been active for ${formatMinutes(elapsedSeconds / 60)}.`,
      });
    }

    if (active.mode === "admin" && elapsedSeconds >= resolvedRules.adminOverdueMinutes * 60) {
      candidates.push({
        key: "admin_overdue",
        severity: "nudge",
        tier: "light",
        reason: `Admin/overhead time has been active for ${formatMinutes(elapsedSeconds / 60)}.`,
      });
    }

    if (active.task) {
      const completedSeconds = normalizeNonNegativeNumber(active.task.completedSeconds, 0);
      const activeTaskSeconds = active.taskId === active.task.id ? elapsedSeconds : 0;
      const projectedMinutes = Math.round((completedSeconds + activeTaskSeconds) / 60);
      const estimateMinutes = normalizeNonNegativeNumber(active.task.estimatedMinutes, 0);
      if (estimateMinutes > 0 && projectedMinutes >= estimateMinutes + resolvedRules.taskOverEstimateMinutes) {
        const overByMinutes = projectedMinutes - estimateMinutes;
        // A five-minute estimate miss is calibration data, not a useful chat
        // interruption. Keep the early threshold only for late-night wrapup;
        // during the day, speak only when the overrun reaches interrupt tier.
        if (lateNight || overByMinutes >= resolvedRules.interruptOverEstimateMinutes) {
          const tier = lateNight ? "wrapup" : "interrupt";
          candidates.push({
            key: `task_over_estimate:${active.task.id}`,
            severity: "nudge",
            tier,
            reason: `「${active.task.title}」已比预估多用 ${formatMinutes(overByMinutes)}（约 ${projectedMinutes}m / 预估 ${estimateMinutes}m）。`,
          });
        }
      }
    }
  } else if (openTasks.length) {
    // "Get started" pressure has no place in the late-night window — a task
    // that surfaced at midnight can wait for morning.
    const idleLateNight = isLateNight(now, resolvedRules.timeZone, resolvedRules.lateNightStartHour, resolvedRules.lateNightEndHour);
    // An accepted plan can reserve time for fixed blocks, breaks, or a future
    // focus block. When planned work is current (or the plan has ended), count
    // idle time only from that boundary rather than from task creation time.
    if (planWindow.suppressIdle) {
      return candidates;
    }
    const recentActivity = latestActivityTime(today.actual, openTasks, now);
    const idleSince = planWindow.idleFloorMs > recentActivity.getTime()
      ? new Date(planWindow.idleFloorMs)
      : recentActivity;
    const idleSeconds = secondsBetween(idleSince, now);
    if (!idleLateNight && idleSeconds >= resolvedRules.idleWithTasksMinutes * 60) {
      candidates.push({
        key: "idle_with_open_tasks",
        severity: "nudge",
        tier: "interrupt",
        reason: `No timer is active, with ${openTasks.length} open task(s), for about ${formatMinutes(idleSeconds / 60)}.`,
      });
    }
  }

  // Media running with no timer at all. Deliberately outside the openTasks
  // gate: an empty task list is exactly when unlogged hours disappear, and
  // gating it behind having tasks is what made this rule silent on the day it
  // shipped. It says only what the data supports — audio has been playing this
  // long and nothing is being tracked — and cannot tell a lecture from a show,
  // so the wording asks rather than accuses and one tap says "this is work".
  if (!active) {
    const presence = context?.presence || null;
    const untrackedMinutes = normalizeNonNegativeNumber(context?.untrackedMinutes, Infinity);
    const graceMinutes = resolvedRules.mediaGraceAfterTrackedMinutes;
    const threshold = resolvedRules.untrackedPresenceMinutes;
    // How much of the last hour the user was at the machine. Robust to the
    // normal pauses of reading, unlike continuous-activity.
    const presentMinutes = normalizeNonNegativeNumber(presence?.present_minutes_recent, 0);
    const untrackedPresentMinutes = Number.isFinite(untrackedMinutes)
      ? Math.min(presentMinutes, untrackedMinutes)
      : presentMinutes;
    // Audio describes presence and cannot distinguish work from other activity.
    const audioMinutes = Math.min(
      normalizeNonNegativeNumber(presence?.sustained_audio_minutes, 0),
      untrackedMinutes
    );
    const audioDensity = untrackedMinutes >= DENSITY_WINDOW_MINUTES
      ? normalizeNonNegativeNumber(presence?.audio_density_percent, 0)
      : 0;
    const withMedia = audioMinutes > 0 || audioDensity >= 40;

    if (threshold > 0
      && presence
      && presence.presence?.value === "active"
      && untrackedMinutes >= Math.max(threshold, graceMinutes)
      && untrackedPresentMinutes >= threshold) {
      const priorToday = normalizeNonNegativeNumber(context?.untrackedNudgesToday, 0);
      const tier = priorToday >= 2 ? "interrupt" : "light";
      const spent = `你在电脑前差不多 ${formatMinutes(untrackedPresentMinutes)} 了，这段时间没有任何计时记录`;
      candidates.push({
        key: "untracked_presence",
        severity: "nudge",
        tier,
        repeatCount: priorToday,
        withMedia,
        reason: withMedia
          ? `${spent}，其中有音频在放。`
          : `${spent}。`,
      });
    }
  }

  return candidates;
}

function buildTimeManagerTriggerMessage({ trigger, context, config, now = new Date() }) {
  const active = context?.status?.active || null;
  const timeZone = normalizeText(config?.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const localDate = formatLocalDate(now, timeZone);
  const openTasks = (context?.tasks || []).filter((task) => !task.completedAt && !task.hiddenAt
    && !task.deletedAt && !task.childCount && !(task.deferUntil && task.deferUntil > localDate));
  const today = context?.today || {};
  const completedPomos = (today.actual || []).filter((event) => event.endAt && event.mode === "pomo").length;
  const loggedMinutes = Math.round((today.actual || []).reduce((total, event) => {
    return total + normalizeNonNegativeNumber(event.actualSeconds, 0);
  }, 0) / 60);
  const nowText = now.toLocaleString("en-US", {
    timeZone,
    hour12: false,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const activityLine = active
    ? `Current timer: ${active.mode}${active.task ? ` on "${active.task.title}"` : ""}, elapsed ${formatMinutes((active.elapsedSeconds || 0) / 60)}, planned ${active.plannedMinutes || 0}m.`
    : "Current timer: idle.";
  const taskLines = openTasks.slice(0, 6).map((task) => {
    const project = task.project?.name ? ` [${task.project.name}]` : "";
    return `- ${task.title}${project}: ${task.completedPomos}/${task.estimatedPomos} pomos, ${task.completedMinutes}/${task.estimatedMinutes}m`;
  });

  const tier = normalizeText(trigger.tier) || "interrupt";
  const tierInstruction = tier === "light"
    ? "Tier: LIGHT. The user just slipped past an estimate but is still working normally. Send at most one restrained, one-line heads-up; do not ask for a reply and do not interrupt the flow. Staying silent is also fine."
    : tier === "wrapup"
      ? "Tier: WRAPUP. It is late at night and a task is running over. Gently help the user wind down — suggest saving progress, parking the rest for tomorrow, and getting rest."
      : "Tier: INTERRUPT. This warrants a direct check-in. Ask what the user is doing, whether the task drifted, or whether they should switch/stop.";

  return [
    "Time-management rule triggered. Decide whether to nudge the user, ask what they are doing, or stay silent if the context is benign.",
    tierInstruction,
    `Rule: ${trigger.key}`,
    `Reason: ${trigger.reason}`,
    `Current time: ${nowText} (${timeZone})`,
    activityLine,
    `Today: ${completedPomos} completed pomos, ${loggedMinutes} logged minutes.`,
    openTasks.length ? `Open tasks:\n${taskLines.join("\n")}` : "Open tasks: none.",
    "Query tools.mcp__cyberboss_tools__cyberboss_call through functions.exec with op now, task.list, or today only if needed.",
  ].join("\n");
}

// Deterministic user-facing nudge templates with tap buttons, per rule/tier.
// Verbs are resolved by src/app/quick-action-handler.js. Light-tier nudges
// carry no buttons: one restrained line, no reply expected.
function buildQuickActionNudge({ trigger, context, nudgePool = null }) {
  const tier = normalizeText(trigger?.tier) || "interrupt";
  const baseRule = normalizeText(trigger?.key).split(":")[0];
  const reason = normalizeText(trigger?.reason);
  const taskTitle = resolveNudgeSubject(trigger, context);

  const nudge = buildBuiltinQuickActionNudge({ tier, baseRule, reason, taskTitle });
  // Agent-authored variant (weekly-refreshed pool) replaces only the text;
  // buttons stay deterministic. Empty pick keeps the built-in template.
  const pooledText = nudgePool?.pick?.({
    rule: baseRule,
    tier,
    slots: { reason, task: taskTitle },
  }) || "";
  if (pooledText) {
    return { ...nudge, text: pooledText };
  }
  return nudge;
}

function resolveNudgeSubject(trigger, context) {
  const activeTitle = normalizeText(context?.status?.active?.task?.title);
  if (activeTitle) {
    return activeTitle;
  }
  const key = normalizeText(trigger?.key);
  if (key.startsWith("fixed_block_due:")) {
    const id = key.slice("fixed_block_due:".length);
    const block = (context?.fixedBlocks || []).find((item) => item?.id === id);
    if (normalizeText(block?.title)) {
      return normalizeText(block.title);
    }
  }
  const now = context?.now instanceof Date ? context.now : new Date();
  const planWindow = resolvePlanWindow(context?.today || {}, now, "");
  if (normalizeText(planWindow.current?.block?.title)) {
    return normalizeText(planWindow.current.block.title);
  }
  const localDate = normalizeText(context?.today?.date) || formatLocalDate(now, "");
  const firstOpen = (context?.tasks || []).find((task) => !task?.completedAt
    && !task?.hiddenAt
    && !task?.deletedAt
    && !task?.childCount
    && !(task?.deferUntil && task.deferUntil > localDate));
  return normalizeText(firstOpen?.title);
}

function resolvePlanWindow(today, now, timeZone) {
  const blocks = Array.isArray(today?.plan?.plan?.blocks)
    ? today.plan.plan.blocks
    : (Array.isArray(today?.plan?.blocks) ? today.plan.blocks : []);
  if (!blocks.length) {
    return { suppressIdle: false, idleFloorMs: 0, current: null, next: null };
  }
  const nowMs = now.getTime();
  const nowMinute = localMinuteOfDay(now, timeZone);
  const ranges = blocks.map((block) => {
    let startMs = Date.parse(block?.startAt || block?.start_at || "");
    let endMs = Date.parse(block?.endAt || block?.end_at || "");
    if (!Number.isFinite(startMs) && Number.isFinite(Number(block?.startMinute))) {
      startMs = nowMs + (Number(block.startMinute) - nowMinute) * 60_000;
    }
    if (!Number.isFinite(endMs) && Number.isFinite(Number(block?.endMinute))) {
      endMs = nowMs + (Number(block.endMinute) - nowMinute) * 60_000;
    }
    return { block, startMs, endMs };
  }).filter((range) => Number.isFinite(range.startMs) && Number.isFinite(range.endMs) && range.endMs > range.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  if (!ranges.length) {
    return { suppressIdle: false, idleFloorMs: 0, current: null, next: null };
  }
  const current = ranges.find((range) => range.startMs <= nowMs && nowMs < range.endMs) || null;
  const next = ranges.find((range) => range.startMs > nowMs) || null;
  const focusKinds = new Set(["focus", "deep_work", "work", "study", "pomo"]);
  const currentIsFocus = Boolean(current && (current.block?.taskId || focusKinds.has(normalizeText(current.block?.kind))));
  if (current && !currentIsFocus) {
    return { suppressIdle: true, idleFloorMs: current.startMs, current, next };
  }
  if (!current && next) {
    return { suppressIdle: true, idleFloorMs: next.startMs, current, next };
  }
  const lastEndMs = ranges.reduce((latest, range) => Math.max(latest, range.endMs), 0);
  return {
    suppressIdle: false,
    idleFloorMs: currentIsFocus ? current.startMs : lastEndMs,
    current,
    next,
  };
}

function buildBuiltinQuickActionNudge({ tier, baseRule, reason, taskTitle }) {

  if (baseRule === "task_over_estimate") {
    if (tier === "wrapup") {
      return {
        text: `🌙 很晚了，「${taskTitle}」还在进行。\n${reason}\n要收尾了吗？保存进度，剩下的明天继续。`,
        actions: [
          { verb: "stop", label: "🛑 收尾休息" },
          { verb: "keep", label: "▶️ 再做一会" },
          { verb: "talk", label: "💬 聊聊" },
        ],
      };
    }
    if (tier === "interrupt") {
      return {
        text: `⏱️ ${reason}\n现在情况如何？`,
        actions: [
          { verb: "keep", label: "▶️ 继续这个任务" },
          { verb: "done", label: "✅ 其实完成了" },
          { verb: "switch", label: "🔁 换个任务" },
          { verb: "stop", label: "⏹ 先停下" },
          { verb: "snooze", label: "😴 稍后再问" },
          { verb: "talk", label: "💬 聊聊" },
        ],
      };
    }
    return { text: `⏱️ ${reason}\n继续就好，这条不用回。`, actions: [] };
  }

  if (baseRule === "untracked_presence") {
    if (tier === "interrupt") {
      return {
        text: `⏳ ${reason}\n今天这已经是第三次了。我不打算装作没看见 —— 在干什么都行，告诉我一声，或者直接说今天就这样，含糊过去不行。`,
        actions: [
          { verb: "switch", label: "▶️ 开个计时" },
          { verb: "keep", label: "📚 在工作，别记" },
          { verb: "dismiss_day", label: "🙋 今天就这样了" },
          { verb: "talk", label: "💬 聊聊" },
        ],
      };
    }
    return {
      text: `⏳ ${reason}\n在干什么？开个计时也行，跟我说一声也行 —— 我不知道你在做什么的时候，这段时间就等于没发生过。`,
      actions: [
        { verb: "switch", label: "▶️ 开个计时" },
        { verb: "keep", label: "📚 在工作，别记" },
        { verb: "snooze", label: "😌 在休息，别问" },
        { verb: "talk", label: "💬 聊聊" },
      ],
    };
  }

  if (baseRule === "idle_with_open_tasks") {
    return {
      text: `😴 ${reason}\n要开始一个吗？`,
      actions: [
        { verb: "switch", label: "▶️ 选个任务开始" },
        { verb: "snooze", label: "😴 稍后" },
        { verb: "talk", label: "💬 聊聊" },
      ],
    };
  }

  if (baseRule === "fixed_block_due") {
    return {
      text: `📅 ${reason}`,
      actions: [
        { verb: "keep", label: "✅ 知道了" },
        { verb: "talk", label: "💬 聊聊" },
      ],
    };
  }

  if (baseRule === "missing_daily_plan") {
    return {
      text: "🌅 今天还没定计划。要一起排一下吗？只需要几分钟。",
      actions: [
        { verb: "plan", label: "📋 一起规划" },
        { verb: "snooze", label: "😴 稍后" },
      ],
    };
  }

  if (baseRule === "drift_overdue") {
    return {
      text: `🌀 ${reason}\n在做什么？`,
      actions: [
        { verb: "switch", label: "▶️ 开始一个任务" },
        { verb: "stop", label: "⏹ 结束 drift" },
        { verb: "snooze", label: "😴 稍后" },
        { verb: "talk", label: "💬 聊聊" },
      ],
    };
  }

  // break_overdue / admin_overdue and anything new: light = plain line,
  // otherwise a generic ack row.
  if (tier === "light") {
    return { text: `⏱️ ${reason}`, actions: [] };
  }
  return {
    text: `⏱️ ${reason}`,
    actions: [
      { verb: "keep", label: "✅ 知道了" },
      { verb: "snooze", label: "😴 稍后" },
      { verb: "talk", label: "💬 聊聊" },
    ],
  };
}

class TimeManagerPollerState {
  constructor({ filePath }) {
    this.filePath = filePath;
    this.state = { lastTriggeredAtByKey: {} };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.state = {
        lastTriggeredAtByKey: parsed?.lastTriggeredAtByKey && typeof parsed.lastTriggeredAtByKey === "object"
          ? parsed.lastTriggeredAtByKey
          : {},
      };
    } catch {
      this.state = { lastTriggeredAtByKey: {} };
    }
  }

  save() {
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2));
  }

  isCoolingDown(key, now = new Date(), cooldownMinutes = DEFAULT_RULES.cooldownMinutes) {
    this.load();
    const previous = Date.parse(this.state.lastTriggeredAtByKey[normalizeText(key)] || "");
    if (!Number.isFinite(previous)) {
      return false;
    }
    return now.getTime() - previous < cooldownMinutes * 60 * 1000;
  }

  markTriggered(key, now = new Date()) {
    this.load();
    this.state.lastTriggeredAtByKey[normalizeText(key)] = now.toISOString();
    this.save();
  }
}

function resolvePollerTarget({ config, account, sessionStore }) {
  const senderId = resolvePreferredSenderId({
    config,
    accountId: account.accountId,
    explicitUser: process.env.CYBERBOSS_TIME_MANAGER_USER_ID || "",
    sessionStore,
  });
  const workspaceRoot = resolvePreferredWorkspaceRoot({
    config,
    accountId: account.accountId,
    senderId,
    explicitWorkspace: process.env.CYBERBOSS_TIME_MANAGER_WORKSPACE || "",
    sessionStore,
  });

  if (!workspaceRoot) {
    throw new Error("Cannot determine the workspace for the time manager poller. Set CYBERBOSS_WORKSPACE_ROOT first.");
  }

  // senderId may be empty on a fresh channel — the poll loop re-resolves it
  // once the user's first message binds the chat.
  return { senderId, workspaceRoot };
}

function resolveRules(config = {}) {
  return {
    pollIntervalSeconds: normalizePositiveNumber(config.timeManagerPollIntervalSeconds, DEFAULT_RULES.pollIntervalSeconds),
    cooldownMinutes: normalizePositiveNumber(config.timeManagerNudgeCooldownMinutes, DEFAULT_RULES.cooldownMinutes),
    breakOverdueMinutes: normalizePositiveNumber(config.timeManagerBreakOverdueMinutes, DEFAULT_RULES.breakOverdueMinutes),
    driftOverdueMinutes: normalizePositiveNumber(config.timeManagerDriftOverdueMinutes, DEFAULT_RULES.driftOverdueMinutes),
    adminOverdueMinutes: normalizePositiveNumber(config.timeManagerAdminOverdueMinutes, DEFAULT_RULES.adminOverdueMinutes),
    idleWithTasksMinutes: normalizePositiveNumber(config.timeManagerIdleWithTasksMinutes, DEFAULT_RULES.idleWithTasksMinutes),
    untrackedPresenceMinutes: normalizeNonNegativeNumber(config.timeManagerUntrackedPresenceMinutes, DEFAULT_RULES.untrackedPresenceMinutes),
    escalatedMinIntervalMinutes: normalizeNonNegativeNumber(config.timeManagerEscalatedMinIntervalMinutes, DEFAULT_RULES.escalatedMinIntervalMinutes),
    mediaGraceAfterTrackedMinutes: normalizeNonNegativeNumber(config.timeManagerMediaGraceAfterTrackedMinutes, DEFAULT_RULES.mediaGraceAfterTrackedMinutes),
    taskOverEstimateMinutes: normalizePositiveNumber(config.timeManagerTaskOverEstimateMinutes, DEFAULT_RULES.taskOverEstimateMinutes),
    interruptOverEstimateMinutes: normalizePositiveNumber(config.timeManagerInterruptOverEstimateMinutes, DEFAULT_RULES.interruptOverEstimateMinutes),
    lateNightStartHour: normalizeHour(config.timeManagerLateNightStartHour, DEFAULT_RULES.lateNightStartHour),
    lateNightEndHour: normalizeHour(config.timeManagerLateNightEndHour, DEFAULT_RULES.lateNightEndHour),
    timeZone: normalizeText(config.timeZone),
  };
}

function localHour(now, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || undefined,
      hour12: false,
      hour: "2-digit",
    }).formatToParts(now);
    const value = Number((parts.find((part) => part.type === "hour") || {}).value);
    if (!Number.isFinite(value)) {
      return now.getHours();
    }
    return value === 24 ? 0 : value;
  } catch {
    return now.getHours();
  }
}

function localMinuteOfDay(now, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || undefined,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(now);
    let hour = Number((parts.find((part) => part.type === "hour") || {}).value);
    const minute = Number((parts.find((part) => part.type === "minute") || {}).value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
      return now.getHours() * 60 + now.getMinutes();
    }
    if (hour === 24) hour = 0;
    return hour * 60 + minute;
  } catch {
    return now.getHours() * 60 + now.getMinutes();
  }
}

function formatLocalDate(now, timeZone) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

// Late night spans midnight: [startHour, 24) ∪ [0, endHour).
function isLateNight(now, timeZone, startHour, endHour) {
  const hour = localHour(now, timeZone);
  return hour >= startHour || hour < endHour;
}

function normalizeHour(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 23) {
    return fallback;
  }
  return Math.floor(parsed);
}

function latestActivityTime(events = [], tasks = [], now = new Date()) {
  const times = [];
  for (const event of Array.isArray(events) ? events : []) {
    const value = event.endAt || event.startAt;
    const parsed = Date.parse(value || "");
    if (Number.isFinite(parsed)) {
      times.push(parsed);
    }
  }
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const parsed = Date.parse(task.createdAt || "");
    if (Number.isFinite(parsed)) {
      times.push(parsed);
    }
  }
  if (!times.length) {
    return now;
  }
  return new Date(Math.max(...times));
}

function secondsBetween(start, end) {
  const startMs = start instanceof Date ? start.getTime() : Date.parse(start || "");
  const endMs = end instanceof Date ? end.getTime() : Date.parse(end || "");
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return 0;
  }
  return Math.floor((endMs - startMs) / 1000);
}

function formatMinutes(minutes) {
  const rounded = Math.max(0, Math.round(Number(minutes) || 0));
  if (rounded < 60) {
    return `${rounded}m`;
  }
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function labelMode(mode) {
  if (mode === "short_break") {
    return "Short break";
  }
  if (mode === "long_break") {
    return "Long break";
  }
  return String(mode || "timer");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeNonNegativeNumber(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function normalizePositiveNumber(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

module.exports = {
  DEFAULT_RULES,
  TimeManagerPollerState,
  buildQuickActionNudge,
  buildTimeManagerTriggerMessage,
  collectTimeManagerContext,
  countUntrackedNudgesToday,
  evaluateTimeManagerRules,
  isRuleSuppressedForLocalDay,
  runTimeManagerPoller,
};
