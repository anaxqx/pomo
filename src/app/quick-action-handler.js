const crypto = require("crypto");

// Deterministic handling of quick-action button taps. No agent turn is
// involved unless the user explicitly asks to talk ("talk"/"plan" verbs),
// which keeps routine nudge responses at zero token cost.

const QUICK_ACTION_PREFIX = "qa1";

function encodeQuickActionId(verb, ref = "") {
  return [QUICK_ACTION_PREFIX, verb, ref].filter(Boolean).join("|");
}

function parseQuickActionData(actionData = "") {
  const parts = String(actionData || "").split("|");
  if (parts[0] !== QUICK_ACTION_PREFIX || !parts[1]) {
    return null;
  }
  return { verb: parts[1], ref: parts[2] || "" };
}

async function handleQuickAction({
  normalized,
  service,
  quickActionStore,
  systemMessageQueue,
  channelAdapter,
  workspaceRoot = "",
  cooldownMinutes = 30,
  timeZone = "",
  now = new Date(),
}) {
  const parsed = parseQuickActionData(normalized?.actionData);
  const answer = async (text) => {
    if (typeof channelAdapter?.answerQuickAction === "function") {
      await channelAdapter.answerQuickAction({ callbackQueryId: normalized.callbackQueryId, text });
    }
  };
  const clearButtons = async () => {
    if (typeof channelAdapter?.clearQuickActionButtons === "function") {
      await channelAdapter.clearQuickActionButtons({ userId: normalized.senderId, messageId: normalized.messageId });
    }
  };
  const send = async (text) => {
    await channelAdapter.sendText({ userId: normalized.senderId, text });
  };

  if (!parsed) {
    await answer("这个按钮已经过期了");
    return { handled: true, verb: "unknown" };
  }

  const nudge = parsed.verb === "start" ? null : quickActionStore.get(parsed.ref, now);

  try {
    switch (parsed.verb) {
      case "keep": {
        await answer("好，继续 💪");
        await clearButtons();
        return { handled: true, verb: parsed.verb };
      }
      case "snooze": {
        if (nudge?.cooldownKey) {
          rearmCooldown({ service, cooldownKey: nudge.cooldownKey, ruleKey: nudge.ruleKey, now });
        }
        await answer(`好，这条 ${cooldownMinutes} 分钟内不再提醒`);
        await clearButtons();
        return { handled: true, verb: parsed.verb };
      }
      case "stop": {
        let stopped = null;
        try {
          stopped = service.stopSession({});
        } catch {
          // No active session — treat as already stopped.
        }
        await answer(stopped ? "已停止计时 ⏹" : "计时器本来就是停的");
        await clearButtons();
        return { handled: true, verb: parsed.verb };
      }
      case "dismiss_day": {
        if (!nudge?.ruleKey) {
          await answer("这条提醒已经过期了");
          return { handled: true, verb: parsed.verb };
        }
        suppressRuleForDay({ service, ruleKey: nudge.ruleKey, now, timeZone });
        await answer("好，今天不再追问这件事");
        await clearButtons();
        return { handled: true, verb: parsed.verb };
      }
      case "done": {
        const taskId = nudge?.taskId || service.getStatus()?.active?.taskId || "";
        if (!taskId) {
          await answer("没找到对应的任务");
          return { handled: true, verb: parsed.verb };
        }
        try {
          service.stopSession({});
        } catch {
          // Fine if nothing was running.
        }
        const result = service.completeTask({ taskId });
        await answer("🎉 已标记完成");
        await clearButtons();
        await send(`🎉 「${result?.title || "任务"}」已完成，计时已停止。`);
        return { handled: true, verb: parsed.verb };
      }
      case "switch": {
        const open = service.listTasks({}).tasks
          .filter((task) => !task.deferUntil || task.deferUntil <= isoDate(now))
          .slice(0, 4);
        if (!open.length) {
          await answer("当前没有可切换的任务");
          return { handled: true, verb: parsed.verb };
        }
        await answer("");
        await clearButtons();
        await channelAdapter.sendQuickActions({
          userId: normalized.senderId,
          text: "🔁 切换到哪个任务？点一下直接开始一个番茄：",
          actions: open.map((task) => ({
            id: encodeQuickActionId("start", task.id),
            label: `▶️ ${truncate(task.title, 26)}`,
          })),
        });
        return { handled: true, verb: parsed.verb };
      }
      case "start": {
        const session = service.startSession({ taskId: parsed.ref, mode: "pomo" });
        const title = session?.task?.title || "任务";
        await answer(`▶️ 已开始「${truncate(title, 20)}」`);
        await clearButtons();
        await send(`▶️ 已开始「${title}」的番茄（${session?.plannedMinutes || 25} 分钟）。`);
        return { handled: true, verb: parsed.verb };
      }
      case "plan":
      case "talk": {
        await answer(parsed.verb === "plan" ? "好，我们来排今天的计划" : "好，我在");
        await clearButtons();
        systemMessageQueue.enqueue({
          id: crypto.randomUUID(),
          accountId: normalized.accountId,
          senderId: normalized.senderId,
          workspaceRoot,
          text: buildEscalationSystemText({ verb: parsed.verb, nudge }),
          createdAt: now.toISOString(),
        });
        return { handled: true, verb: parsed.verb, escalated: true };
      }
      default: {
        await answer("这个按钮已经过期了");
        return { handled: true, verb: parsed.verb };
      }
    }
  } catch (error) {
    await answer("操作失败了，请在 Time Manager 里手动处理");
    throw error;
  }
}

// Re-arm the rule's DB cooldown so the poller stays quiet for another window.
// The synthetic event is marked delivered immediately so events-dispatch
// never forwards it to the agent.
function rearmCooldown({ service, cooldownKey, ruleKey = "", now = new Date() }) {
  const eventId = crypto.randomUUID();
  service.store.insertAgentEvent({
    id: eventId,
    kind: "quick_action:snooze",
    cooldownKey,
    payloadJson: JSON.stringify({ ruleKey, snoozedAt: now.toISOString() }),
    triggeredAt: now.toISOString(),
    createdAt: now.toISOString(),
  });
  service.store.markAgentEventDelivered(eventId, now.toISOString());
}

function suppressRuleForDay({ service, ruleKey, now = new Date(), timeZone = "" }) {
  const eventId = crypto.randomUUID();
  const date = formatLocalDate(now, timeZone);
  service.store.insertAgentEvent({
    id: eventId,
    kind: "quick_action:dismiss_day",
    cooldownKey: `dismiss:rule:${ruleKey}:${date}`,
    payloadJson: JSON.stringify({ ruleKey, dismissedAt: now.toISOString(), date }),
    triggeredAt: now.toISOString(),
    createdAt: now.toISOString(),
  });
  service.store.markAgentEventDelivered(eventId, now.toISOString());
}

// "Invited conversation" wording tempts the model into replying as plain chat
// text, which the system-reply validator drops — restate the JSON envelope here.
const ESCALATION_REPLY_PROTOCOL =
  "You are still in SYSTEM ACTION MODE: being an invited conversation does not change the reply protocol. Put the entire Chinese reply inside one {\"action\":\"send_message\",\"message\":\"...\"} JSON object — any text outside the JSON is discarded and the user receives nothing.";

function buildEscalationSystemText({ verb, nudge }) {
  if (verb === "plan") {
    return [
      "USER-INVITED ACTION",
      "The user tapped the '一起规划' button on a Time Manager nudge and wants to plan the day together now.",
      "AUTO-CONTEXT: plan.read",
      "Cyberboss attaches today's planning state automatically. Follow the life-planning-companion decision rules using that snapshot directly; propose at most three outcomes with one protected main outcome and make the first outcome startable.",
      "Reply in Chinese, concise and concrete. This is an invited conversation, not a nudge.",
      ESCALATION_REPLY_PROTOCOL,
    ].join("\n");
  }
  return [
    "USER-INVITED ACTION",
    "The user tapped the '聊聊' button on a Time Manager nudge and wants to talk now.",
    nudge?.ruleKey ? `Original rule: ${nudge.ruleKey}` : "",
    nudge?.reason ? `Original reason: ${nudge.reason}` : "",
    "Check in directly: ask what is going on with this specific commitment and help them decide (continue / switch / stop / park). Reply in Chinese, brief and warm-but-firm. This is an invited conversation.",
    ESCALATION_REPLY_PROTOCOL,
  ].filter(Boolean).join("\n");
}

function isoDate(now) {
  return now.toISOString().slice(0, 10);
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
    return isoDate(now);
  }
}

function truncate(text, maxLength) {
  const value = String(text || "");
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

module.exports = {
  QUICK_ACTION_PREFIX,
  buildEscalationSystemText,
  encodeQuickActionId,
  handleQuickAction,
  parseQuickActionData,
  suppressRuleForDay,
};
