const fs = require("fs");
const path = require("path");

class HabitsService {
  constructor({ config, now = () => new Date() } = {}) {
    this.config = config || {};
    this.now = now;
  }

  list({ date = "", workspaceRoot = "" } = {}) {
    return readDailyHabits({
      workspaceRoot: workspaceRoot || this.config.workspaceRoot,
      habitsFile: this.config.habitsFile,
      timeZone: this.config.timeZone,
      date,
      now: this.now,
    });
  }

  add({ name = "", purpose = "", date = "", workspaceRoot = "" } = {}) {
    return addDailyHabit({
      workspaceRoot: workspaceRoot || this.config.workspaceRoot,
      habitsFile: this.config.habitsFile,
      timeZone: this.config.timeZone,
      name,
      purpose,
      date,
      now: this.now,
    });
  }

  mark({ habit = "", value = "", date = "", notes = undefined, workspaceRoot = "" } = {}) {
    const current = this.list({ date, workspaceRoot });
    const normalizedHabit = sanitizeHabitName(habit);
    if (!current.items.some((item) => item.key === normalizedHabit)) {
      throw new Error(`Habit not found: ${normalizedHabit || habit}`);
    }
    const normalizedValue = normalizeRequestedHabitValue(value);
    return updateDailyHabits({
      workspaceRoot: workspaceRoot || this.config.workspaceRoot,
      habitsFile: this.config.habitsFile,
      timeZone: this.config.timeZone,
      date,
      patch: {
        values: { [normalizedHabit]: normalizedValue },
        ...(typeof notes === "string" ? { notes } : {}),
      },
      now: this.now,
    });
  }
}

function readDailyHabits({ workspaceRoot = "", habitsFile = "", timeZone = "", date = "", now = () => new Date() } = {}) {
  const habitsPath = resolveHabitsFile(workspaceRoot, habitsFile);
  const targetDate = normalizeDate(date) || formatLocalDate(now(), timeZone);
  const raw = fs.existsSync(habitsPath) ? fs.readFileSync(habitsPath, "utf8") : "";
  const parsed = parseDailyHabitsMarkdown(raw);
  const row = parsed.rows.find((item) => item.date === targetDate);
  const values = row ? row.values : {};
  const streaks = computeHabitStreaks(parsed.rows, parsed.habits.map((habit) => habit.key), targetDate);
  return {
    date: targetDate,
    filePath: habitsPath,
    items: parsed.habits.map((habit) => ({
      ...habit,
      value: normalizeHabitValue(values[habit.key]),
      streak: streaks[habit.key] || 0,
    })),
    notes: row ? row.notes : "",
  };
}

function addDailyHabit({ workspaceRoot = "", habitsFile = "", timeZone = "", name = "", purpose = "", date = "", now = () => new Date() } = {}) {
  const habitsPath = resolveHabitsFile(workspaceRoot, habitsFile);
  if (!fs.existsSync(habitsPath)) {
    throw new Error(`Habits file not found: ${habitsPath}`);
  }
  const normalizedName = sanitizeHabitName(name);
  if (!normalizedName) {
    throw new Error("Habit name cannot be empty.");
  }
  const raw = fs.readFileSync(habitsPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const streakHeaderIndex = lines.findIndex((line) => {
    const cells = splitMarkdownRow(line);
    return cells[0] === "Date" && cells.includes("Notes");
  });
  if (streakHeaderIndex < 0) {
    throw new Error("Habits streak table was not found.");
  }
  const headers = splitMarkdownRow(lines[streakHeaderIndex]);
  const habitKeys = headers.slice(1, -1);
  const alreadyTracked = habitKeys.includes(normalizedName);

  if (!alreadyTracked) {
    const nextHeaders = [...headers.slice(0, -1), normalizedName, headers.at(-1)];
    lines[streakHeaderIndex] = formatMarkdownRow(nextHeaders);
    const separatorCells = splitMarkdownRow(lines[streakHeaderIndex + 1]);
    const nextSeparators = separatorCells.length === headers.length
      ? [...separatorCells.slice(0, -1), "---", separatorCells.at(-1)]
      : nextHeaders.map(() => "---");
    lines[streakHeaderIndex + 1] = formatMarkdownRow(nextSeparators);
    for (let index = streakHeaderIndex + 2; index < lines.length; index += 1) {
      const cells = splitMarkdownRow(lines[index]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cells[0] || "")) continue;
      const normalizedRow = [
        cells[0],
        ...habitKeys.map((_, column) => normalizeHabitValue(cells[column + 1])),
        "—",
        sanitizeMarkdownCell(cells[habitKeys.length + 1] || ""),
      ];
      lines[index] = formatMarkdownRow(normalizedRow);
    }
  }

  const purposeHeaderIndex = lines.findIndex((line) => {
    const cells = splitMarkdownRow(line);
    return cells[0] === "Habit" && cells[1] === "Purpose";
  });
  if (purposeHeaderIndex >= 0) {
    let insertIndex = purposeHeaderIndex + 2;
    let found = false;
    while (insertIndex < lines.length) {
      const cells = splitMarkdownRow(lines[insertIndex]);
      if (!cells.length) break;
      if (cells[0] === normalizedName) found = true;
      insertIndex += 1;
    }
    if (!found) {
      lines.splice(insertIndex, 0, formatMarkdownRow([normalizedName, sanitizeMarkdownCell(purpose)]));
    }
  }

  if (!alreadyTracked || lines.join("\n") !== raw) {
    writeFileAtomic(habitsPath, lines.join("\n"));
  }
  const result = readDailyHabits({ workspaceRoot, habitsFile, timeZone, date, now });
  if (!result.items.some((item) => item.key === normalizedName)) {
    throw new Error(`Habit add verification failed: ${normalizedName}`);
  }
  return result;
}

function updateDailyHabits({ workspaceRoot = "", habitsFile = "", timeZone = "", date = "", patch = {}, now = () => new Date() } = {}) {
  const habitsPath = resolveHabitsFile(workspaceRoot, habitsFile);
  if (!fs.existsSync(habitsPath)) {
    throw new Error(`Habits file not found: ${habitsPath}`);
  }
  const targetDate = normalizeDate(date) || formatLocalDate(now(), timeZone);
  const raw = fs.readFileSync(habitsPath, "utf8");
  const parsed = parseDailyHabitsMarkdown(raw);
  if (!parsed.habits.length) {
    throw new Error("Habits table has no columns.");
  }

  const nextValues = {};
  const patchValues = patch && typeof patch === "object" && patch.values && typeof patch.values === "object"
    ? patch.values
    : {};
  const existing = parsed.rows.find((row) => row.date === targetDate);
  for (const habit of parsed.habits) {
    const incoming = patchValues[habit.key];
    nextValues[habit.key] = incoming === undefined
      ? normalizeHabitValue(existing?.values?.[habit.key])
      : normalizeHabitValue(incoming);
  }
  const notes = sanitizeMarkdownCell(patch && typeof patch.notes === "string" ? patch.notes : (existing?.notes || ""));
  const nextRow = formatHabitRow({ date: targetDate, habits: parsed.habits, values: nextValues, notes });
  writeFileAtomic(habitsPath, upsertHabitRow(raw, targetDate, nextRow));
  return readDailyHabits({ workspaceRoot, habitsFile, timeZone, date: targetDate, now });
}

function computeHabitStreaks(rows, habitKeys, targetDate) {
  const valuesByDate = new Map(rows.map((row) => [row.date, row.values]));
  const streaks = {};
  for (const key of habitKeys) {
    const targetValue = valuesByDate.get(targetDate)?.[key];
    if (targetValue === "✗") {
      streaks[key] = 0;
      continue;
    }
    let cursor = targetValue === "✓" ? targetDate : shiftIsoDate(targetDate, -1);
    let count = 0;
    while (valuesByDate.get(cursor)?.[key] === "✓") {
      count += 1;
      cursor = shiftIsoDate(cursor, -1);
    }
    streaks[key] = count;
  }
  return streaks;
}

function resolveHabitsFile(workspaceRoot = "", habitsFile = "") {
  const configured = normalizeText(habitsFile);
  if (configured) return path.resolve(configured);
  return path.join(normalizeText(workspaceRoot) || process.cwd(), "00-identity", "daily-habits.md");
}

function parseDailyHabitsMarkdown(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  const purposeByName = parseHabitPurposes(lines);
  const streakHeaderIndex = lines.findIndex((line) => {
    const cells = splitMarkdownRow(line);
    return cells[0] === "Date" && cells.includes("Notes");
  });
  if (streakHeaderIndex < 0) return { habits: [], rows: [] };
  const headers = splitMarkdownRow(lines[streakHeaderIndex]);
  const habitKeys = headers.slice(1, -1);
  const habits = habitKeys.map((key) => ({
    key,
    label: key,
    purpose: resolveHabitPurpose(key, purposeByName),
  }));
  const rows = [];
  for (let index = streakHeaderIndex + 2; index < lines.length; index += 1) {
    const cells = splitMarkdownRow(lines[index]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cells[0] || "")) continue;
    const values = {};
    for (let column = 0; column < habitKeys.length; column += 1) {
      values[habitKeys[column]] = normalizeHabitValue(cells[column + 1]);
    }
    rows.push({
      date: cells[0],
      values,
      notes: cells[habitKeys.length + 1] || "",
      lineIndex: index,
    });
  }
  return { habits, rows };
}

function resolveHabitPurpose(key, purposeByName) {
  const aliases = {
    "圣经": ["圣经", "读圣经"],
    "晨祷": ["晨祷", "祷告（晨）", "晨祷告"],
    "晚祷": ["晚祷", "祷告（晚）", "晚祷告"],
    "读书": ["读书"],
    "学语言": ["学语言", "日语学习"],
    "锻炼": ["锻炼"],
    "早起": ["早起", "早睡早起"],
  };
  for (const candidate of aliases[key] || [key]) {
    const purpose = purposeByName.get(candidate);
    if (purpose) return purpose;
  }
  return "";
}

function parseHabitPurposes(lines) {
  const map = new Map();
  const habitHeaderIndex = lines.findIndex((line) => {
    const cells = splitMarkdownRow(line);
    return cells[0] === "Habit" && cells[1] === "Purpose";
  });
  if (habitHeaderIndex < 0) return map;
  for (let index = habitHeaderIndex + 2; index < lines.length; index += 1) {
    const cells = splitMarkdownRow(lines[index]);
    if (cells.length < 2 || !cells[0] || cells[0].startsWith("-")) break;
    map.set(cells[0], cells[1]);
  }
  return map;
}

function splitMarkdownRow(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed.startsWith("|")) return [];
  return trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function formatMarkdownRow(cells) {
  return `| ${cells.join(" | ")} |`;
}

function sanitizeHabitName(value) {
  return sanitizeMarkdownCell(value).slice(0, 24);
}

function normalizeHabitValue(value) {
  const normalized = normalizeText(value);
  if (normalized === "✓" || normalized === "✅" || normalized.toLowerCase() === "done") return "✓";
  if (normalized === "✗" || normalized === "×" || normalized === "x" || normalized.toLowerCase() === "missed") return "✗";
  return "—";
}

function normalizeRequestedHabitValue(value) {
  const normalized = normalizeText(value).toLowerCase();
  if (normalized === "done" || normalized === "✓" || normalized === "✅") return "✓";
  if (normalized === "missed" || normalized === "✗" || normalized === "×" || normalized === "x") return "✗";
  if (normalized === "untracked" || normalized === "—" || normalized === "-") return "—";
  throw new Error("Habit value must be done, missed, or untracked.");
}

function sanitizeMarkdownCell(value) {
  return String(value || "").replace(/\r?\n/g, " ").replace(/\|/g, "／").trim();
}

function formatHabitRow({ date, habits, values, notes }) {
  return formatMarkdownRow([
    date,
    ...habits.map((habit) => normalizeHabitValue(values[habit.key])),
    sanitizeMarkdownCell(notes),
  ]);
}

function upsertHabitRow(raw, date, rowText) {
  const lines = String(raw || "").split(/\r?\n/);
  const existingIndex = lines.findIndex((line) => splitMarkdownRow(line)[0] === date);
  if (existingIndex >= 0) {
    lines[existingIndex] = rowText;
    return lines.join("\n");
  }
  const legendIndex = lines.findIndex((line) => /^Legend:/i.test(line.trim()));
  let insertIndex = legendIndex >= 0 ? legendIndex : lines.length;
  while (insertIndex > 0 && lines[insertIndex - 1] === "") {
    lines.splice(insertIndex - 1, 1);
    insertIndex -= 1;
  }
  lines.splice(insertIndex, 0, rowText, "");
  return lines.join("\n");
}

function shiftIsoDate(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function formatLocalDate(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function normalizeDate(value) {
  const normalized = normalizeText(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function writeFileAtomic(filePath, content) {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}

module.exports = {
  HabitsService,
  addDailyHabit,
  computeHabitStreaks,
  parseDailyHabitsMarkdown,
  readDailyHabits,
  updateDailyHabits,
};
