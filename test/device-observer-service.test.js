const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { DeviceObserverService } = require("../src/services/device-observer-service");
const { DesktopPetService, SEMANTIC_STATES } = require("../src/services/desktop-pet-service");

function createService(now = () => new Date("2026-07-28T15:00:00.000Z")) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-observer-"));
  const service = new DeviceObserverService({
    config: { deviceObserverDbFile: path.join(dir, "observer.sqlite") },
    now,
  });
  return { service, dir };
}

function snapshotPayload(overrides = {}, signals = {}) {
  return {
    schema_version: 1,
    device_id: "fixture-laptop",
    device_kind: "mac",
    observer_version: "0.1.0",
    captured_at: "2026-07-28T14:59:40.000Z",
    signals: {
      idle_seconds: 8,
      screen_locked: false,
      display_state: "on",
      audio_active: false,
      power_source: "battery",
      battery_percent: 52,
      network_context: "home",
      ...signals,
    },
    ...overrides,
  };
}

test("a well-formed snapshot is stored and summarized", () => {
  const { service } = createService();
  const result = service.ingest(snapshotPayload());
  assert.equal(result.ok, true);
  assert.equal(result.deviceId, "fixture-laptop");

  const summary = service.buildAgentSummary({ timerStatus: null });
  assert.equal(summary.presence.value, "active");
  assert.equal(summary.focus_state, "none");
  assert.equal(summary.location_context, "home");
  assert.equal(service.listDevices().length, 1);
});

test("unknown fields are dropped rather than stored", () => {
  const { service } = createService();
  service.ingest(snapshotPayload({}, {
    window_title: "fixture-document.pdf",
    frontmost_app: "Preview",
    wifi_ssid: "Fixture-WiFi",
  }));
  const rows = service.store.listSnapshotsSince("2026-07-01T00:00:00.000Z");
  assert.equal(rows.length, 1);
  const serialized = JSON.stringify(rows[0]);
  assert.ok(!/fixture-document|Preview|Fixture-WiFi/.test(serialized));
});

test("app categories stay unknown until category collection ships", () => {
  const { service } = createService();
  service.ingest(snapshotPayload({}, { activity_category: "coding" }));
  const summary = service.buildAgentSummary({ timerStatus: null });
  assert.equal(summary.activity_category, "unknown");
});

test("malformed snapshots are rejected loudly", () => {
  const { service } = createService();
  assert.throws(() => service.ingest(null), /JSON object/);
  assert.throws(() => service.ingest(snapshotPayload({ device_id: "Fixture Device!" })), /device_id/);
  assert.throws(() => service.ingest(snapshotPayload({ captured_at: "not-a-time" })), /captured_at/);
  assert.throws(() => service.ingest(snapshotPayload({ schema_version: 99 })), /schema_version/);
  assert.throws(
    () => service.ingest(snapshotPayload({ captured_at: "2026-07-28T18:00:00.000Z" })),
    /future/
  );
});

test("two devices are folded into one user timeline", () => {
  const { service } = createService();
  service.ingest(snapshotPayload({ device_id: "fixture-laptop" }, { idle_seconds: 2400, screen_locked: true }));
  service.ingest(snapshotPayload({ device_id: "fixture-desktop" }, { idle_seconds: 4 }));
  const summary = service.buildAgentSummary({ timerStatus: null });
  assert.equal(summary.presence.value, "active");
  assert.equal(summary.primary_active_device, "fixture-desktop");
  assert.equal(summary.data_freshness.devices.length, 2);
});

test("retention pruning removes old snapshots only", () => {
  const { service } = createService();
  // The first ingest also runs a startup prune, so seed the current snapshot
  // first and let the hourly cooldown hold off the next one.
  service.ingest(snapshotPayload());
  service.ingest(snapshotPayload({ captured_at: "2026-07-01T10:00:00.000Z" }));
  assert.equal(service.store.listSnapshotsSince("2026-01-01T00:00:00.000Z").length, 2);

  service.lastPruneMs = 0;
  const removed = service.maybePrune(new Date("2026-07-28T15:00:00.000Z").getTime());
  assert.equal(removed, 1);
  const remaining = service.store.listSnapshotsSince("2026-01-01T00:00:00.000Z");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].captured_at, "2026-07-28T14:59:40.000Z");
});

// --- stable device identity -------------------------------------------------

test("a stable random device id is minted once and reused", () => {
  const { resolveDeviceIdentity } = require("../apps/macos-observer/observer");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-identity-"));
  const identityFile = path.join(dir, "device-observer.json");

  const first = resolveDeviceIdentity({ identityFile, requestedId: "fixture-desktop" });
  assert.match(first.deviceId, /^dev_[0-9a-f]{16}$/);
  assert.equal(first.displayName, "fixture-desktop");

  const second = resolveDeviceIdentity({ identityFile });
  assert.equal(second.deviceId, first.deviceId, "id must survive a restart");

  // Renaming keeps the id, so history stays attached to the same machine.
  const renamed = resolveDeviceIdentity({ identityFile, requestedId: "office-imac" });
  assert.equal(renamed.deviceId, first.deviceId);
  assert.equal(renamed.displayName, "office-imac");

  const stored = JSON.parse(fs.readFileSync(identityFile, "utf8"));
  assert.equal(stored.device_id, first.deviceId);
  assert.equal(stored.display_name, "office-imac");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("two machines with the same hostname get different ids", () => {
  const { resolveDeviceIdentity } = require("../apps/macos-observer/observer");
  const dirs = [
    fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-identity-a-")),
    fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-identity-b-")),
  ];
  const ids = dirs.map((dir) => resolveDeviceIdentity({
    identityFile: path.join(dir, "device-observer.json"),
  }).deviceId);
  assert.notEqual(ids[0], ids[1]);
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("display names replace stable ids in agent-facing output", () => {
  const { service } = createService();
  service.ingest(snapshotPayload({ device_id: "dev_0123456789abcdef", display_name: "fixture-desktop" }));
  const summary = service.buildAgentSummary({ timerStatus: null });
  const serialized = JSON.stringify(summary);
  assert.equal(summary.primary_active_device, "fixture-desktop");
  assert.ok(!serialized.includes("dev_0123456789abcdef"), "raw device id leaked to the agent");
  assert.match(serialized, /fixture-desktop/);
  assert.equal(service.listDevices()[0].deviceId, "dev_0123456789abcdef");
});

test("the explanation trace names devices and separates limiters", () => {
  const { service } = createService();
  service.ingest(snapshotPayload({ device_id: "dev_0123456789abcdef", display_name: "fixture-laptop" }, {
    idle_seconds: 2400,
    screen_locked: true,
  }));
  const explanation = service.explain({ timerStatus: null });
  const presence = explanation.states.find((entry) => entry.state === "presence");
  assert.ok(presence.reason.length > 0);
  assert.ok(!JSON.stringify(explanation).includes("dev_0123456789abcdef"));
  assert.equal(explanation.devices[0].device_id, "fixture-laptop");
});

// --- desktop pet semantic layer --------------------------------------------

function fakeAdapter() {
  const calls = [];
  return {
    calls,
    id: "fake",
    isAvailable: () => true,
    async status() {
      return { appRunning: true };
    },
    async react(reaction) {
      calls.push({ kind: "react", reaction });
    },
    async say(message, reaction) {
      calls.push({ kind: "say", message, reaction });
    },
  };
}

test("every semantic state maps to a reaction the desktop framework accepts", () => {
  const { OPENPETS_REACTIONS } = require("../src/adapters/desktop-pet/openpets");
  for (const [name, spec] of Object.entries(SEMANTIC_STATES)) {
    assert.ok(OPENPETS_REACTIONS.has(spec.reaction), `${name} maps to an unknown reaction`);
  }
});

test("silent expression animates without speaking", async () => {
  const adapter = fakeAdapter();
  const pet = new DesktopPetService({ adapter });
  const result = await pet.express({ state: "gentle_nudge", message: "time for a break", silent: true });
  assert.equal(result.delivered, true);
  assert.equal(result.spoke, false);
  assert.deepEqual(adapter.calls, [{ kind: "react", reaction: "waving" }]);
});

test("a bubble the framework would reject degrades to a silent reaction", async () => {
  const adapter = fakeAdapter();
  const pet = new DesktopPetService({ adapter });
  const result = await pet.express({ state: "waiting", message: "check https://example.com/report.pdf" });
  assert.equal(result.delivered, true);
  assert.equal(result.spoke, false);
  assert.equal(result.bubbleRejected, true);
  assert.equal(adapter.calls[0].kind, "react");
});

test("a missing desktop app is a normal answer, not a thrown error", async () => {
  const pet = new DesktopPetService({ adapter: null });
  const result = await pet.express({ state: "quiet_company" });
  assert.equal(result.delivered, false);
  assert.match(result.reason, /disabled/);
  const status = await pet.getStatus();
  assert.equal(status.available, false);
});

test("unknown semantic states are rejected instead of guessed", async () => {
  const pet = new DesktopPetService({ adapter: fakeAdapter() });
  await assert.rejects(() => pet.express({ state: "angry" }), /unknown pet state/);
});

test("the offline default expression follows presence and focus", () => {
  assert.equal(
    DesktopPetService.chooseStateForSummary({ presence: { value: "away" }, focusState: { value: "none" } }),
    "waiting"
  );
  assert.equal(
    DesktopPetService.chooseStateForSummary({ presence: { value: "active" }, focusState: { value: "pomodoro_active" } }),
    "focused_together"
  );
  assert.equal(
    DesktopPetService.chooseStateForSummary({ presence: { value: "unknown" }, focusState: { value: "none" } }),
    "quiet_company"
  );
});
