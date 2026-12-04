const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { WeatherRiskService } = require("../src/services/weather-risk-service");

test("weather risk service emits one compact combined reminder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "weather-risk-"));
  const filePath = path.join(dir, "state.json");
  const service = new WeatherRiskService({
    filePath,
    now: () => new Date("2026-08-05T16:00:00.000Z"),
  });
  const result = service.accept({ risks: ["rain_soon", "uv_protection"] });
  assert.deepEqual(result.notifyRisks, ["rain_soon", "uv_protection"]);
  assert.match(result.notificationText, /关窗/);
  assert.match(result.notificationText, /带伞/);
  assert.match(result.notificationText, /带伞/);
  assert.match(result.notificationText, /防晒/);
  const raw = JSON.stringify(JSON.parse(fs.readFileSync(filePath, "utf8")));
  assert.doesNotMatch(raw, /latitude|longitude|address|forecast|temperature|device/i);
});

test("weather risk service deduplicates repeated labels and allows later rain", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "weather-risk-"));
  const filePath = path.join(dir, "state.json");
  let now = new Date("2026-08-05T16:00:00.000Z");
  const service = new WeatherRiskService({ filePath, now: () => now });
  service.accept({ risks: ["rain_soon"] });
  now = new Date("2026-08-05T17:00:00.000Z");
  assert.equal(service.accept({ risks: ["rain_soon"] }).notificationText, "");
  now = new Date("2026-08-05T20:01:00.000Z");
  assert.match(service.accept({ risks: ["rain_soon"] }).notificationText, /带伞/);
});

test("weather risk service rejects raw or unknown weather descriptions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "weather-risk-"));
  const service = new WeatherRiskService({ filePath: path.join(dir, "state.json") });
  assert.throws(() => service.accept({ risks: ["rain at 123 Main Street"] }), /allowed weather risk/);
  assert.throws(() => service.accept({ risks: ["rain_soon", "raw forecast"] }), /allowed weather risk/);
  assert.throws(() => service.accept({ risks: [] }), /allowed weather risk/);
});
