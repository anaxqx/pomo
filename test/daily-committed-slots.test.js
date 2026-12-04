const test = require("node:test");
const assert = require("node:assert/strict");

const { resolveDueChecks } = require("../src/jobs/standing-checks");
const { buildEventMessage } = require("../src/jobs/events-dispatch");
const { SystemMessageDispatcher } = require("../src/core/system-message-dispatcher");
const {
  isInvitedSystemActionText,
  resolveTurnEffort,
  resolveTurnInstructions,
} = require("../src/adapters/runtime/shared-instructions");

const TIMES = {
  timeZone: "America/New_York",
  bedtimeTime: "00:50",
  morningTime: "off",
  dailyPlanTime: "09:20",
  dailyDiscoveryTime: "14:10",
  dailyReportTime: "20:40",
};

function dueKindsAt(utcIso) {
  return resolveDueChecks({ now: new Date(utcIso), ...TIMES }).map((check) => check.kind);
}

test("each committed slot comes due at its own local time", () => {
  // 2026-08-17 is EDT (UTC-4).
  assert.deepEqual(dueKindsAt("2026-08-17T13:20:00.000Z"), ["event:daily_plan"]);
  assert.deepEqual(dueKindsAt("2026-08-17T18:10:00.000Z"), ["event:daily_discovery"]);
  assert.deepEqual(dueKindsAt("2026-08-18T00:40:00.000Z"), ["event:daily_report"]);
});

test("the disabled morning greeting no longer fires alongside the day plan", () => {
  const kinds = dueKindsAt("2026-08-17T13:55:00.000Z"); // 09:55 local
  assert.deepEqual(kinds, ["event:daily_plan"]);
  assert.equal(kinds.includes("event:morning_check"), false);
});

test("a slot stops being due once its fire window has passed", () => {
  assert.deepEqual(dueKindsAt("2026-08-17T14:55:00.000Z"), []); // 10:55 local
});

test("each slot gets a per-date cooldown key so it fires once a day", () => {
  const [plan] = resolveDueChecks({ now: new Date("2026-08-17T13:20:00.000Z"), ...TIMES });
  assert.equal(plan.cooldownKey, "event:daily_plan:2026-08-17");
  assert.equal(plan.targetTime, "09:20");
});

test("committed slots route to the invited profile, not the tiny background one", () => {
  const dispatcher = new SystemMessageDispatcher({
    queueStore: null,
    config: { workspaceId: "test", workspaceRoot: "/tmp" },
    accountId: "telegram-test",
  });

  for (const kind of ["event:daily_plan", "event:daily_discovery", "event:daily_report"]) {
    const prepared = dispatcher.buildPreparedMessage({
      id: "m1",
      senderId: "u1",
      text: buildEventMessage({ kind, triggered_at: "2026-08-17T13:20:00.000Z", payload_json: "{}" }),
      createdAt: "2026-08-17T13:20:00.000Z",
    });
    assert.equal(isInvitedSystemActionText(prepared.text), true, `${kind} must be an invited turn`);
    assert.equal(prepared.dailyDiscovery, kind === "event:daily_discovery");
    // Invited turns retain the medium effort profile.
    assert.match(resolveTurnInstructions({}, prepared.text), /The user explicitly requested this planning or discussion turn/);
    assert.equal(resolveTurnEffort({ codexInvitedSystemEffort: "medium" }, prepared.text), "medium");
  }
});

test("the judgement checks stay on the tiny background profile", () => {
  const dispatcher = new SystemMessageDispatcher({
    queueStore: null,
    config: { workspaceId: "test", workspaceRoot: "/tmp" },
    accountId: "telegram-test",
  });
  const prepared = dispatcher.buildPreparedMessage({
    id: "m2",
    senderId: "u1",
    text: buildEventMessage({ kind: "event:bedtime_check", triggered_at: "2026-08-18T04:50:00.000Z", payload_json: "{}" }),
    createdAt: "2026-08-18T04:50:00.000Z",
  });
  assert.equal(isInvitedSystemActionText(prepared.text), false);
  assert.equal(prepared.dailyDiscovery, false);
  assert.equal(resolveTurnEffort({ codexSystemEffort: "low" }, prepared.text), "low");
});

test("committed slot prompts forbid silence and fabricated activity", () => {
  for (const kind of ["event:daily_plan", "event:daily_discovery", "event:daily_report"]) {
    const text = buildEventMessage({ kind, triggered_at: "2026-08-17T13:20:00.000Z", payload_json: "{}" });
    assert.match(text, /silent is not/, `${kind} must rule out silence`);
    assert.match(text, /confirmed data and actions/, `${kind} must rely on observed facts`);
  }
});

test("the discovery prompt requires traceable sources", () => {
  const text = buildEventMessage({
    kind: "event:daily_discovery",
    triggered_at: "2026-08-17T18:10:00.000Z",
    payload_json: JSON.stringify({ targetTime: "14:10" }),
  });
  assert.match(text, /source|reference/i);
  assert.match(text, /If verified material is unavailable, say so briefly/i);
  assert.match(text, /URL|link/i);
});

test("the evening report uses tracked activity and configured habit check-ins", () => {
  const text = buildEventMessage({
    kind: "event:daily_report",
    triggered_at: "2026-08-18T00:40:00.000Z",
    payload_json: JSON.stringify({ targetTime: "20:40" }),
  });
  assert.match(text, /op habit/);
  assert.match(text, /today and stats\.day for what was tracked/);
  assert.match(text, /one focused follow-up question/);
});

test("the judgement checks keep their optional wording", () => {
  const text = buildEventMessage({
    kind: "event:bedtime_check",
    triggered_at: "2026-08-18T04:50:00.000Z",
    payload_json: "{}",
  });
  assert.match(text, /stay silent/);
  assert.equal(/silent is not/.test(text), false);
});


test("morning plan persists current work before claiming a saved schedule", () => {
  const text = buildEventMessage({
    kind: "event:daily_plan",
    triggered_at: "2026-08-17T13:20:00.000Z",
    payload_json: JSON.stringify({ targetTime: "09:20" }),
  });
  assert.match(text, /op plan.read once, including when no plan exists/);
  assert.match(text, /op plan.apply/);
  assert.match(text, /verified: true/);
  assert.match(text, /reuse existing tasks and projects and preserve completed work and confirmed fixed blocks/);
});

test("invited planning gets the same operational write contract as chat", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const operationsFile = path.join(__dirname, "../templates/weixin-operations.md");
  const instructions = resolveTurnInstructions({ weixinOperationsFile: operationsFile }, "SYSTEM ACTION MODE\nUSER-INVITED ACTION");
  const { renderInstructionTemplate } = require("../src/core/instructions-template");
  assert.ok(instructions.includes(renderInstructionTemplate(fs.readFileSync(operationsFile, "utf8"), {}).trim()));
  assert.match(instructions, /plan.apply/);
});
