const crypto = require("crypto");

const { resolveChannelAccount } = require("../adapters/channel/resolve-account");
const { SessionStore } = require("../adapters/runtime/codex/session-store");
const { resolvePreferredSenderId, resolvePreferredWorkspaceRoot } = require("../core/default-targets");
const { SystemMessageQueueStore } = require("../core/system-message-queue-store");
const { TimeManagerService } = require("../services/time-manager-service");

// Configured daily messages are invited turns and require a send_message result.
const COMMITTED_SLOT_KINDS = new Set([
  "event:daily_plan",
  "event:daily_discovery",
  "event:daily_report",
]);
const COMMITTED_SLOT_MARKER = "USER-INVITED ACTION";
const COMMITTED_SLOT_RULE = "This is a configured daily message and silent is not a valid outcome. Base the message on confirmed data and actions.";

/**
 * Drains pending agent_events into the system message queue.
 * Idempotent — only dispatches events with delivered_at IS NULL.
 *
 * @param {object} config
 * @returns {Promise<{ dispatched: number }>}
 */
async function run(config) {
  const service = new TimeManagerService({ config });
  const queue = new SystemMessageQueueStore({ filePath: config.systemMessageQueueFile });
  const account = resolveChannelAccount(config);

  let senderId = "";
  let workspaceRoot = "";

  try {
    const sessionStore = new SessionStore({ filePath: config.sessionsFile });
    senderId = resolvePreferredSenderId({
      config,
      accountId: account.accountId,
      explicitUser: process.env.CYBERBOSS_TIME_MANAGER_USER_ID || "",
      sessionStore,
    });
    workspaceRoot = resolvePreferredWorkspaceRoot({
      config,
      accountId: account.accountId,
      senderId,
      explicitWorkspace: process.env.CYBERBOSS_TIME_MANAGER_WORKSPACE || "",
      sessionStore,
    });
  } catch {
    // If we can't resolve target, skip dispatch
    return { dispatched: 0 };
  }

  if (!senderId || !workspaceRoot) {
    return { dispatched: 0 };
  }

  const pending = service.store.listPendingAgentEvents(5);
  let dispatched = 0;

  for (const event of pending) {
    if (queue.hasPendingForAccount(account.accountId)) {
      // Don't pile up messages
      break;
    }

    const text = buildEventMessage(event);
    if (!text) {
      // Mark delivered even if we couldn't build a message (malformed event)
      service.store.markAgentEventDelivered(event.id, new Date().toISOString());
      continue;
    }

    queue.enqueue({
      id: crypto.randomUUID(),
      accountId: account.accountId,
      senderId,
      workspaceRoot,
      text,
      createdAt: new Date().toISOString(),
    });

    service.store.markAgentEventDelivered(event.id, new Date().toISOString());
    dispatched += 1;
    if (COMMITTED_SLOT_KINDS.has(event.kind)) {
      // Logged on its own so a slot that still resolves to a silent reply is
      // greppable against the suppression line that would follow it.
      console.log(`[cyberboss] committed daily slot dispatched kind=${event.kind}`);
    }
  }

  return { dispatched };
}

function buildEventMessage(event) {
  const kind = event.kind || "unknown";
  let payload = {};
  try {
    payload = JSON.parse(event.payload_json || "{}");
  } catch {}

  const lines = [
    `Time manager event: ${kind}`,
    `Triggered at: ${event.triggered_at}`,
  ];

  if (kind.startsWith("rule:")) {
    const ruleName = kind.replace("rule:", "");
    lines.push(`Rule: ${ruleName}`);
    if (payload.reason) {
      lines.push(`Reason: ${payload.reason}`);
    }
    lines.push("Decide whether one concrete nudge is useful; otherwise stay silent. Query op now/today only if needed.");
  } else if (kind === "event:day_ended") {
    lines.push(`Date: ${payload.date || "unknown"}`);
    lines.push(`Focus: ${payload.focusMinutes || 0}m, Pomos: ${payload.pomosCompleted || 0}`);
    lines.push(`AUTO-CONTEXT: stats.day ${JSON.stringify({ date: payload.date || "" })}`);
    lines.push("Pomo attaches the daily stats automatically. Use that snapshot to write a 1–4 sentence day narrative with op summary.day. Keep the narrative in the daily summary.");
    lines.push("Use health.read only if the user enabled it and it materially affects the summary.");
  } else if (kind === "event:bedtime_check") {
    lines.push(`Local target time: ${payload.targetTime || "00:30"}`);
    lines.push("User-requested bedtime check. Use op now. If the user already ended the evening, stay silent. Otherwise send a short check-in.");
  } else if (kind === "event:morning_check") {
    lines.push(`Local target time: ${payload.targetTime || "09:30"}`);
    lines.push("User-requested morning check. Stay silent if the user already messaged this morning. Otherwise send one short greeting and use op today if needed.");
  } else if (kind === "event:daily_plan") {
    lines.push(`Local target time: ${payload.targetTime || "09:00"}`);
    lines.push(COMMITTED_SLOT_MARKER);
    lines.push(COMMITTED_SLOT_RULE);
    lines.push("Committed morning message: today's plan. Use op plan.read once, including when no plan exists. If current tasks or confirmed commitments exist, use op plan.apply to save a realistic complete schedule and task links before replying; reuse existing tasks and projects and preserve completed work and confirmed fixed blocks. Use adjustable estimates and current commitments. Skip stale plan blocks. Only claim it is saved after verified: true. If there are no current tasks or commitments, state that the plan is empty and ask for today's main outcome. Describe the saved plan briefly in the user's language.");
  } else if (kind === "event:daily_discovery") {
    lines.push(`Local target time: ${payload.targetTime || "15:00"}`);
    lines.push(COMMITTED_SLOT_MARKER);
    lines.push(COMMITTED_SLOT_RULE);
    lines.push("Committed afternoon message: share one verified idea or useful source relevant to a recent topic the user discussed. If verified material is unavailable, say so briefly. Give the idea and its relevance in a few sentences.");
    lines.push("When you share a paper, include its exact title and a plain URL to the source you opened in the final message.");
  } else if (kind === "event:daily_report") {
    lines.push(`Local target time: ${payload.targetTime || "21:00"}`);
    lines.push(COMMITTED_SLOT_MARKER);
    lines.push(COMMITTED_SLOT_RULE);
    lines.push("Committed evening message: today's wrap-up. Use op today and stats.day for what was tracked. Use op habit for any configured check-ins. Summarize the plan and activity and ask one focused follow-up question.");
  } else if (kind === "event:plan_set") {
    return "";
  } else {
    // Generic event
    if (Object.keys(payload).length) {
      lines.push(`Payload: ${JSON.stringify(payload)}`);
    }
    lines.push("Review this event and decide if any action is needed.");
  }

  return lines.join("\n");
}

module.exports = { run, buildEventMessage };
