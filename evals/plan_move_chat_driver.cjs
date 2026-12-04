// Run normal inbound dispatch with a synthetic channel and a real loopback model.
const readline = require("node:readline");
const { performance } = require("node:perf_hooks");
const { initializeCandidateEnvironment } = require("./src/core/candidate-environment");
const { readConfig } = require("./src/core/config");
const { CyberbossApp } = require("./src/core/app");
const { TimeManagerService } = require("./src/services/time-manager-service");

const { live } = initializeCandidateEnvironment({ live: true });
const config = { ...readConfig(), candidateLive: live, candidateMode: "live" };
const endpoint = new URL(process.env.POMO_PLAN_MOVE_ENDPOINT);
if (endpoint.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
    endpoint.username || endpoint.password || endpoint.pathname !== "/v1/chat/completions") {
  throw new Error("The eval requires an HTTP loopback chat-completions endpoint.");
}

let trace;
const fetchModel = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.href !== endpoint.href || options?.method !== "POST") {
    throw new Error("The synthetic channel permits only the designated model call.");
  }
  const started = performance.now();
  const body = JSON.parse(options.body);
  const entry = {
    request: {
      model: body.model, temperature: body.temperature, max_tokens: body.max_tokens,
      seed: body.seed ?? null, messages: body.messages, tools: body.tools ?? [],
    },
  };
  trace.model_requests.push(entry);
  let response;
  try {
    response = await fetchModel(url, { ...options, redirect: "error" });
  } catch (error) {
    entry.transport_error = error.cause?.code || error.message;
    throw error;
  }
  const data = await response.clone().json();
  Object.assign(entry, {
    http_status: response.status, latency_s: (performance.now() - started) / 1000,
    model: data.model, usage: data.usage, choices: data.choices,
  });
  if (data.model !== config.planMoveModel) throw new Error("The endpoint returned the wrong model.");
  return response;
};

for (const name of ["getChatPlanMoveOptions", "movePlanBlock"]) {
  const method = TimeManagerService.prototype[name];
  TimeManagerService.prototype[name] = function (args) {
    if (!trace) return method.call(this, args);
    const entry = { name, args };
    trace.service_calls.push(entry);
    try {
      entry.result = method.call(this, args);
      return entry.result;
    } catch (error) {
      entry.error = { code: error.code, message: error.message, details: error.details };
      throw error;
    }
  };
}

const app = new CyberbossApp(config);
app.channelAdapter.normalizeIncomingMessage = (message) => message;
app.channelAdapter.sendTyping = async () => {};
app.channelAdapter.sendText = async (reply) => trace.replies.push(reply.text);
app.runtimeAdapter.sendTurn = async () => {
  trace.general_runtime_dispatches++;
  throw new Error("The synthetic channel has no general runtime.");
};
app.runtimeAdapter.sendTextTurn = app.runtimeAdapter.sendTurn;

async function main() {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { text, messageId, receivedAt } = JSON.parse(line);
    trace = { replies: [], model_requests: [], service_calls: [], general_runtime_dispatches: 0 };
    const started = performance.now();
    await app.handleIncomingMessage({
      provider: "telegram", kind: "text", accountId: "eval-account", senderId: "eval-sender",
      workspaceId: "eval-workspace", receivedAt: new Date(receivedAt),
      messageId, text,
    });
    process.stdout.write(JSON.stringify({ ...trace, latency_s: (performance.now() - started) / 1000 }) + "\n");
    trace = null;
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
