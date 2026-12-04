const test = require("node:test");
const assert = require("node:assert/strict");

const { buildEnergyOverview, buildRecoveryContext } = require("../src/services/energy-overview");

test("energy overview exposes subjective energy, recovery, and observed peak hours", () => {
  const health = [{
    date: "2026-07-16",
    deep_sleep_min: 74,
    light_sleep_min: 206,
    rem_sleep_min: 90,
    hrv: 42.55,
    rhr: 63,
    steps: 1343,
    source: "google_health",
    updated_at: "2026-07-17T04:12:34Z",
  }];
  const latestEnergy = { id: "energy-1", level: "low", recordedAt: "2026-07-17T04:35:00Z" };
  const service = {
    resolveTimeZone: () => "America/New_York",
    getHealthLogRange: () => health,
    getLatestEnergyCheckin: () => latestEnergy,
    listEnergyCheckins: () => [latestEnergy],
    store: { getAllPatterns: () => ({ peak_hour: { top: [14, 15, 13] } }) },
  };

  const result = buildEnergyOverview({
    service,
    now: new Date("2026-07-17T05:00:00Z"),
  });

  assert.equal(result.latestEnergy.level, "low");
  assert.equal(result.recovery.status, "fallback");
  assert.equal(result.recovery.sleepMinutes, 370);
  assert.equal(result.recovery.pacing, "moderate");
  assert.equal(result.recovery.baselineReady, false);
  assert.deepEqual(result.peakHours, [14, 15, 13]);
});

test("same-day steps-only row does not mask the last day with recovery signals", () => {
  const health = [
    {
      date: "2026-07-18",
      deep_sleep_min: 102,
      light_sleep_min: 197,
      rem_sleep_min: 97,
      hrv: 27.4,
      rhr: 65,
      steps: 9574,
      source: "google_health",
      updated_at: "2026-07-19T00:05:22Z",
    },
    {
      date: "2026-07-19",
      steps: 167,
      source: "google_health",
      updated_at: "2026-07-19T12:22:43Z",
    },
  ];
  const service = {
    resolveTimeZone: () => "America/New_York",
    getHealthLogRange: () => health,
    getLatestEnergyCheckin: () => null,
    listEnergyCheckins: () => [],
    store: { getAllPatterns: () => ({}) },
  };

  const result = buildEnergyOverview({
    service,
    now: new Date("2026-07-19T15:00:00Z"),
  });

  assert.equal(result.recovery.date, "2026-07-18");
  assert.equal(result.recovery.status, "fallback");
  assert.equal(result.recovery.hrv, 27.4);
  assert.equal(result.recovery.rhr, 65);
  assert.equal(result.health.length, 2);
});

test("recovery context uses personal HRV and RHR baselines after five prior days", () => {
  const rows = [1, 2, 3, 4, 5].map((day) => ({
    date: `2026-07-0${day}`,
    hrv: 60,
    rhr: 55,
    deep_sleep_min: 90,
    light_sleep_min: 250,
    rem_sleep_min: 100,
  }));
  const latest = {
    date: "2026-07-06",
    hrv: 40,
    rhr: 62,
    deep_sleep_min: 90,
    light_sleep_min: 250,
    rem_sleep_min: 100,
  };

  const result = buildRecoveryContext({ today: "2026-07-06", rows: [...rows, latest], latest });

  assert.equal(result.baselineReady, true);
  assert.equal(result.pacing, "lower");
  assert.deepEqual(result.signals, ["hrv_below_baseline", "rhr_above_baseline"]);
  assert.equal(result.hrvBaseline, 60);
  assert.equal(result.rhrBaseline, 55);
});

test("recovery context reports missing rather than guessing", () => {
  assert.deepEqual(buildRecoveryContext({ today: "2026-07-17", rows: [], latest: null }), {
    status: "missing",
    date: null,
    sampleDays: 0,
    baselineReady: false,
    pacing: "unknown",
    signals: [],
  });
});
