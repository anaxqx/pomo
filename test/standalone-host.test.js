const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable, Writable } = require("node:stream");
const test = require("node:test");

const { PlanMoveChat } = require("../src/core/plan-move-chat");
const { PROTOCOL, StandaloneHost, runStandaloneProtocol } = require("../src/core/standalone-host");
const { TimeManagerService } = require("../src/services/time-manager-service");

const date = "2027-03-18";
const now = () => new Date(`${date}T12:00:00Z`);

function temp(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pomo-standalone-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function openHarness(t) {
  const directory = temp(t);
  const config = { timeManagerDbFile: path.join(directory, "test.sqlite"), timeZone: "UTC" };
  const open = () => {
    const timeManager = new TimeManagerService({ config, now });
    t.after(() => timeManager.store.db.close());
    return timeManager;
  };
  const timeManager = open();
  const taskId = timeManager.createTask({ title: "Proof posters" }).id;
  const otherId = timeManager.createTask({ title: "Hang signage" }).id;
  timeManager.setDailyPlan({ date, intent: "Private intent", blocks: [
    { title: "Proof posters", taskId, startMinute: 540, endMinute: 565, note: "Private note" },
    { title: "Hang signage", taskId: otherId, startMinute: 600, endMinute: 630 },
  ] });
  const requests = [];
  const host = (service = timeManager, clientId = "fixture") => {
    const planMoveChat = new PlanMoveChat({ timeManager: service, now, model: "fixture", endpoint: "http://127.0.0.1:12437/v1/chat/completions",
      fetchImpl: async (_url, { body }) => {
        const payload = JSON.parse(body);
        const { blocks } = JSON.parse(payload.messages[1].content);
        requests.push(payload);
        const block = blocks.find((entry) => entry.title === "Proof posters").block;
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: "move", block }) } }] }) };
      },
    });
    return new StandaloneHost({ timeManager: service, planMoveChat, now, clientId });
  };
  return { timeManager, open, host, requests };
}

test("standalone reads use saved SQLite state and keep task notes and configuration out of replies", async (t) => {
  const { timeManager, host, requests } = openHarness(t);
  const pilot = host();
  const idle = await pilot.handle({ id: "timer-idle", type: "status" });
  assert.equal(idle.protocol, PROTOCOL);
  assert.equal(idle.id, "timer-idle");
  assert.ok(idle.elapsedMs >= 0);
  assert.deepEqual(idle.timer, { state: "idle", active: null });
  timeManager.startSession({ mode: "pomo", plannedMinutes: 25, note: "Private timer note" });
  const active = await pilot.handle({ id: "timer", type: "status" });
  assert.deepEqual(active.timer, { state: "running", active: { mode: "pomo", elapsedSeconds: 0, remainingSeconds: 1500 } });
  const plan = await pilot.handle({ id: "plan", type: "plan", date });
  assert.deepEqual(plan.plan, { date, revision: 1, movableBlocks: [
    { title: "Proof posters", start: "09:00", end: "09:25" },
    { title: "Hang signage", start: "10:00", end: "10:30" },
  ] });
  assert.equal(requests.length, 0);
});

test("standalone receipts survive process-style reopen and preserve the client identity boundary", async (t) => {
  const { timeManager, open, host, requests } = openHarness(t);
  const request = { id: "move-1", type: "message", text: "Move Proof posters to 14:00." };
  const first = await host().handle(request);
  assert.equal(first.status, "changed");
  assert.deepEqual(first.receipt, { verified: true, date, revision: 2, title: "Proof posters", start: "14:00", end: "14:25" });
  const next = open();
  const retry = await host(next).handle(request);
  assert.equal(retry.status, "changed");
  assert.deepEqual(retry.receipt, first.receipt);
  assert.equal(requests.length, 1);
  assert.equal((await host(next, "different-client").handle(request)).status, "unchanged");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /Private intent|Private note|different-client|move-1/);
  assert.equal(timeManager.getDailyPlan({ date }).revision, 2);
});

test("line protocol handles malformed input, unsupported messages and terminal shutdown in order", async (t) => {
  const { host, requests } = openHarness(t);
  const responses = [];
  await runStandaloneProtocol({
    host: host(),
    input: Readable.from(['{bad\n{"id":"input","type":"message","text":"Write a whole day plan"}\n',
      '{"id":"stop","type":"shutdown"}\n{"id":"late","type":"status"}\n']),
    output: new Writable({ write(chunk, _encoding, callback) { responses.push(JSON.parse(chunk.toString())); callback(); } }),
  });
  assert.deepEqual(responses.map(({ id, status }) => [id, status]), [
    [null, "invalid"], ["input", "unsupported"], ["stop", "stopped"],
  ]);
  assert.equal(requests.length, 0);
});

test("the standalone executable starts no provider process and exits on shutdown with stdin still open", { timeout: 10_000 }, async (t) => {
  const directory = temp(t);
  const entry = path.join(directory, "bin", "pomo-standalone.js");
  fs.mkdirSync(path.join(directory, "bin"));
  fs.copyFileSync(path.join(__dirname, "../bin/pomo-standalone.js"), entry);
  fs.cpSync(path.join(__dirname, "../src"), path.join(directory, "src"), { recursive: true });
  const child = spawn(process.execPath, [entry], { cwd: directory, env: { POMO_TIME_ZONE: "UTC" }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  const closed = once(child, "close");
  child.stdin.write('{"id":"status","type":"status"}\n{"id":"stop","type":"shutdown"}\n');
  assert.deepEqual(await closed, [0, null]);
  const replies = Buffer.concat(chunks).toString().trim().split("\n").map(JSON.parse);
  assert.deepEqual(replies.map(({ id, status }) => [id, status]), [["status", "ok"], ["stop", "stopped"]]);
  assert.ok(fs.existsSync(path.join(directory, ".state/standalone/time-manager/time-manager.sqlite")));
  assert.equal(fs.existsSync(path.join(directory, ".state/live")), false);
});
