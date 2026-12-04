const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  computeHabitStreaks,
  readDailyHabits,
  updateDailyHabits,
  parseDailyHabitsMarkdown,
} = require("../src/app/time-manager-server");
const {
  HabitsService,
  addDailyHabit,
} = require("../src/services/habits-service");

function row(date, values) {
  return { date, values };
}

test("streak counts consecutive ✓ days ending at target date", () => {
  const rows = [
    row("2026-07-16", { "读书": "✓" }),
    row("2026-07-17", { "读书": "✓" }),
    row("2026-07-18", { "读书": "✓" }),
  ];
  const streaks = computeHabitStreaks(rows, ["读书"], "2026-07-18");
  assert.equal(streaks["读书"], 3);
});

test("an unfilled today falls back to yesterday's streak", () => {
  const rows = [
    row("2026-07-17", { "锻炼": "✓" }),
    row("2026-07-18", { "锻炼": "✓" }),
  ];
  assert.equal(computeHabitStreaks(rows, ["锻炼"], "2026-07-19")["锻炼"], 2);
});

test("✗ on today resets the streak, — on today falls back to yesterday", () => {
  assert.equal(computeHabitStreaks([
    row("2026-07-17", { "早起": "✓" }),
    row("2026-07-18", { "早起": "✗" }),
  ], ["早起"], "2026-07-18")["早起"], 0);
  assert.equal(computeHabitStreaks([
    row("2026-07-17", { "早起": "✓" }),
    row("2026-07-18", { "早起": "—" }),
  ], ["早起"], "2026-07-18")["早起"], 1);
});

test("a missing date row breaks the streak", () => {
  const rows = [
    row("2026-07-14", { "圣经": "✓" }),
    row("2026-07-16", { "圣经": "✓" }),
    row("2026-07-17", { "圣经": "✓" }),
  ];
  assert.equal(computeHabitStreaks(rows, ["圣经"], "2026-07-17")["圣经"], 2);
});

test("rows may arrive in any order", () => {
  const rows = [
    row("2026-07-18", { "读书": "✓" }),
    row("2026-07-16", { "读书": "✓" }),
    row("2026-07-17", { "读书": "✓" }),
  ];
  assert.equal(computeHabitStreaks(rows, ["读书"], "2026-07-18")["读书"], 3);
});

test("habits with no ✓ anywhere have streak 0", () => {
  assert.equal(computeHabitStreaks([], ["读书"], "2026-07-18")["读书"], 0);
});

const SAMPLE_MARKDOWN = `# Daily Habits Tracker

## Habits

| Habit | Purpose |
| ----- | ------- |
| 读书 | Reading |

## Streak Log

| Date | 读书 | 锻炼 | Notes |
| ---- | --- | --- | ----- |
| 2026-07-16 | ✓ | — | walked |
| 2026-07-17 | ✓ | ✓ |  |

Legend: ✓ done · ✗ missed · — not tracked
| 2026-07-18 | ✓ | ✗ | out of order row |
`;

test("readDailyHabits reports per-habit streaks from the markdown log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-streak-"));
  const habitsFile = path.join(dir, "daily-habits.md");
  fs.writeFileSync(habitsFile, SAMPLE_MARKDOWN, "utf8");
  try {
    const result = readDailyHabits({ habitsFile, date: "2026-07-18" });
    const byKey = Object.fromEntries(result.items.map((item) => [item.key, item]));
    assert.equal(byKey["读书"].streak, 3);
    assert.equal(byKey["锻炼"].streak, 0);
    assert.equal(byKey["读书"].value, "✓");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("updateDailyHabits inserts a new date row above the legend line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-upsert-"));
  const habitsFile = path.join(dir, "daily-habits.md");
  fs.writeFileSync(habitsFile, SAMPLE_MARKDOWN, "utf8");
  try {
    const result = updateDailyHabits({ habitsFile, date: "2026-07-19", patch: { values: { "读书": "✓" } } });
    assert.equal(result.items.find((item) => item.key === "读书").streak, 4);
    const lines = fs.readFileSync(habitsFile, "utf8").split("\n");
    const rowIndex = lines.findIndex((line) => line.startsWith("| 2026-07-19"));
    const legendIndex = lines.findIndex((line) => line.startsWith("Legend:"));
    assert.ok(rowIndex >= 0 && rowIndex < legendIndex, `new row (line ${rowIndex}) should sit above the legend (line ${legendIndex})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseDailyHabitsMarkdown picks up rows after the legend line", () => {
  const parsed = parseDailyHabitsMarkdown(SAMPLE_MARKDOWN);
  assert.deepEqual(parsed.rows.map((item) => item.date), ["2026-07-16", "2026-07-17", "2026-07-18"]);
});

test("addDailyHabit repairs a purpose-only habit into a tracked column and verifies it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-add-"));
  const habitsFile = path.join(dir, "daily-habits.md");
  const raw = SAMPLE_MARKDOWN.replace("| 读书 | Reading |", "| 读书 | Reading |\n| 学语言 | Language learning |");
  fs.writeFileSync(habitsFile, raw, "utf8");
  try {
    const result = addDailyHabit({ habitsFile, name: "学语言", date: "2026-07-18" });
    assert.equal(result.items.some((item) => item.key === "学语言"), true);
    assert.equal(result.items.find((item) => item.key === "学语言").purpose, "Language learning");
    const saved = fs.readFileSync(habitsFile, "utf8");
    assert.match(saved, /\| Date \| 读书 \| 锻炼 \| 学语言 \| Notes \|/);
    assert.match(saved, /\| 2026-07-16 \| ✓ \| — \| — \| walked \|/);
    assert.equal((saved.match(/\| 学语言 \| Language learning \|/g) || []).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HabitsService adds idempotently and marks through one deterministic API", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-service-"));
  const habitsFile = path.join(dir, "daily-habits.md");
  fs.writeFileSync(habitsFile, SAMPLE_MARKDOWN, "utf8");
  const service = new HabitsService({
    config: { habitsFile, timeZone: "America/New_York" },
    now: () => new Date("2026-07-19T12:00:00-04:00"),
  });
  try {
    service.add({ name: "学语言", purpose: "Language learning" });
    service.add({ name: "学语言", purpose: "Language learning" });
    const marked = service.mark({ habit: "学语言", value: "done" });
    assert.equal(marked.items.find((item) => item.key === "学语言").value, "✓");
    const saved = fs.readFileSync(habitsFile, "utf8");
    assert.equal((saved.match(/\| 学语言 \| Language learning \|/g) || []).length, 1);
    assert.throws(() => service.mark({ habit: "学语言", value: "maybe" }), /done, missed, or untracked/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
