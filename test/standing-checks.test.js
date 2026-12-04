const test = require("node:test");
const assert = require("node:assert/strict");

const { resolveDueChecks, FIRE_WINDOW_MINUTES } = require("../src/jobs/standing-checks");

const TZ = "America/New_York";

// 2026-07-18 EDT (UTC-4): 04:31Z = 00:31 local
function nyDate(isoUtc) {
  return new Date(isoUtc);
}

function resolve(nowUtc, overrides = {}) {
  return resolveDueChecks({
    now: nyDate(nowUtc),
    timeZone: TZ,
    bedtimeTime: "00:30",
    morningTime: "09:30",
    ...overrides,
  });
}

test("bedtime check fires just after its target time", () => {
  const due = resolve("2026-07-18T04:31:00Z");
  assert.deepEqual(due.map((check) => check.kind), ["event:bedtime_check"]);
  assert.equal(due[0].cooldownKey, "event:bedtime_check:2026-07-18");
  assert.equal(due[0].targetTime, "00:30");
});

test("bedtime check does not fire before its target time", () => {
  assert.deepEqual(resolve("2026-07-18T04:29:00Z"), []);
});

test("checks do not fire outside the bounded window (no stale fires at noon)", () => {
  const noonLocal = "2026-07-18T16:00:00Z"; // 12:00 local
  assert.deepEqual(resolve(noonLocal), []);
  const justPastWindow = new Date(Date.UTC(2026, 6, 18, 4, 30 + FIRE_WINDOW_MINUTES, 0));
  assert.deepEqual(resolve(justPastWindow.toISOString()), []);
});

test("morning check fires within its window", () => {
  const due = resolve("2026-07-18T13:45:00Z"); // 09:45 local
  assert.deepEqual(due.map((check) => check.kind), ["event:morning_check"]);
  assert.equal(due[0].cooldownKey, "event:morning_check:2026-07-18");
});

test("invalid or disabled times are ignored", () => {
  assert.deepEqual(resolve("2026-07-18T04:31:00Z", { bedtimeTime: "off", morningTime: "" }), []);
  assert.deepEqual(resolve("2026-07-18T04:31:00Z", { bedtimeTime: "25:99", morningTime: "banana" }), []);
});

test("cooldown key is date-scoped so each local date fires once", () => {
  const day1 = resolve("2026-07-18T04:31:00Z");
  const day2 = resolve("2026-07-19T04:31:00Z");
  assert.notEqual(day1[0].cooldownKey, day2[0].cooldownKey);
});
