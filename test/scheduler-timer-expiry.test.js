const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { maybeAdvanceElapsedSession } = require("../src/jobs/scheduler");
const { TimeManagerService } = require("../src/services/time-manager-service");

test("scheduler expiry delegates to the authoritative server transition", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-scheduler-expiry-"));
  let now = new Date("2026-07-24T14:00:00.000Z");
  const config = {
    timeManagerDbFile: path.join(dir, "time-manager.sqlite"),
    timeZone: "America/New_York",
  };
  const service = new TimeManagerService({ config, now: () => now });
  service.startSession({ mode: "pomo", plannedMinutes: 25 });

  now = new Date("2026-07-24T14:25:01.000Z");
  const result = maybeAdvanceElapsedSession(config, { service });

  assert.equal(result.transitioned, true);
  assert.equal(result.stopped.endAt, "2026-07-24T14:25:00.000Z");
  assert.equal(service.getStatus().state, "idle");
});
