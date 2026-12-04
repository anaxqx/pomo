const { once } = require("node:events");
const { performance } = require("node:perf_hooks");
const { createInterface } = require("node:readline");
const { formatDate, isPlanDate } = require("../services/time-manager-service");

const PROTOCOL = "pomo-standalone/1";
const IDENTIFIER = /^[A-Za-z0-9._-]{1,96}$/u;
const MAX_LINE_LENGTH = 8_192;
const MAX_MESSAGE_LENGTH = 4_000;

class StandaloneHost {
  constructor({ timeManager, planMoveChat, dayPlanProposals = null, clientId = "terminal", now = () => new Date() }) {
    if (typeof clientId !== "string" || !IDENTIFIER.test(clientId)) throw new Error("Invalid client ID.");
    this.timeManager = timeManager;
    this.planMoveChat = planMoveChat;
    this.dayPlanProposals = dayPlanProposals;
    this.clientId = clientId;
    this.now = now;
    this.stopped = false;
  }

  async handle(request) {
    const start = performance.now();
    const id = typeof request?.id === "string" && IDENTIFIER.test(request.id) ? request.id : null;
    const respond = (result) => ({ protocol: PROTOCOL, id, elapsedMs: Math.round(performance.now() - start), ...result });

    if (!id || typeof request.type !== "string") return respond(invalid("Provide a request type and a valid ID."));
    if (this.stopped) return respond({ status: "stopped", text: "The host is shut down." });

    try {
      switch (request.type) {
        case "message": {
          if (typeof request.text !== "string" || !request.text.trim() || request.text.length > MAX_MESSAGE_LENGTH) {
            return respond(invalid("Message text must contain 1–4000 characters."));
          }
          const result = await this.planMoveChat.handle({
            text: request.text.trim(),
            deliveryKey: JSON.stringify([PROTOCOL, this.clientId, id]),
            receivedAt: this.now().toISOString(),
          });
          return respond(result ? compactMoveResult(result) : {
            status: "unsupported", text: "Send a single-task move or use propose_plan to review a day or an explicit time window.",
          });
        }
        case "status": {
          const { state, active } = this.timeManager.getStatus();
          return respond({ status: "ok", timer: {
            state,
            active: active ? { mode: active.mode, elapsedSeconds: active.elapsedSeconds,
              remainingSeconds: active.remainingSeconds } : null,
          } });
        }
        case "plan": {
          const date = request.date === undefined ? formatDate(this.now(), this.timeManager.resolveTimeZone()) : request.date;
          if (!isPlanDate(date)) return respond(invalid("Provide the plan date in YYYY-MM-DD."));
          const { revision, blocks } = this.timeManager.getChatPlanMoveOptions(date);
          return respond({ status: "ok", plan: {
            date, revision, movableBlocks: blocks.map(({ title, start: from, end }) => ({ title, start: from, end })),
          } });
        }
        case "propose_plan":
          return respond(this.dayPlanProposals
            ? await this.dayPlanProposals.propose({ owner: this.clientId, requestId: id, request })
            : { status: "unavailable", text: "Planning proposals are unavailable." });
        case "confirm_plan":
          return respond(this.dayPlanProposals
            ? this.dayPlanProposals.confirm({ owner: this.clientId, proposalId: request.proposalId })
            : { status: "unavailable", text: "Planning proposals are unavailable." });
        case "shutdown":
          this.stopped = true;
          return respond({ status: "stopped", text: "Host stopped." });
        default:
          return respond(invalid("Use message, status, plan, propose_plan, confirm_plan, or shutdown."));
      }
    } catch {
      return respond({ status: "unavailable", text: "The local operation could not be completed." });
    }
  }
}

async function runStandaloneProtocol({ input, output, host }) {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let reply;
      try {
        if (line.length > MAX_LINE_LENGTH) throw new Error("Request is too long.");
        reply = await host.handle(JSON.parse(line));
      } catch {
        reply = { protocol: PROTOCOL, id: null, elapsedMs: 0, ...invalid("Send one JSON request per line, up to 8192 characters.") };
      }
      if (!output.write(`${JSON.stringify(reply)}\n`)) await once(output, "drain");
      if (host.stopped) break;
    }
  } finally {
    lines.close();
  }
}

function compactMoveResult({ status, text, receipt }) {
  if (!receipt) return { status, text };
  if (status === "conflict") return { status, text, receipt };
  const { date, revision, block, verified } = receipt;
  return { status, text, receipt: {
    verified, date, revision, title: block.title || receipt.title, start: block.start, end: block.end,
  } };
}

function invalid(text) {
  return { status: "invalid", text };
}

module.exports = { PROTOCOL, StandaloneHost, runStandaloneProtocol };
