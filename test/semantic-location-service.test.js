const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { SemanticLocationService } = require("../src/services/semantic-location-service");

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-location-"));
  const filePath = path.join(dir, "locations.json");
  let now = new Date("2026-08-05T17:00:00.000Z");
  const service = new SemanticLocationService({
    config: { storeFile: filePath, allowedPlaces: ["home", "work", "transit", "other", "unknown"], timeZone: "America/New_York" },
    now: () => now,
  });
  return { service, filePath, setNow: (value) => { now = new Date(value); } };
}

test("semantic location stores only coarse places and survives reload", () => {
  const { service, filePath, setNow } = makeService();
  service.appendObservation({ placeTag: "home", action: "arrive", timestamp: "2026-08-05T12:00:00-04:00" });
  setNow("2026-08-05T17:00:00.000Z");
  service.appendObservation({ placeTag: "home", action: "leave", timestamp: "2026-08-05T13:00:00-04:00" });
  service.appendObservation({ placeTag: "work", action: "arrive", timestamp: "2026-08-05T13:20:00-04:00" });

  const snapshot = service.getSnapshot({ stayLimit: 5, moveLimit: 5 });
  assert.equal(snapshot.privacyMode, "semantic_places_only");
  assert.equal(snapshot.currentStay.placeTag, "work");
  assert.deepEqual(snapshot.recentStays.map((stay) => stay.placeTag), ["transit", "home"]);
  assert.deepEqual(snapshot.recentMovementEvents.map((event) => event.toPlaceTag), ["work", "transit", "home"]);

  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  assertNoPreciseLocation(raw);
  const reloaded = new SemanticLocationService({
    config: { storeFile: filePath, allowedPlaces: ["home", "work", "transit", "other", "unknown"] },
  });
  assert.equal(reloaded.getCurrentStayForOutput().placeTag, "work");
});

test("semantic location rejects arbitrary or address-like place labels", () => {
  const { service } = makeService();
  assert.throws(
    () => service.appendObservation({ placeTag: "123 Main Street", action: "arrive" }),
    /allowed semantic place/
  );
  assert.throws(
    () => service.appendObservation({ placeTag: "home", action: "teleport" }),
    /action must be/
  );
});

test("summary exposes durations by semantic place without coordinates", () => {
  const { service } = makeService();
  service.appendObservation({ placeTag: "home", action: "arrive", timestamp: "2026-08-05T12:00:00-04:00" });
  service.appendObservation({ placeTag: "home", action: "leave", timestamp: "2026-08-05T13:00:00-04:00" });
  const summary = service.getSummary({ range: "day" });
  assert.equal(summary.privacyMode, "semantic_places_only");
  assert.ok(summary.knownPlaces.some((place) => place.placeTag === "home"));
  assertNoPreciseLocation(summary);
});

test("loading a legacy precise store strips sensitive fields without retaining a backup", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-location-legacy-"));
  const filePath = path.join(dir, "locations.json");
  fs.writeFileSync(filePath, JSON.stringify({
    currentStay: {
      id: "legacy-home",
      placeTag: "home",
      enteredAt: "2026-08-05T12:00:00.000Z",
      lastSeenAt: "2026-08-05T13:00:00.000Z",
      centerLat: 11.125,
      centerLng: 22.375,
      address: "private",
      sampleCount: 2,
    },
    recentStays: [],
    recentMovementEvents: [],
  }));
  const service = new SemanticLocationService({
    config: { storeFile: filePath, allowedPlaces: ["home", "work", "transit", "other", "unknown"] },
  });
  assert.equal(service.getCurrentStayForOutput().placeTag, "home");
  assertNoPreciseLocation(JSON.parse(fs.readFileSync(filePath, "utf8")));
});

function assertNoPreciseLocation(value) {
  const forbidden = new Set([
    "latitude", "longitude", "lat", "lng", "lon", "address", "centerLat", "centerLng",
    "fromCenterLat", "fromCenterLng", "toCenterLat", "toCenterLng", "distanceMeters",
    "coordinates", "location", "postalAddress", "horizontalAccuracy", "horizontalAccuracyMeters",
    "accuracy", "altitude", "speed", "course", "floor", "region", "geohash",
    "remoteAddress", "userAgent", "deviceName", "shortcutName", "notes",
  ]);
  walk(value, (key) => assert.equal(forbidden.has(key), false, `forbidden field persisted: ${key}`));
}

function walk(value, visit) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    visit(key);
    walk(child, visit);
  }
}
