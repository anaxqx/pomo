const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createWeatherCheckState,
  maybeRunScheduledWeatherCheck,
  normalizeCheckTimes,
} = require("../src/jobs/weather-check");
const { WeatherRiskService } = require("../src/services/weather-risk-service");

// 12:30 UTC == 08:30 in America/New_York (2026-08-17 is EDT, UTC-4).
const MORNING_UTC = "2026-08-17T12:30:00.000Z";
const EVENING_UTC = "2026-08-17T20:30:00.000Z"; // 16:30 local

function createHarness({ advice, failFetch = false, rainAtLocal = "", rainDurationHours = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-weather-check-"));
  const clock = { now: new Date(MORNING_UTC) };
  const outlookCalls = [];
  const outlookService = {
    async getOutlook({ mode, horizonHours }) {
      outlookCalls.push({ mode, horizonHours });
      if (failFetch) {
        throw new Error("weather_provider_unavailable");
      }
      return {
        advice: advice || { closeWindows: false, bringUmbrella: false, useSunProtection: false },
        nextEightHours: { firstLikelyRainAtLocal: rainAtLocal, likelyRainDurationHours: rainDurationHours },
      };
    },
  };
  const riskService = new WeatherRiskService({
    filePath: path.join(dir, "weather-risk-state.json"),
    now: () => clock.now,
  });
  const notifications = [];
  const config = {
    timeZone: "America/New_York",
    weatherCheckTimes: ["08:30@8", "16:30@2"],
  };
  const state = createWeatherCheckState();
  const run = () => maybeRunScheduledWeatherCheck(config, {
    outlookService,
    riskService,
    state,
    now: () => clock.now,
    onNotification: (payload) => notifications.push(payload),
  });
  return { clock, run, state, notifications, outlookCalls, config };
}

test("a due slot with rain advice sends one notification and marks the slot", async () => {
  const { run, notifications, outlookCalls } = createHarness({
    advice: { closeWindows: true, bringUmbrella: true, useSunProtection: false },
  });

  const result = await run();
  assert.equal(result.ran, true);
  assert.equal(result.slot, "08:30");
  assert.deepEqual(result.risks, ["rain_soon"]);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].notification.notificationText, /下雨/);

  // Same minute again: slot already ran today.
  const second = await run();
  assert.equal(second.ran, false);
  assert.equal(outlookCalls.length, 1);
});

test("each slot asks for its own look-ahead window", async () => {
  const { clock, run, outlookCalls } = createHarness();

  await run();
  assert.deepEqual(outlookCalls[0], { mode: "departure", horizonHours: 8 });

  clock.now = new Date(EVENING_UTC);
  const evening = await run();
  assert.equal(evening.slot, "16:30");
  assert.equal(evening.horizonHours, 2);
  assert.deepEqual(outlookCalls[1], { mode: "departure", horizonHours: 2 });
});

test("a known rain hour becomes a concrete clock time in the message", async () => {
  const { run, notifications } = createHarness({
    advice: { closeWindows: true, bringUmbrella: true, useSunProtection: false },
    rainAtLocal: "2026-08-17T17:00",
    rainDurationHours: 2,
  });

  await run();
  assert.match(notifications[0].notification.notificationText, /17:00 前后可能下雨/);
  assert.match(notifications[0].notification.notificationText, /预计持续约 2 小时/);
});

test("no risks means a silent run with zero notifications", async () => {
  const { run, notifications } = createHarness();
  const result = await run();
  assert.equal(result.ran, true);
  assert.deepEqual(result.risks, []);
  assert.equal(notifications.length, 0);
});

test("outside every slot window nothing runs", async () => {
  const { clock, run, outlookCalls } = createHarness();
  clock.now = new Date("2026-08-17T17:00:00.000Z"); // 13:00 local
  const result = await run();
  assert.equal(result.ran, false);
  assert.equal(outlookCalls.length, 0);
});

test("a provider failure leaves the slot due and retries after spacing", async () => {
  const { clock, run, state } = createHarness({ failFetch: true });
  await assert.rejects(run(), /weather_provider_unavailable/);
  assert.equal(state.lastRunDateBySlot["08:30"], undefined);

  // Immediately after the failure the retry spacing suppresses another fetch.
  const suppressed = await run();
  assert.equal(suppressed.ran, false);
  assert.equal(suppressed.reason, "retry_spacing");

  // Five minutes later (still inside the grace window) it tries again.
  clock.now = new Date(Date.parse(MORNING_UTC) + 5 * 60 * 1000 + 1000);
  await assert.rejects(run(), /weather_provider_unavailable/);
});

test("after the grace window the slot is skipped for the day", async () => {
  const { clock, run } = createHarness({
    advice: { closeWindows: true, bringUmbrella: true, useSunProtection: false },
  });
  clock.now = new Date(Date.parse(MORNING_UTC) + 50 * 60 * 1000); // 08:40 local
  const result = await run();
  assert.equal(result.ran, false);
});

test("uv advice maps to uv_protection", async () => {
  const { run } = createHarness({
    advice: { closeWindows: false, bringUmbrella: false, useSunProtection: true },
  });
  const result = await run();
  assert.deepEqual(result.risks, ["uv_protection"]);
});

test("rain takes priority over UV so the commute warning stays focused", async () => {
  const { run } = createHarness({
    advice: { closeWindows: true, bringUmbrella: true, useSunProtection: true },
  });
  const result = await run();
  assert.deepEqual(result.risks, ["rain_soon"]);
});

test("normalizeCheckTimes parses per-slot horizons and drops malformed entries", () => {
  assert.deepEqual(
    normalizeCheckTimes(["08:30@8", "26:00", "nope", "16:30@2", "7:05"]),
    [
      { time: "08:30", horizonHours: 8 },
      { time: "16:30", horizonHours: 2 },
      { time: "07:05", horizonHours: 8 },
    ]
  );
  assert.deepEqual(normalizeCheckTimes(undefined), []);
});

test("normalizeCheckTimes clamps absurd horizons and ignores duplicate times", () => {
  assert.deepEqual(
    normalizeCheckTimes(["08:30@99", "08:30@2", "09:00@0"]),
    [
      { time: "08:30", horizonHours: 24 },
      { time: "09:00", horizonHours: 1 },
    ]
  );
});
