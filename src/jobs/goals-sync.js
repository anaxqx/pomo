const crypto = require("crypto");
const fs = require("node:fs");
const path = require("node:path");

const { TimeManagerService } = require("../services/time-manager-service");

/**
 * Syncs Goals/**\/*.md headings into goals_mirror.
 * Also scans Daily Notes and Archives for review signals.
 *
 * @param {object} config
 * @returns {Promise<object>} RunReport
 */
async function run(config) {
  const service = new TimeManagerService({ config });
  const workspaceRoot = config.workspaceRoot || process.cwd();
  const nowIso = new Date().toISOString();

  const goalsDir = config.goalsDir || path.join(workspaceRoot, "Goals");
  const dailyNotesDir = path.join(workspaceRoot, "Daily Notes");
  const archivesDir = path.join(workspaceRoot, "Archives");

  const seenIds = new Set();
  let upsertedGoals = 0;
  let upsertedSignals = 0;

  // --- Sync Goals ---
  if (fs.existsSync(goalsDir)) {
    const mdFiles = findMarkdownFiles(goalsDir);
    for (const filePath of mdFiles) {
      const relativePath = path.relative(workspaceRoot, filePath);
      const content = safeReadFile(filePath);
      if (!content) {
        continue;
      }
      const goals = parseGoalHeadings(content, relativePath);
      for (const goal of goals) {
        seenIds.add(goal.id);
        upsertGoal(service, goal, nowIso);
        upsertedGoals += 1;
      }
    }
  }

  // Archive goals no longer present in any file
  archiveRemovedGoals(service, seenIds, nowIso);

  // --- Scan for review signals ---
  const reviewDirs = [
    { dir: dailyNotesDir, kind: "daily" },
    { dir: archivesDir, kind: "daily" },
  ];

  for (const { dir, kind } of reviewDirs) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    const mdFiles = findMarkdownFiles(dir);
    for (const filePath of mdFiles) {
      const relativePath = path.relative(workspaceRoot, filePath);
      const content = safeReadFile(filePath);
      if (!content) {
        continue;
      }
      const signals = parseReviewSignals(content, relativePath, kind);
      for (const signal of signals) {
        const inserted = insertReviewSignal(service, signal, nowIso);
        if (inserted) {
          upsertedSignals += 1;
        }
      }
    }
  }

  return {
    syncedAt: nowIso,
    upsertedGoals,
    archivedGoals: 0,
    upsertedSignals,
    workspaceRoot,
  };
}

// ---------------------------------------------------------------------------
// Goals parsing
// ---------------------------------------------------------------------------

function parseGoalHeadings(content, relativePath) {
  const lines = content.split("\n");
  const goals = [];
  let parentStack = []; // stack of { id, level, depth }

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);

    if (headingMatch) {
      const depth = headingMatch[1].length;
      const parsedHeading = parseHeadingCheckbox(headingMatch[2]);
      const headingText = parsedHeading.title;
      const level = classifyLevel(depth, headingText);

      // Collect body lines for progress parsing
      const bodyLines = [];
      let j = i + 1;
      while (j < lines.length && !lines[j].match(/^#{1,6}\s/)) {
        bodyLines.push(lines[j]);
        j += 1;
      }

      // Parse progress from heading text or body
      let progress = parseProgressFromText(headingText);
      if (progress === null) {
        progress = parseProgressFromBody(bodyLines);
      }

      // Find parent: the closest heading with shallower depth
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].depth >= depth) {
        parentStack.pop();
      }
      const parentId = parentStack.length > 0 ? parentStack[parentStack.length - 1].id : null;
      const hierarchy = [...parentStack.map((entry) => entry.title), headingText].join(" > ");
      const id = stableId(relativePath, hierarchy);
      const milestones = parseMilestones(bodyLines, id);

      if (parsedHeading.checked === true) {
        progress = 1;
      }

      goals.push({
        id,
        markdownPath: relativePath,
        heading: headingText,
        level,
        title: stripProgressMarkers(headingText),
        target: "",
        progress,
        status: parsedHeading.checked === true ? "completed" : "active",
        parentId,
        milestones,
      });

      parentStack.push({ id, depth, title: headingText });
    }

    i += 1;
  }

  return goals;
}

function parseHeadingCheckbox(value) {
  const text = String(value || "").trim();
  const match = text.match(/^(?:-\s*)?\[([ xX])\]\s+(.+)$/);
  if (!match) {
    return { title: text, checked: null };
  }
  return {
    title: match[2].trim(),
    checked: match[1].toLowerCase() === "x",
  };
}

function classifyLevel(depth, headingText) {
  const text = headingText.toLowerCase();

  // Explicit three_year patterns
  if (depth === 1 && (text.includes("3-year") || text.includes("three year") || text.includes("three-year"))) {
    return "three_year";
  }

  // yearly: depth 2 starting with "Year" or "20XX"
  if (depth === 2 && (text.startsWith("year") || /^20\d\d/.test(text))) {
    return "yearly";
  }

  // monthly: depth 3 containing month markers
  if (depth === 3 && (
    text.includes("month") ||
    text.includes("月") ||
    /\d{4}-\d{2}/.test(text)
  )) {
    return "monthly";
  }

  // weekly: depth 4 containing week markers
  if (depth === 4 && (text.includes("week") || text.includes("周"))) {
    return "weekly";
  }

  // Any other deeper heading under a goal → project
  if (depth >= 2) {
    return "project";
  }

  return "three_year";
}

function parseProgressFromText(heading) {
  // Match: 📈 60%, Progress: 60%, [60%]
  const patterns = [
    /📈\s*(\d+)%/,
    /Progress:\s*(\d+)%/i,
    /\[(\d+)%\]/,
  ];
  for (const pattern of patterns) {
    const match = heading.match(pattern);
    if (match) {
      return Math.min(1, Math.max(0, Number(match[1]) / 100));
    }
  }
  return null;
}

function parseProgressFromBody(bodyLines) {
  let checked = 0;
  let unchecked = 0;

  for (const line of bodyLines) {
    if (/^- \[x\]/i.test(line.trim())) {
      checked += 1;
    } else if (/^- \[ \]/.test(line.trim())) {
      unchecked += 1;
    }
  }

  const total = checked + unchecked;
  if (total === 0) {
    return null;
  }
  return Math.round((checked / total) * 100) / 100;
}

function parseMilestones(bodyLines, goalId) {
  const occurrences = new Map();
  const milestones = [];
  for (const line of bodyLines) {
    const match = line.trim().match(/^-\s+\[([ xX])\]\s+(.+)$/);
    if (!match) {
      continue;
    }
    const text = match[2].trim();
    const occurrence = (occurrences.get(text) || 0) + 1;
    occurrences.set(text, occurrence);
    milestones.push({
      id: stableId(`${goalId}:milestone`, `${text}::${occurrence}`),
      text,
      completed: match[1].toLowerCase() === "x",
    });
  }
  return milestones;
}

function stripProgressMarkers(text) {
  return text
    .replace(/📈\s*\d+%/g, "")
    .replace(/Progress:\s*\d+%/gi, "")
    .replace(/\[\d+%\]/g, "")
    .trim();
}

function stableId(filePath, headingText) {
  const input = `${filePath}::${headingText}`;
  return crypto.createHash("sha1").update(input).digest("hex");
}

async function setGoalCompletion(config, { goalId, completed = true } = {}) {
  if (!goalId) {
    throw new Error("goalId is required.");
  }
  const service = new TimeManagerService({ config });
  const row = service.store.db.prepare("SELECT * FROM goals_mirror WHERE id = ?").get(goalId);
  if (!row) {
    throw new Error("Goal not found.");
  }

  const workspaceRoot = path.resolve(config.workspaceRoot || process.cwd());
  const goalsDir = path.resolve(config.goalsDir || path.join(workspaceRoot, "Goals"));
  const filePath = path.resolve(workspaceRoot, row.markdown_path);
  if (filePath !== goalsDir && !filePath.startsWith(`${goalsDir}${path.sep}`)) {
    throw new Error("Goal source is outside the configured Goals directory.");
  }

  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split("\n");
  let changed = false;
  const nextLines = lines.map((line) => {
    if (changed) {
      return line;
    }
    const match = line.match(/^(#{1,6}\s+)(.+)$/);
    if (!match) {
      return line;
    }
    const parsed = parseHeadingCheckbox(match[2]);
    if (stripProgressMarkers(parsed.title) !== row.title) {
      return line;
    }
    changed = true;
    return `${match[1]}[${completed ? "x" : " "}] ${parsed.title}`;
  });
  if (!changed) {
    throw new Error("Goal heading no longer exists in its source file.");
  }
  fs.writeFileSync(filePath, nextLines.join("\n"));
  await run(config);
  const updated = service.store.db.prepare("SELECT * FROM goals_mirror WHERE id = ?").get(goalId);
  return {
    id: goalId,
    title: updated?.title || row.title,
    status: updated?.status || (completed ? "completed" : "active"),
    progress: updated?.progress ?? (completed ? 1 : null),
    markdownPath: row.markdown_path,
  };
}

async function setGoalMilestoneCompletion(config, {
  goalId,
  milestoneId,
  completed = true,
} = {}) {
  if (!goalId || !milestoneId) {
    throw new Error("goalId and milestoneId are required.");
  }
  const service = new TimeManagerService({ config });
  const row = service.store.db.prepare("SELECT * FROM goals_mirror WHERE id = ?").get(goalId);
  if (!row) {
    throw new Error("Goal not found.");
  }
  const workspaceRoot = path.resolve(config.workspaceRoot || process.cwd());
  const goalsDir = path.resolve(config.goalsDir || path.join(workspaceRoot, "Goals"));
  const filePath = path.resolve(workspaceRoot, row.markdown_path);
  if (filePath !== goalsDir && !filePath.startsWith(`${goalsDir}${path.sep}`)) {
    throw new Error("Goal source is outside the configured Goals directory.");
  }

  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  let inGoal = false;
  let goalDepth = 0;
  let changed = false;
  const occurrences = new Map();
  const nextLines = lines.map((line) => {
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const parsed = parseHeadingCheckbox(heading[2]);
      const title = stripProgressMarkers(parsed.title);
      if (!inGoal && title === row.title) {
        inGoal = true;
        goalDepth = heading[1].length;
      } else if (inGoal && heading[1].length <= goalDepth) {
        inGoal = false;
      }
      return line;
    }
    if (!inGoal || changed) {
      return line;
    }
    const milestone = line.match(/^(\s*-\s+\[)([ xX])(\]\s+)(.+)$/);
    if (!milestone) {
      return line;
    }
    const text = milestone[4].trim();
    const occurrence = (occurrences.get(text) || 0) + 1;
    occurrences.set(text, occurrence);
    const id = stableId(`${goalId}:milestone`, `${text}::${occurrence}`);
    if (id !== milestoneId) {
      return line;
    }
    changed = true;
    return `${milestone[1]}${completed ? "x" : " "}${milestone[3]}${milestone[4]}`;
  });
  if (!changed) {
    throw new Error("Goal milestone no longer exists in its source file.");
  }
  fs.writeFileSync(filePath, nextLines.join("\n"));
  await run(config);
  return service.listGoals({ status: "" }).find((goal) => goal.id === goalId) || null;
}

// ---------------------------------------------------------------------------
// Markdown CRUD (web UI writes; markdown stays the source of truth, D15)
// ---------------------------------------------------------------------------

function sanitizeGoalText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    .replace(/^\[[ xX]\]\s*/, "")
    .trim();
}

// Shared locate-and-guard: mirror row → contained markdown file path.
function resolveGoalSource(config, service, goalId) {
  const row = service.store.db.prepare("SELECT * FROM goals_mirror WHERE id = ?").get(goalId);
  if (!row) {
    throw new Error("Goal not found.");
  }
  const workspaceRoot = path.resolve(config.workspaceRoot || process.cwd());
  const goalsDir = path.resolve(config.goalsDir || path.join(workspaceRoot, "Goals"));
  const filePath = path.resolve(workspaceRoot, row.markdown_path);
  if (filePath !== goalsDir && !filePath.startsWith(`${goalsDir}${path.sep}`)) {
    throw new Error("Goal source is outside the configured Goals directory.");
  }
  return { row, filePath };
}

// First heading whose stripped title matches (same matching rule the
// completion writers use). Returns heading index, depth, the end of the
// milestone body (next heading of ANY depth) and the end of the whole
// section (next heading of depth <= own).
function findGoalRegion(lines, goalTitle) {
  for (let i = 0; i < lines.length; i += 1) {
    const heading = lines[i].match(/^(#{1,6})\s+(.+)$/);
    if (!heading) continue;
    const title = stripProgressMarkers(parseHeadingCheckbox(heading[2]).title);
    if (title !== goalTitle) continue;
    const depth = heading[1].length;
    let bodyEnd = lines.length;
    let sectionEnd = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j].match(/^(#{1,6})\s/);
      if (!next) continue;
      if (bodyEnd === lines.length) bodyEnd = j;
      if (next[1].length <= depth) { sectionEnd = j; break; }
    }
    return { headingIndex: i, depth, bodyEnd, sectionEnd };
  }
  throw new Error("Goal heading no longer exists in its source file.");
}

async function addGoal(config, { title = "", parentGoalId = "" } = {}) {
  const cleanTitle = sanitizeGoalText(title);
  if (!cleanTitle) {
    throw new Error("title is required.");
  }
  const service = new TimeManagerService({ config });
  const workspaceRoot = path.resolve(config.workspaceRoot || process.cwd());
  const goalsDir = path.resolve(config.goalsDir || path.join(workspaceRoot, "Goals"));

  let filePath;
  let lines;
  if (parentGoalId) {
    const parent = resolveGoalSource(config, service, parentGoalId);
    filePath = parent.filePath;
    lines = fs.readFileSync(filePath, "utf8").split("\n");
    const region = findGoalRegion(lines, parent.row.title);
    const depth = Math.min(6, region.depth + 1);
    // Insert at the end of the parent's whole section, one blank line apart.
    let insertIndex = region.sectionEnd;
    while (insertIndex > region.headingIndex + 1 && lines[insertIndex - 1].trim() === "") {
      insertIndex -= 1;
    }
    lines.splice(insertIndex, 0, "", `${"#".repeat(depth)} [ ] ${cleanTitle}`, "");
  } else {
    const existing = findMarkdownFiles(goalsDir).sort();
    filePath = existing[0] || path.join(goalsDir, "0. Current Goals.md");
    const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
    lines = raw.split("\n");
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", `## [ ] ${cleanTitle}`, "");
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.join("\n"));
  await run(config);
  const relativePath = path.relative(workspaceRoot, filePath);
  return service.listGoals({ status: "" })
    .find((goal) => goal.title === cleanTitle && goal.markdownPath === relativePath && goal.status !== "archived") || null;
}

async function addGoalMilestone(config, { goalId = "", text = "" } = {}) {
  const cleanText = sanitizeGoalText(text);
  if (!goalId || !cleanText) {
    throw new Error("goalId and text are required.");
  }
  const service = new TimeManagerService({ config });
  const { row, filePath } = resolveGoalSource(config, service, goalId);
  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  const region = findGoalRegion(lines, row.title);
  // After the last non-blank body line (prose stays above, milestones below).
  let insertIndex = region.headingIndex + 1;
  for (let i = region.headingIndex + 1; i < region.bodyEnd; i += 1) {
    if (lines[i].trim() !== "") insertIndex = i + 1;
  }
  lines.splice(insertIndex, 0, `- [ ] ${cleanText}`);
  fs.writeFileSync(filePath, lines.join("\n"));
  await run(config);
  return service.listGoals({ status: "" }).find((goal) => goal.id === goalId) || null;
}

// Walk the goal's body exactly like parseMilestones (occurrence-counted
// text hash) and apply one edit or removal to the matching line.
function transformMilestoneLine(lines, region, goalId, milestoneId, transform) {
  const occurrences = new Map();
  for (let i = region.headingIndex + 1; i < region.bodyEnd; i += 1) {
    const match = lines[i].match(/^(\s*-\s+\[)([ xX])(\]\s+)(.+)$/);
    if (!match) continue;
    const text = match[4].trim();
    const occurrence = (occurrences.get(text) || 0) + 1;
    occurrences.set(text, occurrence);
    if (stableId(`${goalId}:milestone`, `${text}::${occurrence}`) !== milestoneId) continue;
    const replacement = transform(match);
    if (replacement === null) {
      lines.splice(i, 1);
    } else {
      lines[i] = replacement;
    }
    return true;
  }
  throw new Error("Goal milestone no longer exists in its source file.");
}

async function editGoalMilestone(config, { goalId = "", milestoneId = "", text = "" } = {}) {
  const cleanText = sanitizeGoalText(text);
  if (!goalId || !milestoneId || !cleanText) {
    throw new Error("goalId, milestoneId, and text are required.");
  }
  const service = new TimeManagerService({ config });
  const { row, filePath } = resolveGoalSource(config, service, goalId);
  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  const region = findGoalRegion(lines, row.title);
  transformMilestoneLine(lines, region, goalId, milestoneId, (match) => `${match[1]}${match[2]}${match[3]}${cleanText}`);
  fs.writeFileSync(filePath, lines.join("\n"));
  await run(config);
  return service.listGoals({ status: "" }).find((goal) => goal.id === goalId) || null;
}

async function deleteGoalMilestone(config, { goalId = "", milestoneId = "" } = {}) {
  if (!goalId || !milestoneId) {
    throw new Error("goalId and milestoneId are required.");
  }
  const service = new TimeManagerService({ config });
  const { row, filePath } = resolveGoalSource(config, service, goalId);
  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  const region = findGoalRegion(lines, row.title);
  transformMilestoneLine(lines, region, goalId, milestoneId, () => null);
  fs.writeFileSync(filePath, lines.join("\n"));
  await run(config);
  return service.listGoals({ status: "" }).find((goal) => goal.id === goalId) || null;
}

// ---------------------------------------------------------------------------
// Review signals parsing
// ---------------------------------------------------------------------------

function parseReviewSignals(content, relativePath, defaultKind) {
  const lines = content.split("\n");
  const signals = [];

  // Try to extract date from filename (YYYY-MM-DD.md pattern)
  const fileDate = extractDateFromPath(relativePath);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#{1,3}\s+(Reflection|Review|Weekly Review)/i.test(line)) {
      const kind = /weekly/i.test(line) ? "weekly"
        : /monthly/i.test(line) ? "monthly"
          : defaultKind;

      // Gather next 3-5 non-empty lines as excerpt
      const excerptLines = [];
      let j = i + 1;
      while (j < lines.length && excerptLines.length < 5) {
        const nextLine = lines[j].trim();
        if (nextLine && !nextLine.match(/^#{1,3}\s/)) {
          excerptLines.push(nextLine);
        }
        j += 1;
      }

      const excerpt = excerptLines.join(" ").slice(0, 500);
      const date = fileDate || new Date().toISOString().slice(0, 10);

      signals.push({
        id: crypto.createHash("sha1").update(`${relativePath}::${i}`).digest("hex"),
        date,
        kind,
        sourcePath: relativePath,
        excerpt,
      });
    }
  }

  return signals;
}

function extractDateFromPath(filePath) {
  const basename = path.basename(filePath, ".md");
  if (/^\d{4}-\d{2}-\d{2}$/.test(basename)) {
    return basename;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Store operations
// ---------------------------------------------------------------------------

function upsertGoal(service, goal, nowIso) {
  const existing = service.store.db.prepare("SELECT id FROM goals_mirror WHERE id = ?").get(goal.id);
  if (existing) {
    service.store.db.prepare(`
      UPDATE goals_mirror
      SET markdown_path = ?, heading = ?, level = ?, title = ?, target = ?,
          progress = ?, status = ?, parent_id = ?, milestones_json = ?, last_synced_at = ?
      WHERE id = ?
    `).run(
      goal.markdownPath, goal.heading, goal.level, goal.title, goal.target || "",
      goal.progress !== null ? goal.progress : null, goal.status,
      goal.parentId || null, JSON.stringify(goal.milestones || []), nowIso, goal.id
    );
  } else {
    service.store.db.prepare(`
      INSERT INTO goals_mirror (id, markdown_path, heading, level, title, target, progress, status, parent_id, milestones_json, last_synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      goal.id, goal.markdownPath, goal.heading, goal.level, goal.title,
      goal.target || "", goal.progress !== null ? goal.progress : null,
      goal.status, goal.parentId || null, JSON.stringify(goal.milestones || []), nowIso
    );
  }
}

function archiveRemovedGoals(service, seenIds, nowIso) {
  const allGoals = service.store.db.prepare("SELECT id FROM goals_mirror WHERE status != 'archived'").all();
  for (const row of allGoals) {
    if (!seenIds.has(row.id)) {
      service.store.db.prepare(`
        UPDATE goals_mirror SET status = 'archived', last_synced_at = ? WHERE id = ?
      `).run(nowIso, row.id);
    }
  }
}

function insertReviewSignal(service, signal, nowIso) {
  const existing = service.store.db.prepare("SELECT id FROM review_signals WHERE id = ?").get(signal.id);
  if (existing) {
    return false;
  }
  service.store.db.prepare(`
    INSERT INTO review_signals (id, date, kind, source_path, excerpt, extracted_json, created_at)
    VALUES (?, ?, ?, ?, ?, '{}', ?)
  `).run(signal.id, signal.date, signal.kind, signal.sourcePath, signal.excerpt || "", nowIso);
  return true;
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function findMarkdownFiles(dir) {
  const results = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findMarkdownFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        results.push(fullPath);
      }
    }
  } catch {
    // Directory not accessible
  }
  return results;
}

function safeReadFile(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

module.exports = {
  run,
  parseGoalHeadings,
  setGoalCompletion,
  setGoalMilestoneCompletion,
  addGoal,
  addGoalMilestone,
  editGoalMilestone,
  deleteGoalMilestone,
};
