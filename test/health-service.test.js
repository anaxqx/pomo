const test = require("node:test");
const assert = require("node:assert/strict");

const { HealthService } = require("../src/services/health-service");

function makeHealthService() {
  const service = new HealthService({
    config: {
      googleHealthTokenFile: "/tmp/unused-google-health-token.json",
      googleHealthClientId: "client",
      googleHealthClientSecret: "secret",
    },
  });
  service.getAccessToken = async () => "token";
  return service;
}

test("Google Health daily rollup sends a closed-open CivilDateTime range", async () => {
  const service = makeHealthService();
  let request = null;
  service.apiPost = async (url, body, accessToken) => {
    request = { url, body: JSON.parse(body), accessToken };
    return { rollupDataPoints: [] };
  };

  await service.fetchDailyRollup("steps", "2026-07-16");

  assert.match(request.url, /users\/me\/dataTypes\/steps\/dataPoints:dailyRollUp$/);
  assert.equal(request.accessToken, "token");
  assert.deepEqual(request.body.range.start, {
    date: { year: 2026, month: 7, day: 16 },
    time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 },
  });
  assert.deepEqual(request.body.range.end, {
    date: { year: 2026, month: 7, day: 17 },
    time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 },
  });
});

test("Google Health daily lists are unfiltered; sleep keeps its bounded filter", async () => {
  // The real API rejects dataPoints filters on daily-* types with
  // INVALID_DATA_POINT_FILTER_DATA_TYPE_RESTRICTION (verified in production
  // 2026-07-18 — a filter here silently broke HRV/RHR/SpO2 sync for weeks).
  // Daily lists must stay unfiltered; parseHealthData picks the date client-side.
  const service = makeHealthService();
  const urls = [];
  service.apiGet = async (url) => {
    urls.push(new URL(url));
    return { dataPoints: [] };
  };

  await service.fetchDailyList("daily-heart-rate-variability", "2026-07-16");
  await service.fetchSleepPoints("2026-07-16");

  assert.equal(urls[0].searchParams.get("pageSize"), "14");
  assert.equal(urls[0].searchParams.get("filter"), null);
  assert.equal(urls[1].searchParams.get("pageSize"), "25");
  assert.equal(
    urls[1].searchParams.get("filter"),
    'sleep.interval.civil_end_time >= "2026-07-16" AND sleep.interval.civil_end_time < "2026-07-17"',
  );
});
