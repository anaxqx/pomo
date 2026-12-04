const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { LifeSystemService } = require("../src/services/life-system-service");

function createService() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-life-system-"));
  let now = new Date("2026-07-31T16:00:00.000Z");
  return {
    workspaceRoot,
    filePath: path.join(workspaceRoot, "00-identity", "life-system.json"),
    service: new LifeSystemService({ config: {}, now: () => now }),
    setNow(value) {
      now = new Date(value);
    },
  };
}

test("life system starts compact and writes calibration atomically", () => {
  const { service, workspaceRoot, filePath } = createService();
  const initial = service.summary({ workspaceRoot });
  assert.equal(initial.calibration.status, "needed");
  assert.equal(fs.existsSync(filePath), false);

  const updated = service.updateCalibration({
    workspaceRoot,
    calibration: {
      status: "ready",
      reminderStyle: "Offer one short reminder",
      proactiveAreas: ["Stretch", "Inventory", "Stretch"],
      doNotTrack: ["Window titles"],
    },
  });

  assert.equal(fs.existsSync(filePath), true);
  assert.equal(updated.calibration.status, "ready");
  assert.deepEqual(updated.calibration.proactiveAreas, ["Stretch", "Inventory"]);
  assert.deepEqual(updated.calibration.doNotTrack, ["Window titles"]);
  assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).version, 1);
  assert.equal(fs.readdirSync(path.dirname(filePath)).some((name) => name.endsWith(".tmp")), false);
});

test("life system keeps projects separate from external curriculum details", () => {
  const { service, workspaceRoot } = createService();
  const result = service.updateProject({
    workspaceRoot,
    project: {
      id: "paper-folding",
      title: "Paper folding",
      kind: "learning",
      status: "waiting_external_plan",
      goal: "Learn to fold a cardboard display stand",
      externalSystem: "Fixture instructions",
      berryRole: ["Track next step", "Share reminders", "Track next step"],
      durableFields: ["currentTemplate", "weakFold", "nextReview"],
      notes: "Keep a short progress note.",
    },
  });

  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].status, "waiting_external_plan");
  assert.deepEqual(result.projects[0].berryRole, ["Track next step", "Share reminders"]);
  assert.match(result.projects[0].notes, /progress note/);
});

test("media log deduplicates by kind and title and keeps reflections optional", () => {
  const { service, workspaceRoot, setNow } = createService();
  const first = service.upsertMedia({
    workspaceRoot,
    media: { kind: "movie", title: "The Sample Display", status: "queued" },
  });
  assert.equal(first.media.queued.length, 1);

  setNow("2026-08-02T02:00:00.000Z");
  const completed = service.upsertMedia({
    workspaceRoot,
    media: {
      kind: "movie",
      title: "The Sample Display",
      status: "completed",
      lastingImpression: "The display used a blue paper backdrop.",
    },
  });

  assert.equal(completed.media.totalItems, 1);
  assert.equal(completed.media.recentCompleted[0].finishedAt, "2026-08-02");
  assert.equal(completed.media.recentCompleted[0].changedView, "");
});

test("invalid life system JSON fails without overwriting it", () => {
  const { service, workspaceRoot, filePath } = createService();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "{broken\n", "utf8");
  assert.throws(() => service.summary({ workspaceRoot }), /Life system file is invalid/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "{broken\n");
});
