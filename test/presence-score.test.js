const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  computeDayScore,
  computeStreak,
  resolveLevel,
  GOOD_DAY_THRESHOLD,
} = require("../src/services/presence-score");
const { TimeManagerService } = require("../src/services/time-manager-service");

function row(date, minutes) {
  return { local_date: date, local_minutes: minutes };
}

test("full day scores 100: morning + evening + start + sustained focus", () => {
  const score = computeDayScore({
    date: "2026-07-18",
    presence: [row("2026-07-18", 9 * 60), row("2026-07-18", 22 * 60)],
    sessionStarts: 2,
    focusMinutes: 55,
  });
  assert.equal(score.total, 100);
  assert.equal(score.goodDay, true);
});

test("starting once matters more than nothing: start alone is 30", () => {
  const score = computeDayScore({
    date: "2026-07-18",
    presence: [],
    sessionStarts: 1,
    focusMinutes: 10,
  });
  assert.deepEqual(score.components, { morning: 0, evening: 0, start: 30, sustain: 0 });
});

test("a late-night message before 02:00 credits the previous evening", () => {
  const score = computeDayScore({
    date: "2026-07-18",
    presence: [row("2026-07-19", 45)], // 00:45 the next day
    sessionStarts: 0,
    focusMinutes: 0,
  });
  assert.equal(score.components.evening, 25);
});

test("messages outside the windows earn nothing", () => {
  const score = computeDayScore({
    date: "2026-07-18",
    presence: [row("2026-07-18", 14 * 60)], // 14:00 — neither morning nor evening
    sessionStarts: 0,
    focusMinutes: 0,
  });
  assert.equal(score.total, 0);
});

test("streak grows on good days and a freeze absorbs one bad day", () => {
  const good = { total: GOOD_DAY_THRESHOLD };
  const bad = { total: 0 };
  const days = [
    { date: "2026-07-01", ...good },
    { date: "2026-07-02", ...good },
    { date: "2026-07-03", ...good },
    { date: "2026-07-04", ...good },
    { date: "2026-07-05", ...good }, // 5 good days -> 1 freeze earned
    { date: "2026-07-06", ...bad }, // freeze consumed
    { date: "2026-07-07", ...good },
  ];
  const streak = computeStreak(days);
  assert.equal(streak.current, 6); // survived the bad day
  assert.equal(streak.freezes, 0);
  assert.equal(streak.best, 6);
});

test("a bad day without freezes resets the streak; gaps count as bad days", () => {
  const good = { total: 80 };
  const streak = computeStreak([
    { date: "2026-07-01", ...good },
    { date: "2026-07-02", ...good },
    // 07-03 missing entirely (gap)
    { date: "2026-07-04", ...good },
  ]);
  assert.equal(streak.current, 1);
  assert.equal(streak.best, 2);
});

test("levels progress with cumulative score and never reset", () => {
  assert.equal(resolveLevel(0).level, 1);
  assert.equal(resolveLevel(350).level, 2);
  assert.ok(resolveLevel(350).nextThreshold > 350);
  assert.equal(resolveLevel(999999).nextThreshold, null);
});

test("service end-to-end: recordPresence + sessions produce today's score", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presence-e2e-"));
  const config = {
    timeManagerDbFile: path.join(dir, "tm.sqlite"),
    timeZone: "America/New_York",
  };
  // Fixed "now": 2026-07-18 22:10 New York (EDT, UTC-4) = 02:10Z on 07-19
  const now = new Date("2026-07-19T02:10:00Z");
  const service = new TimeManagerService({ config, now: () => now });

  service.recordPresence(new Date("2026-07-18T13:00:00Z")); // 09:00 local — morning
  service.recordPresence(new Date("2026-07-19T02:00:00Z")); // 22:00 local — evening

  service.store.db.prepare(`
    INSERT INTO timer_sessions (id, mode, start_at, end_at, planned_minutes, note, active, created_at, updated_at)
    VALUES ('s1', 'pomo', '2026-07-18T18:00:00Z', '2026-07-18T18:55:00Z', 25, '', 0, '2026-07-18T18:00:00Z', '2026-07-18T18:55:00Z')
  `).run();

  const overview = service.getPresenceScore({});
  assert.equal(overview.date, "2026-07-18");
  assert.equal(overview.today.components.morning, 25);
  assert.equal(overview.today.components.evening, 25);
  assert.equal(overview.today.components.start, 30);
  assert.equal(overview.today.components.sustain, 20); // 55 focus minutes
  assert.equal(overview.today.goodDay, true);
  assert.equal(overview.streak.current, 1);
});
