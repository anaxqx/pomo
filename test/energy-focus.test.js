const test = require("node:test");
const assert = require("node:assert/strict");

const { buildEnergyFocusInsight } = require("../src/services/energy-focus");

const toLocalDate = (at) => at.toISOString().slice(0, 10);

test("pairs days that have both check-ins and focus, averaging multiple check-ins", () => {
  const insight = buildEnergyFocusInsight({
    checkins: [
      { level: "low", recordedAt: "2026-07-10T09:00:00Z" },
      { level: "high", recordedAt: "2026-07-10T15:00:00Z" }, // avg 2 → medium
      { level: "high", recordedAt: "2026-07-11T10:00:00Z" },
      { level: "high", recordedAt: "2026-07-12T10:00:00Z" }, // no focus row → excluded
    ],
    dailyFocus: [
      { date: "2026-07-10", focusMinutes: 120 },
      { date: "2026-07-11", focusMinutes: 200 },
      { date: "2026-07-13", focusMinutes: 90 }, // no check-in → excluded
    ],
    toLocalDate,
  });
  assert.equal(insight.pairedDays, 2);
  assert.deepEqual(insight.perDay.map((day) => [day.date, day.level, day.focusMinutes]), [
    ["2026-07-10", "medium", 120],
    ["2026-07-11", "high", 200],
  ]);
  assert.equal(insight.byLevel.high.avgFocusMinutes, 200);
  assert.equal(insight.byLevel.medium.avgFocusMinutes, 120);
  assert.equal(insight.byLevel.low.days, 0);
  assert.equal(insight.byLevel.low.avgFocusMinutes, null);
});

test("ignores malformed levels and empty inputs", () => {
  const insight = buildEnergyFocusInsight({
    checkins: [{ level: "banana", recordedAt: "2026-07-10T09:00:00Z" }, { level: "low" }],
    dailyFocus: [{ date: "2026-07-10", focusMinutes: 60 }],
    toLocalDate,
  });
  assert.equal(insight.pairedDays, 0);
});
