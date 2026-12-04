const EVENT_TO_HABIT = Object.freeze({
  bible_done: "圣经",
  language_done: "学语言",
  reading_done: "读书",
  workout_done: "锻炼",
});

class HabitEventService {
  constructor({ habitsService, timeZone = "", now = () => new Date() } = {}) {
    this.habitsService = habitsService;
    this.timeZone = normalizeText(timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    this.now = now;
  }

  accept({ event = "", timestamp = "" } = {}) {
    if (!this.habitsService || typeof this.habitsService.list !== "function" || typeof this.habitsService.mark !== "function") {
      throw new Error("habit service unavailable");
    }
    const acceptedEvent = normalizeText(event).toLowerCase();
    const habit = EVENT_TO_HABIT[acceptedEvent];
    if (!habit) {
      throw new Error("event must be an allowed habit completion label");
    }
    const acceptedAt = normalizeIsoTime(timestamp) || this.now().toISOString();
    const date = formatLocalDate(new Date(acceptedAt), this.timeZone);
    const before = this.habitsService.list({ date });
    const previous = before.items.find((item) => item.key === habit);
    if (!previous) {
      throw new Error(`Habit not found: ${habit}`);
    }
    const duplicate = previous.value === "✓";
    const updated = duplicate ? before : this.habitsService.mark({ habit, value: "done", date });
    const current = updated.items.find((item) => item.key === habit);
    const streak = Number.isFinite(current?.streak) ? current.streak : 0;
    return {
      privacyMode: "habit_labels_only",
      acceptedEvent,
      habit,
      date,
      streak,
      duplicate,
      notificationText: duplicate ? "" : buildNotificationText({ habit, streak }),
      acceptedAt,
    };
  }
}

function buildNotificationText({ habit = "", streak = 0 } = {}) {
  const suffix = streak > 0 ? ` · 🔥 ${streak} 天` : "";
  return habit ? `✅ ${habit}已打卡${suffix}` : "";
}

function formatLocalDate(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function normalizeIsoTime(value) {
  const parsed = Date.parse(normalizeText(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { EVENT_TO_HABIT, HabitEventService, buildNotificationText };
