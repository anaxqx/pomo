// Restrict the synthetic standalone profile to one model URL and log model telemetry.
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");

const RealDate = Date;
const stamp = +new RealDate(process.env.POMO_EVAL_NOW);
global.Date = class FixtureDate extends RealDate {
  constructor(...values) {
    super(...(values.length ? values : [stamp]));
  }
  static now() {
    return stamp;
  }
};

const endpoint = new URL(process.env.POMO_PLAN_MOVE_ENDPOINT);
const allowed = endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname)
  && !endpoint.username && !endpoint.password && endpoint.pathname === "/v1/chat/completions"
  && !endpoint.search && !endpoint.hash;
if (!allowed) throw new Error("The eval requires a loopback chat-completions endpoint.");

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const target = new URL(input);
  if (target.href !== endpoint.href || options?.method !== "POST") throw new Error("Unexpected fixture network activity.");
  const start = performance.now();
  const request = JSON.parse(options.body);
  const record = { request, arm: process.env.POMO_EVAL_ARM };
  try {
    let response;
    if (process.env.POMO_EVAL_FIXTURE_MODEL === "true") {
      const parsed = JSON.parse(request.messages.at(-1).content);
      const minute = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
      const clock = (mins) => String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0");
      const free = parsed.free.map(({ start, end }) => [minute(start), minute(end)]);
      const blocks = [];
      for (const { task, estimatedMinutes, planningMinutes = estimatedMinutes } of parsed.tasks) {
        const range = free.find(([start, end]) => end - start >= planningMinutes);
        if (range) {
          blocks.push({ task, start: clock(range[0]) });
          range[0] += planningMinutes;
        }
      }
      response = Response.json({
        model: request.model,
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ blocks }) } }],
      });
    } else {
      response = await originalFetch(target, { ...options, redirect: "error" });
    }
    const data = await response.clone().json();
    Object.assign(record, { http_status: response.status, data });
    if (data.model !== request.model) throw new Error("The local endpoint returned a different model.");
    return response;
  } catch (error) {
    record.error = error.cause?.code || error.message;
    throw error;
  } finally {
    record.latency_s = (performance.now() - start) / 1000;
    fs.appendFileSync(process.env.POMO_EVAL_MODEL_TRACE, JSON.stringify(record) + "\n");
  }
};
