const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  run,
  addGoal,
  addGoalMilestone,
  editGoalMilestone,
  deleteGoalMilestone,
} = require("../src/jobs/goals-sync");
const { TimeManagerService } = require("../src/services/time-manager-service");

const SEED = `# [ ] 3-Year Vision: Test vision

Some prose about the vision.

## [ ] 2026: Year goal

- [x] done milestone
- [ ] open milestone

### [ ] Project: Alpha

- [ ] alpha step one

## [ ] 2026: Second year goal

- [ ] second milestone
`;

function createFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-goals-crud-test-"));
  const goalsDir = path.join(dir, "Goals");
  fs.mkdirSync(goalsDir, { recursive: true });
  const goalFile = path.join(goalsDir, "0. Current Goals.md");
  fs.writeFileSync(goalFile, SEED);
  const config = {
    workspaceRoot: dir,
    goalsDir,
    timeManagerDbFile: path.join(dir, "time-manager.sqlite"),
    timeZone: "UTC",
  };
  return { config, goalFile };
}

function goalByTitle(config, title) {
  const service = new TimeManagerService({ config });
  return service.listGoals({ status: "" }).find((goal) => goal.title === title);
}

test("addGoalMilestone appends under the right heading and resyncs the mirror", async () => {
  const { config, goalFile } = createFixture();
  await run(config);
  const goal = goalByTitle(config, "2026: Year goal");
  const updated = await addGoalMilestone(config, { goalId: goal.id, text: "new milestone" });

  const raw = fs.readFileSync(goalFile, "utf8");
  const lines = raw.split("\n");
  const idx = lines.indexOf("- [ ] new milestone");
  assert.ok(idx > lines.indexOf("- [ ] open milestone"), "inserted after existing milestones");
  assert.ok(idx < lines.findIndex((l) => l.startsWith("### ")), "inserted before the next heading");
  assert.ok(updated.milestones.some((m) => m.text === "new milestone" && !m.completed));
});

test("editGoalMilestone rewrites the text and keeps the checkbox state", async () => {
  const { config, goalFile } = createFixture();
  await run(config);
  const goal = goalByTitle(config, "2026: Year goal");
  const done = goal.milestones.find((m) => m.text === "done milestone");
  const updated = await editGoalMilestone(config, { goalId: goal.id, milestoneId: done.id, text: "renamed milestone" });

  const raw = fs.readFileSync(goalFile, "utf8");
  assert.ok(raw.includes("- [x] renamed milestone"), "completed state preserved");
  assert.ok(!raw.includes("done milestone"));
  assert.ok(updated.milestones.some((m) => m.text === "renamed milestone" && m.completed));
});

test("deleteGoalMilestone removes exactly the matching line", async () => {
  const { config, goalFile } = createFixture();
  await run(config);
  const goal = goalByTitle(config, "2026: Year goal");
  const open = goal.milestones.find((m) => m.text === "open milestone");
  const updated = await deleteGoalMilestone(config, { goalId: goal.id, milestoneId: open.id });

  const raw = fs.readFileSync(goalFile, "utf8");
  assert.ok(!raw.includes("- [ ] open milestone"));
  assert.ok(raw.includes("- [x] done milestone"), "sibling milestone untouched");
  assert.ok(raw.includes("- [ ] alpha step one"), "other goal's milestones untouched");
  assert.equal(updated.milestones.length, 1);
});

test("addGoal with a parent inserts a deeper heading at the end of the parent's section", async () => {
  const { config, goalFile } = createFixture();
  await run(config);
  const parent = goalByTitle(config, "2026: Year goal");
  const created = await addGoal(config, { title: "Project: Beta", parentGoalId: parent.id });

  const lines = fs.readFileSync(goalFile, "utf8").split("\n");
  const idx = lines.indexOf("### [ ] Project: Beta");
  assert.ok(idx > lines.indexOf("### [ ] Project: Alpha"), "after existing children");
  assert.ok(idx < lines.indexOf("## [ ] 2026: Second year goal"), "inside the parent section");
  assert.ok(created, "created goal is returned from the mirror");
  assert.equal(created.parentId, parent.id);
  assert.equal(created.status, "active");
});

test("addGoal without a parent appends an H2 that nests under the file's root heading", async () => {
  const { config, goalFile } = createFixture();
  await run(config);
  const vision = goalByTitle(config, "3-Year Vision: Test vision");
  const created = await addGoal(config, { title: "Standalone direction" });

  const raw = fs.readFileSync(goalFile, "utf8");
  assert.ok(raw.trimEnd().endsWith("## [ ] Standalone direction"));
  assert.ok(created);
  assert.equal(created.parentId, vision.id);
});

test("milestone ops reject goals whose ids are unknown", async () => {
  const { config } = createFixture();
  await run(config);
  await assert.rejects(
    () => addGoalMilestone(config, { goalId: "not-a-goal", text: "x" }),
    /Goal not found/,
  );
});
