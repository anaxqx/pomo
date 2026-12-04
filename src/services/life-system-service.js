const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const LIFE_SYSTEM_VERSION = 1;
const CALIBRATION_STATUSES = new Set(["needed", "in_progress", "ready"]);
const PROJECT_STATUSES = new Set(["needs_calibration", "waiting_external_plan", "active", "paused", "completed"]);
const MEDIA_KINDS = new Set(["book", "movie", "series"]);
const MEDIA_STATUSES = new Set(["queued", "active", "completed", "dropped"]);

class LifeSystemService {
  constructor({ config = {}, now = () => new Date() } = {}) {
    this.config = config;
    this.now = now;
  }

  summary({ workspaceRoot = "", mediaLimit = 8 } = {}) {
    const state = this.read({ workspaceRoot });
    const limit = clampInteger(mediaLimit, 1, 50, 8);
    const sorted = [...state.media.items].sort(compareMediaItems);
    return {
      version: state.version,
      updatedAt: state.updatedAt,
      calibration: state.calibration,
      projects: state.projects,
      media: {
        queueLimits: state.media.queueLimits,
        active: sorted.filter((item) => item.status === "active").slice(0, limit),
        queued: sorted.filter((item) => item.status === "queued").slice(0, limit),
        recentCompleted: sorted.filter((item) => item.status === "completed").slice(0, limit),
        totalItems: state.media.items.length,
      },
      filePath: this.resolveFilePath({ workspaceRoot }),
    };
  }

  updateCalibration({ workspaceRoot = "", calibration = {} } = {}) {
    const state = this.read({ workspaceRoot });
    const current = state.calibration;
    const next = {
      status: hasOwn(calibration, "status")
        ? normalizeChoice(calibration.status, CALIBRATION_STATUSES, current.status)
        : current.status,
      reminderStyle: hasOwn(calibration, "reminderStyle")
        ? normalizeText(calibration.reminderStyle, 500)
        : current.reminderStyle,
      quietHours: hasOwn(calibration, "quietHours")
        ? normalizeText(calibration.quietHours, 200)
        : current.quietHours,
      accountabilityStyle: hasOwn(calibration, "accountabilityStyle")
        ? normalizeText(calibration.accountabilityStyle, 500)
        : current.accountabilityStyle,
      proactiveAreas: hasOwn(calibration, "proactiveAreas")
        ? normalizeTextList(calibration.proactiveAreas, 20, 160)
        : current.proactiveAreas,
      doNotTrack: hasOwn(calibration, "doNotTrack")
        ? normalizeTextList(calibration.doNotTrack, 20, 160)
        : current.doNotTrack,
      notes: hasOwn(calibration, "notes")
        ? normalizeText(calibration.notes, 2_000)
        : current.notes,
      updatedAt: this.nowIso(),
    };
    state.calibration = next;
    return this.write(state, { workspaceRoot });
  }

  updateProject({ workspaceRoot = "", project = {} } = {}) {
    const id = normalizeId(project.id);
    if (!id) {
      throw new Error("Life project id is required.");
    }
    const state = this.read({ workspaceRoot });
    const index = state.projects.findIndex((item) => item.id === id);
    const current = index >= 0 ? state.projects[index] : defaultProject(id);
    const next = {
      id,
      title: hasOwn(project, "title") ? normalizeText(project.title, 120) : current.title,
      kind: hasOwn(project, "kind") ? normalizeText(project.kind, 80) : current.kind,
      status: hasOwn(project, "status")
        ? normalizeChoice(project.status, PROJECT_STATUSES, current.status)
        : current.status,
      goal: hasOwn(project, "goal") ? normalizeText(project.goal, 1_000) : current.goal,
      currentFocus: hasOwn(project, "currentFocus")
        ? normalizeText(project.currentFocus, 1_000)
        : current.currentFocus,
      nextAction: hasOwn(project, "nextAction")
        ? normalizeText(project.nextAction, 1_000)
        : current.nextAction,
      cadence: hasOwn(project, "cadence") ? normalizeText(project.cadence, 500) : current.cadence,
      externalSystem: hasOwn(project, "externalSystem")
        ? normalizeText(project.externalSystem, 500)
        : current.externalSystem,
      berryRole: hasOwn(project, "berryRole")
        ? normalizeTextList(project.berryRole, 12, 200)
        : current.berryRole,
      durableFields: hasOwn(project, "durableFields")
        ? normalizeTextList(project.durableFields, 20, 100)
        : current.durableFields,
      notes: hasOwn(project, "notes") ? normalizeText(project.notes, 2_000) : current.notes,
      updatedAt: this.nowIso(),
    };
    if (!next.title) {
      throw new Error("Life project title is required.");
    }
    if (index >= 0) {
      state.projects[index] = next;
    } else {
      state.projects.push(next);
    }
    return this.write(state, { workspaceRoot });
  }

  upsertMedia({ workspaceRoot = "", media = {} } = {}) {
    const state = this.read({ workspaceRoot });
    const requestedId = normalizeId(media.id);
    const normalizedKind = normalizeChoice(media.kind, MEDIA_KINDS, "book");
    const normalizedTitle = normalizeText(media.title, 300);
    let index = requestedId
      ? state.media.items.findIndex((item) => item.id === requestedId)
      : -1;
    if (index < 0 && normalizedTitle) {
      const foldedTitle = normalizedTitle.toLocaleLowerCase();
      index = state.media.items.findIndex((item) => (
        item.kind === normalizedKind && item.title.toLocaleLowerCase() === foldedTitle
      ));
    }
    const current = index >= 0 ? state.media.items[index] : defaultMediaItem();
    const next = {
      id: requestedId || current.id || `media-${crypto.randomUUID()}`,
      kind: hasOwn(media, "kind") ? normalizedKind : current.kind,
      title: hasOwn(media, "title") ? normalizedTitle : current.title,
      status: hasOwn(media, "status")
        ? normalizeChoice(media.status, MEDIA_STATUSES, current.status)
        : current.status,
      startedAt: hasOwn(media, "startedAt") ? normalizeDate(media.startedAt) : current.startedAt,
      finishedAt: hasOwn(media, "finishedAt") ? normalizeDate(media.finishedAt) : current.finishedAt,
      whyChosen: hasOwn(media, "whyChosen") ? normalizeText(media.whyChosen, 1_000) : current.whyChosen,
      lastingImpression: hasOwn(media, "lastingImpression")
        ? normalizeText(media.lastingImpression, 2_000)
        : current.lastingImpression,
      changedView: hasOwn(media, "changedView")
        ? normalizeText(media.changedView, 2_000)
        : current.changedView,
      nextInterest: hasOwn(media, "nextInterest")
        ? normalizeText(media.nextInterest, 1_000)
        : current.nextInterest,
      notes: hasOwn(media, "notes") ? normalizeText(media.notes, 2_000) : current.notes,
      updatedAt: this.nowIso(),
    };
    if (!next.title) {
      throw new Error("Media title is required.");
    }
    if (next.status === "completed" && !next.finishedAt) {
      next.finishedAt = this.nowIso().slice(0, 10);
    }
    if (index >= 0) {
      state.media.items[index] = next;
    } else {
      state.media.items.push(next);
    }
    return this.write(state, { workspaceRoot });
  }

  listMedia({ workspaceRoot = "", filters = {} } = {}) {
    const state = this.read({ workspaceRoot });
    const kind = normalizeText(filters.kind).toLowerCase();
    const status = normalizeText(filters.status).toLowerCase();
    const limit = clampInteger(filters.limit, 1, 200, 50);
    const matching = [...state.media.items]
      .filter((item) => !kind || item.kind === kind)
      .filter((item) => !status || item.status === status)
      .sort(compareMediaItems);
    return { items: matching.slice(0, limit), total: matching.length };
  }

  read({ workspaceRoot = "" } = {}) {
    const filePath = this.resolveFilePath({ workspaceRoot });
    if (!fs.existsSync(filePath)) {
      return defaultState();
    }
    try {
      return normalizeState(JSON.parse(fs.readFileSync(filePath, "utf8")));
    } catch (error) {
      throw new Error(`Life system file is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  write(state, { workspaceRoot = "" } = {}) {
    const filePath = this.resolveFilePath({ workspaceRoot });
    const normalized = normalizeState({
      ...state,
      updatedAt: this.nowIso(),
    });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
      fs.renameSync(tempPath, filePath);
    } finally {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    }
    return this.summary({ workspaceRoot });
  }

  resolveFilePath({ workspaceRoot = "" } = {}) {
    const configured = normalizeText(this.config.lifeSystemFile);
    if (configured) {
      return path.resolve(configured);
    }
    const root = normalizeText(workspaceRoot) || normalizeText(this.config.workspaceRoot) || process.cwd();
    return path.join(path.resolve(root), "00-identity", "life-system.json");
  }

  nowIso() {
    return this.now().toISOString();
  }
}

function defaultState() {
  return {
    version: LIFE_SYSTEM_VERSION,
    updatedAt: null,
    calibration: {
      status: "needed",
      reminderStyle: "",
      quietHours: "",
      accountabilityStyle: "",
      proactiveAreas: [],
      doNotTrack: [],
      notes: "",
      updatedAt: null,
    },
    projects: [],
    media: {
      queueLimits: { books: 3, movies: 5 },
      items: [],
    },
  };
}

function defaultProject(id = "") {
  return {
    id,
    title: "",
    kind: "",
    status: "needs_calibration",
    goal: "",
    currentFocus: "",
    nextAction: "",
    cadence: "",
    externalSystem: "",
    berryRole: [],
    durableFields: [],
    notes: "",
    updatedAt: null,
  };
}

function defaultMediaItem() {
  return {
    id: "",
    kind: "book",
    title: "",
    status: "queued",
    startedAt: "",
    finishedAt: "",
    whyChosen: "",
    lastingImpression: "",
    changedView: "",
    nextInterest: "",
    notes: "",
    updatedAt: null,
  };
}

function normalizeState(raw = {}) {
  const defaults = defaultState();
  const calibration = raw.calibration && typeof raw.calibration === "object" ? raw.calibration : {};
  const media = raw.media && typeof raw.media === "object" ? raw.media : {};
  const queueLimits = media.queueLimits && typeof media.queueLimits === "object" ? media.queueLimits : {};
  return {
    version: LIFE_SYSTEM_VERSION,
    updatedAt: normalizeIsoTime(raw.updatedAt) || defaults.updatedAt,
    calibration: {
      status: normalizeChoice(calibration.status, CALIBRATION_STATUSES, defaults.calibration.status),
      reminderStyle: normalizeText(calibration.reminderStyle, 500),
      quietHours: normalizeText(calibration.quietHours, 200),
      accountabilityStyle: normalizeText(calibration.accountabilityStyle, 500),
      proactiveAreas: normalizeTextList(calibration.proactiveAreas, 20, 160),
      doNotTrack: normalizeTextList(calibration.doNotTrack, 20, 160),
      notes: normalizeText(calibration.notes, 2_000),
      updatedAt: normalizeIsoTime(calibration.updatedAt) || null,
    },
    projects: (Array.isArray(raw.projects) ? raw.projects : [])
      .map(normalizeProject)
      .filter((project) => project.id && project.title),
    media: {
      queueLimits: {
        books: clampInteger(queueLimits.books, 1, 20, defaults.media.queueLimits.books),
        movies: clampInteger(queueLimits.movies, 1, 30, defaults.media.queueLimits.movies),
      },
      items: (Array.isArray(media.items) ? media.items : [])
        .map(normalizeMediaItem)
        .filter((item) => item.id && item.title),
    },
  };
}

function normalizeProject(project = {}) {
  const base = defaultProject(normalizeId(project.id));
  return {
    ...base,
    title: normalizeText(project.title, 120),
    kind: normalizeText(project.kind, 80),
    status: normalizeChoice(project.status, PROJECT_STATUSES, base.status),
    goal: normalizeText(project.goal, 1_000),
    currentFocus: normalizeText(project.currentFocus, 1_000),
    nextAction: normalizeText(project.nextAction, 1_000),
    cadence: normalizeText(project.cadence, 500),
    externalSystem: normalizeText(project.externalSystem, 500),
    berryRole: normalizeTextList(project.berryRole, 12, 200),
    durableFields: normalizeTextList(project.durableFields, 20, 100),
    notes: normalizeText(project.notes, 2_000),
    updatedAt: normalizeIsoTime(project.updatedAt) || null,
  };
}

function normalizeMediaItem(item = {}) {
  const base = defaultMediaItem();
  return {
    ...base,
    id: normalizeId(item.id),
    kind: normalizeChoice(item.kind, MEDIA_KINDS, base.kind),
    title: normalizeText(item.title, 300),
    status: normalizeChoice(item.status, MEDIA_STATUSES, base.status),
    startedAt: normalizeDate(item.startedAt),
    finishedAt: normalizeDate(item.finishedAt),
    whyChosen: normalizeText(item.whyChosen, 1_000),
    lastingImpression: normalizeText(item.lastingImpression, 2_000),
    changedView: normalizeText(item.changedView, 2_000),
    nextInterest: normalizeText(item.nextInterest, 1_000),
    notes: normalizeText(item.notes, 2_000),
    updatedAt: normalizeIsoTime(item.updatedAt) || null,
  };
}

function normalizeText(value, maxLength = 10_000) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > maxLength ? text.slice(0, maxLength).trimEnd() : text;
}

function normalizeTextList(value, maxItems, maxLength) {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.map((item) => normalizeText(item, maxLength)).filter(Boolean))].slice(0, maxItems);
}

function normalizeId(value) {
  return normalizeText(value, 100).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function normalizeChoice(value, allowed, fallback) {
  const normalized = normalizeText(value).toLowerCase();
  return allowed.has(normalized) ? normalized : fallback;
}

function normalizeDate(value) {
  const normalized = normalizeText(value, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : "";
}

function normalizeIsoTime(value) {
  const normalized = normalizeText(value, 40);
  if (!normalized || !Number.isFinite(Date.parse(normalized))) {
    return null;
  }
  return new Date(normalized).toISOString();
}

function clampInteger(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

function compareMediaItems(a, b) {
  const aDate = a.finishedAt || a.startedAt || a.updatedAt || "";
  const bDate = b.finishedAt || b.startedAt || b.updatedAt || "";
  return bDate.localeCompare(aDate) || a.title.localeCompare(b.title);
}

function hasOwn(value, key) {
  return Boolean(value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, key));
}

module.exports = {
  LifeSystemService,
  defaultState,
  normalizeState,
};
