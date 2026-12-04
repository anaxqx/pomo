const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ingestHabitEventPayload,
  ingestSemanticLocationPayload,
  ingestWeatherRiskPayload,
} = require("../src/app/semantic-location-ingest-server");

function makeService() {
  return {
    calls: [],
    appendObservation(input) {
      this.calls.push(input);
      return {
        point: { id: "point-1", placeTag: input.placeTag, action: input.action, timestamp: input.timestamp },
        currentStay: { placeTag: input.placeTag },
        movementEvent: null,
      };
    },
  };
}

test("semantic ingest accepts only an authorized coarse place event", () => {
  const service = makeService();
  const result = ingestSemanticLocationPayload({
    service,
    token: "secret",
    authorization: "Bearer secret",
    bodyText: JSON.stringify({ placeTag: "home", action: "arrive", capturedAt: "2026-08-05T12:00:00-04:00" }),
  });
  assert.equal(result.statusCode, 202);
  assert.equal(result.body.privacyMode, "semantic_places_only");
  assert.equal(service.calls.length, 1);
  assert.deepEqual(Object.keys(service.calls[0]).sort(), ["action", "placeTag", "receivedAt", "timestamp"]);
});

test("semantic ingest rejects coordinates and addresses before storage", () => {
  for (const payload of [
    { placeTag: "home", action: "arrive", latitude: 1, longitude: 2 },
    { placeTag: "home", action: "arrive", address: "private" },
    { placeTag: "home", action: "arrive", location: { latitude: 1, longitude: 2 } },
    { placeTag: "home", action: "arrive", geohash: "private" },
  ]) {
    const service = makeService();
    const result = ingestSemanticLocationPayload({
      service,
      token: "secret",
      authorization: "Bearer secret",
      bodyText: JSON.stringify(payload),
    });
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.error, "precise_location_not_accepted");
    assert.equal(service.calls.length, 0);
  }
});

test("semantic ingest rejects device metadata and invalid authorization", () => {
  const service = makeService();
  const extra = ingestSemanticLocationPayload({
    service,
    token: "secret",
    authorization: "Bearer secret",
    bodyText: JSON.stringify({ placeTag: "home", action: "arrive", deviceName: "Fixture Phone" }),
  });
  assert.equal(extra.statusCode, 400);
  assert.equal(extra.body.error, "unsupported_fields");
  const unauthorized = ingestSemanticLocationPayload({
    service,
    token: "secret",
    authorization: "Bearer wrong",
    bodyText: JSON.stringify({ placeTag: "home", action: "arrive" }),
  });
  assert.equal(unauthorized.statusCode, 401);
  assert.equal(service.calls.length, 0);
});

test("weather ingest accepts risk labels only and never a forecast or location", () => {
  const calls = [];
  const service = {
    accept(input) {
      calls.push(input);
      return {
        privacyMode: "risk_labels_only",
        acceptedRisks: input.risks,
        notifyRisks: input.risks,
        notificationText: "bring umbrella",
        acceptedAt: input.timestamp,
      };
    },
  };
  const accepted = ingestWeatherRiskPayload({
    service,
    token: "secret",
    authorization: "Bearer secret",
    bodyText: JSON.stringify({ risks: ["rain_soon", "uv_protection"], capturedAt: "2026-08-05T12:00:00-04:00" }),
  });
  assert.equal(accepted.statusCode, 202);
  assert.equal(accepted.body.privacyMode, "risk_labels_only");
  assert.deepEqual(calls[0].risks, ["rain_soon", "uv_protection"]);

  for (const payload of [
    { risks: ["rain_soon"], latitude: 35 },
    { risks: ["rain_soon"], address: "private" },
    { risks: ["rain_soon"], forecast: "rain at home" },
    { risks: ["rain_soon"], deviceName: "Fixture Phone" },
  ]) {
    const rejected = ingestWeatherRiskPayload({
      service,
      token: "secret",
      authorization: "Bearer secret",
      bodyText: JSON.stringify(payload),
    });
    assert.equal(rejected.statusCode, 400);
  }
  assert.equal(calls.length, 1);
});

test("habit ingest accepts a fixed event label and rejects app or browsing metadata", () => {
  const calls = [];
  const service = {
    accept(input) {
      calls.push(input);
      return {
        privacyMode: "habit_labels_only",
        acceptedEvent: input.event,
        habit: "学语言",
        date: "2026-08-06",
        streak: 5,
        duplicate: false,
        notificationText: "✅ 学语言已打卡 · 🔥 5 天",
      };
    },
  };
  const accepted = ingestHabitEventPayload({
    service,
    token: "secret",
    authorization: "Bearer secret",
    bodyText: JSON.stringify({ event: "language_done", capturedAt: "2026-08-06T12:00:00-04:00" }),
  });
  assert.equal(accepted.statusCode, 202);
  assert.equal(accepted.body.privacyMode, "habit_labels_only");
  assert.equal(accepted.body.streak, 5);
  assert.deepEqual(calls, [{ event: "language_done", timestamp: "2026-08-06T12:00:00-04:00" }]);

  for (const payload of [
    { event: "language_done", app: "Duolingo" },
    { event: "reading_done", url: "https://private.example" },
    { event: "workout_done", deviceName: "Fixture Phone" },
    { event: "bible_done", location: "home" },
  ]) {
    const rejected = ingestHabitEventPayload({
      service,
      token: "secret",
      authorization: "Bearer secret",
      bodyText: JSON.stringify(payload),
    });
    assert.equal(rejected.statusCode, 400);
  }
  assert.equal(calls.length, 1);
});
