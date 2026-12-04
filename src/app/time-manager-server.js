const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const { TimeManagerService } = require("../services/time-manager-service");
const { LifeSystemService } = require("../services/life-system-service");
const { buildEnergyOverview } = require("../services/energy-overview");
const { buildEnergyFocusInsight } = require("../services/energy-focus");
const { CheckinConfigStore, resolveDefaultCheckinRange } = require("../core/checkin-config-store");
const { buildPetState } = require("./pet-state");
const { startClawdBridge } = require("./clawd-bridge");
const { run: runDailyRollup } = require("../jobs/daily-rollup");
const { run: runPatternsRecompute } = require("../jobs/patterns-recompute");

const TIME_MANAGER_ASSET_DIR = path.join(__dirname, "time-manager-assets");
const TIME_MANAGER_ASSETS = {
  "/assets/time-manager/main.css": { file: "main.css", type: "text/css; charset=utf-8" },
  "/assets/time-manager/main.js": { file: "main.js", type: "text/javascript; charset=utf-8" },
  "/assets/time-manager/stats.css": { file: "stats.css", type: "text/css; charset=utf-8" },
  "/assets/time-manager/stats.js": { file: "stats.js", type: "text/javascript; charset=utf-8" },
  "/assets/time-manager/life.css": { file: "life.css", type: "text/css; charset=utf-8" },
  "/assets/time-manager/life.js": { file: "life.js", type: "text/javascript; charset=utf-8" },
};

// Swiss Focus Rail — the built Vite app, served under /rail (same origin as the
// Time Manager). Build it with `npm --prefix apps/swiss-focus-rail run build`.
const RAIL_DIST_DIR = path.join(__dirname, "..", "..", "apps", "swiss-focus-rail", "dist");
const RAIL_CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

// `deviceObserver` is passed in rather than constructed here so the app process
// reuses its one instance instead of opening a second SQLite connection to the
// observer store. It stays optional: the Time Manager must run with the
// observer disabled, and /api/pet-state degrades to vitality-only.
function runTimeManagerServer({ config, host = "", port = 0, deviceObserver = null } = {}) {
  const service = new TimeManagerService({ config });
  const lifeSystem = new LifeSystemService({ config });
  const resolvedHost = normalizeText(host) || config.timeManagerHost || "127.0.0.1";
  const resolvedPort = normalizePort(port, config.timeManagerPort || 4426);
  const server = http.createServer(async (request, response) => {
    try {
      await routeRequest({ request, response, service, lifeSystem, deviceObserver });
    } catch (error) {
      writeJson(response, 500, {
        error: error instanceof Error ? error.message : String(error || "unknown error"),
      });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(resolvedPort, resolvedHost, () => {
      server.off("error", reject);
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : resolvedPort;
      // The Clawd bridge shares this process's service + observer instances so
      // the desktop pet and /api/pet-state can never disagree (one code path).
      if (config?.clawdBridgeEnabled === true) {
        startClawdBridge({ service, deviceObserver });
      }
      resolve({
        server,
        url: `http://${resolvedHost}:${actualPort}`,
      });
    });
  });
}

async function routeRequest({ request, response, service, lifeSystem, deviceObserver = null }) {
  const url = new URL(request.url || "/", "http://localhost");
  const method = request.method || "GET";

  if (method === "GET" && TIME_MANAGER_ASSETS[url.pathname]) {
    writeTimeManagerAsset(response, url.pathname);
    return;
  }

  if (method === "GET" && url.pathname === "/favicon.ico") {
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }

  if (method === "GET" && (url.pathname === "/rail" || url.pathname.startsWith("/rail/"))) {
    writeRailAsset(response, url.pathname);
    return;
  }

  if (method === "GET" && url.pathname === "/") {
    writeHtml(response, renderHtml());
    return;
  }

  if (method === "GET" && url.pathname === "/stats") {
    writeHtml(response, renderStatsHtml());
    return;
  }

  if (method === "GET" && url.pathname === "/life") {
    writeHtml(response, renderLifeHtml());
    return;
  }

  if (method === "GET" && url.pathname === "/api/life") {
    writeJson(response, 200, lifeSystem.summary({
      workspaceRoot: service.config.workspaceRoot,
      mediaLimit: Number(url.searchParams.get("mediaLimit") || 8),
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/status") {
    writeJson(response, 200, service.getStatus());
    return;
  }

  if (method === "GET" && url.pathname === "/api/settings") {
    writeJson(response, 200, service.getSettings());
    return;
  }

  if (method === "PATCH" && url.pathname === "/api/settings") {
    writeJson(response, 200, service.updateSettings(await readJsonBody(request)));
    return;
  }

  if (method === "GET" && url.pathname === "/api/projects") {
    writeJson(response, 200, service.listProjects());
    return;
  }

  if (method === "GET" && url.pathname === "/api/energy") {
    writeJson(response, 200, {
      latest: service.getLatestEnergyCheckin(),
      recent: service.listEnergyCheckins({ limit: Number(url.searchParams.get("limit") || 8) }),
    });
    return;
  }

  if (method === "POST" && url.pathname === "/api/energy") {
    writeJson(response, 200, service.recordEnergyCheckin(await readJsonBody(request)));
    return;
  }

  if (method === "GET" && url.pathname === "/api/presence-score") {
    writeJson(response, 200, service.getPresenceScore({
      date: url.searchParams.get("date") || "",
      historyDays: Number(url.searchParams.get("historyDays") || 60),
    }));
    return;
  }

  // Ambient surface for apps/menubar-pet. Polled every few seconds, so it must
  // stay cheap and must never fail loudly — buildPetState swallows its own
  // read errors and degrades rather than 500-ing at a status item.
  if (method === "GET" && url.pathname === "/api/pet-state") {
    response.setHeader("cache-control", "no-store");
    writeJson(response, 200, buildPetState({ service, deviceObserver }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/energy-overview") {
    writeJson(response, 200, buildEnergyOverview({
      service,
      days: Number(url.searchParams.get("days") || 14),
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/notification-policy") {
    writeJson(response, 200, readNotificationPolicy(service.config));
    return;
  }

  if (method === "GET" && url.pathname === "/api/habits") {
    writeJson(response, 200, readDailyHabits({
      workspaceRoot: service.config.workspaceRoot,
      habitsFile: service.config.habitsFile,
      timeZone: service.resolveTimeZone(),
      date: url.searchParams.get("date") || "",
    }));
    return;
  }

  if (method === "PATCH" && url.pathname === "/api/habits") {
    writeJson(response, 200, updateDailyHabits({
      workspaceRoot: service.config.workspaceRoot,
      habitsFile: service.config.habitsFile,
      timeZone: service.resolveTimeZone(),
      date: url.searchParams.get("date") || "",
      patch: await readJsonBody(request),
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/tasks") {
    writeJson(response, 200, service.listTasks({
      includeCompleted: url.searchParams.get("includeCompleted") === "true",
      includeHidden: url.searchParams.get("includeHidden") === "true",
    }));
    return;
  }

  if (method === "POST" && url.pathname === "/api/tasks") {
    writeJson(response, 200, service.createTask(await readJsonBody(request)));
    return;
  }

  const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (taskMatch && method === "PATCH") {
    writeJson(response, 200, service.updateTask({
      ...(await readJsonBody(request)),
      taskId: decodeURIComponent(taskMatch[1]),
    }));
    return;
  }

  const completeMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/complete$/);
  if (completeMatch && method === "POST") {
    writeJson(response, 200, service.completeTask({
      ...(await readJsonBody(request)),
      taskId: decodeURIComponent(completeMatch[1]),
    }));
    return;
  }

  const hideMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/hide$/);
  if (hideMatch && method === "POST") {
    writeJson(response, 200, service.hideTask({
      ...(await readJsonBody(request)),
      taskId: decodeURIComponent(hideMatch[1]),
    }));
    return;
  }

  if (taskMatch && method === "DELETE") {
    writeJson(response, 200, service.deleteTask({
      taskId: decodeURIComponent(taskMatch[1]),
    }));
    return;
  }

  if (method === "POST" && url.pathname === "/api/sessions/start") {
    writeJson(response, 200, service.startSession(await readJsonBody(request)));
    return;
  }

  if (method === "POST" && url.pathname === "/api/sessions/stop") {
    writeJson(response, 200, service.stopSession(await readJsonBody(request)));
    return;
  }

  if (method === "POST" && url.pathname === "/api/sessions/advance") {
    writeJson(response, 200, service.advanceElapsedSession(await readJsonBody(request)));
    return;
  }

  const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (sessionMatch && method === "DELETE") {
    writeJson(response, 200, service.deleteSession({
      sessionId: decodeURIComponent(sessionMatch[1]),
    }));
    return;
  }

  if (method === "POST" && url.pathname === "/api/sessions/pause") {
    writeJson(response, 200, service.pauseSession(await readJsonBody(request)));
    return;
  }

  if (method === "POST" && url.pathname === "/api/sessions/resume") {
    writeJson(response, 200, service.resumeSession(await readJsonBody(request)));
    return;
  }

  if (method === "PUT" && /^\/api\/sessions\/[^/]+\/pause-reason$/.test(url.pathname)) {
    const sessionId = decodeURIComponent(url.pathname.split("/")[3]);
    const body = await readJsonBody(request);
    writeJson(response, 200, service.setSessionPauseReason({ sessionId, reason: body.reason || "" }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/today") {
    writeJson(response, 200, service.getTodayTimeline({
      date: url.searchParams.get("date") || "",
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/sessions") {
    const timeZone = service.resolveTimeZone();
    const targetDate = normalizeDate(url.searchParams.get("date") || "") || formatLocalDate(new Date(), timeZone);
    const sessions = service.store.getSessionsForDate(targetDate, timeZone)
      .map((row) => service.buildSessionResult(row));
    writeJson(response, 200, { date: targetDate, actual: sessions });
    return;
  }

  // --- Daily plan ---
  if (method === "GET" && url.pathname === "/api/plan") {
    writeJson(response, 200, service.getDailyPlan({
      date: url.searchParams.get("date") || "",
    }));
    return;
  }

  if (method === "PUT" && url.pathname === "/api/plan") {
    const body = await readJsonBody(request);
    writeJson(response, 200, service.setDailyPlan(body));
    return;
  }

  // --- Fixed blocks ---
  if (method === "GET" && url.pathname === "/api/fixed-blocks") {
    writeJson(response, 200, service.listFixedBlocks({
      date: url.searchParams.get("date") || "",
      from: url.searchParams.get("from") || "",
      to: url.searchParams.get("to") || "",
    }));
    return;
  }

  if (method === "POST" && url.pathname === "/api/fixed-blocks") {
    writeJson(response, 200, service.createFixedBlock(await readJsonBody(request)));
    return;
  }

  const fixedBlockMatch = url.pathname.match(/^\/api\/fixed-blocks\/([^/]+)$/);
  if (fixedBlockMatch && method === "PATCH") {
    writeJson(response, 200, service.updateFixedBlock({
      ...(await readJsonBody(request)),
      id: decodeURIComponent(fixedBlockMatch[1]),
    }));
    return;
  }

  if (fixedBlockMatch && method === "DELETE") {
    writeJson(response, 200, service.deleteFixedBlock({
      id: decodeURIComponent(fixedBlockMatch[1]),
    }));
    return;
  }

  // --- Stats ---
  if (method === "GET" && url.pathname === "/api/stats/day") {
    writeJson(response, 200, await getDailyStatsWithFallback({ service, date: url.searchParams.get("date") || "" }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/energy-focus") {
    const days = Math.min(90, Math.max(7, Number(url.searchParams.get("days") || 30)));
    const timeZone = service.resolveTimeZone();
    const toLocalDate = (at) => formatLocalDate(at, timeZone);
    const today = formatLocalDate(new Date(), timeZone);
    const fromDate = shiftIsoDate(today, -(days - 1));
    const dailyFocus = [];
    for (const date of eachDateInclusive(fromDate, today)) {
      const summary = date === today
        ? buildLiveDailyStats(service, date, timeZone)
        : service.getDailySummary(date);
      if (summary) {
        dailyFocus.push({ date, focusMinutes: summary.focusMinutes || 0 });
      }
    }
    writeJson(response, 200, buildEnergyFocusInsight({
      checkins: service.listEnergyCheckins({ limit: 500, from: `${fromDate}T00:00:00Z` }),
      dailyFocus,
      toLocalDate,
    }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/stats/range") {
    writeJson(response, 200, await getStatsRangeWithFallback({
      service,
      from: url.searchParams.get("from") || "",
      to: url.searchParams.get("to") || "",
    }));
    return;
  }

  // --- Agent events ---
  if (method === "GET" && url.pathname === "/api/events/recent") {
    const limit = Number(url.searchParams.get("limit") || "20");
    writeJson(response, 200, service.listRecentAgentEvents(limit));
    return;
  }

  // --- Recommender ---
  if (method === "GET" && url.pathname === "/api/recommend/next") {
    const nowParam = url.searchParams.get("now") || "";
    const limitParam = url.searchParams.get("limit") || "5";
    writeJson(response, 200, service.recommendCandidates({
      now: nowParam || undefined,
      limit: Number(limitParam) || 5,
    }));
    return;
  }

  // --- Task abandonment ---
  const abandonMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/abandon$/);
  if (abandonMatch && method === "POST") {
    writeJson(response, 200, service.abandonTask({
      taskId: decodeURIComponent(abandonMatch[1]),
    }));
    return;
  }

  // --- Event actions ---
  const eventActionMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/action$/);
  if (eventActionMatch && method === "POST") {
    writeJson(response, 200, service.handleEventAction({
      eventId: decodeURIComponent(eventActionMatch[1]),
      ...(await readJsonBody(request)),
    }));
    return;
  }

  // --- Goals ---
  if (method === "GET" && url.pathname === "/api/goals") {
    writeJson(response, 200, service.listGoals({ status: "" }));
    return;
  }

  if (method === "POST" && url.pathname === "/api/goals") {
    writeJson(response, 200, await service.addGoal(await readJsonBody(request)));
    return;
  }

  const milestoneListMatch = url.pathname.match(/^\/api\/goals\/([^/]+)\/milestones$/);
  if (milestoneListMatch && method === "POST") {
    writeJson(response, 200, await service.addGoalMilestone({
      ...(await readJsonBody(request)),
      goalId: decodeURIComponent(milestoneListMatch[1]),
    }));
    return;
  }

  const milestoneItemMatch = url.pathname.match(/^\/api\/goals\/([^/]+)\/milestones\/([^/]+)$/);
  if (milestoneItemMatch && method === "PATCH") {
    writeJson(response, 200, await service.editGoalMilestone({
      ...(await readJsonBody(request)),
      goalId: decodeURIComponent(milestoneItemMatch[1]),
      milestoneId: decodeURIComponent(milestoneItemMatch[2]),
    }));
    return;
  }

  if (milestoneItemMatch && method === "DELETE") {
    writeJson(response, 200, await service.deleteGoalMilestone({
      goalId: decodeURIComponent(milestoneItemMatch[1]),
      milestoneId: decodeURIComponent(milestoneItemMatch[2]),
    }));
    return;
  }

  const goalCompleteMatch = url.pathname.match(/^\/api\/goals\/([^/]+)\/complete$/);
  if (goalCompleteMatch && method === "POST") {
    writeJson(response, 200, await service.completeGoal({
      ...(await readJsonBody(request)),
      goalId: decodeURIComponent(goalCompleteMatch[1]),
    }));
    return;
  }

  const goalMilestoneCompleteMatch = url.pathname.match(/^\/api\/goals\/([^/]+)\/milestones\/([^/]+)\/complete$/);
  if (goalMilestoneCompleteMatch && method === "POST") {
    writeJson(response, 200, await service.completeGoalMilestone({
      ...(await readJsonBody(request)),
      goalId: decodeURIComponent(goalMilestoneCompleteMatch[1]),
      milestoneId: decodeURIComponent(goalMilestoneCompleteMatch[2]),
    }));
    return;
  }

  // --- Stats patterns ---
  if (method === "GET" && url.pathname === "/api/stats/patterns") {
    let patterns = service.store.getAllPatterns();
    if (!patterns || !Object.keys(patterns).length) {
      await runPatternsRecompute(service.config);
      patterns = service.store.getAllPatterns();
    }
    writeJson(response, 200, patterns);
    return;
  }

  // --- Pause reason stats ---
  if (method === "GET" && url.pathname === "/api/stats/pause-reasons") {
    const tz = service.resolveTimeZone();
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const rows = service.store.db.prepare(`
      SELECT pause_reason, COUNT(*) as count
      FROM timer_sessions
      WHERE deleted_at IS NULL AND pause_reason IS NOT NULL AND start_at >= ?
      GROUP BY pause_reason
      ORDER BY count DESC
    `).all(since);
    writeJson(response, 200, { reasons: rows });
    return;
  }

  // --- Stats today (live) ---
  if (method === "GET" && url.pathname === "/api/stats/today") {
    const tz = service.resolveTimeZone();
    const today = formatLocalDate(new Date(), tz);
    const sessions = service.store.listSessions().map((row) => service.buildSessionResult(row));
    const todaySessions = sessions.filter((s) => {
      const sDate = s.startAt ? new Date(s.startAt).toLocaleDateString("en-CA", { timeZone: tz }) : "";
      return sDate === today;
    });
    const mins = (mode) => Math.round(todaySessions.filter((s) => s.mode === mode && s.endAt).reduce((t, s) => t + (s.actualSeconds || 0), 0) / 60);
    const focusMinutes = mins("pomo") + mins("stopwatch");
    writeJson(response, 200, {
      date: today,
      focusMinutes,
      pomosCompleted: todaySessions.filter((s) => s.mode === "pomo" && s.endAt).length,
      pomoMinutes: mins("pomo"),
      stopwatchMinutes: mins("stopwatch"),
      mealMinutes: mins("meal"),
      driftMinutes: mins("drift"),
      adminMinutes: mins("admin"),
      breakMinutes: mins("short_break") + mins("long_break"),
      totalLoggedMinutes: todaySessions.filter((s) => s.endAt).reduce((t, s) => t + Math.round((s.actualSeconds || 0) / 60), 0),
    });
    return;
  }

  writeJson(response, 404, { error: "Not found." });
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.length > 1024 * 1024) {
        reject(new Error("Request body too large."));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    request.on("error", reject);
  });
}

function writeHtml(response, html) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(html);
}

function writeJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload, null, 2));
}

function writeRailAsset(response, pathname) {
  // "/rail" and "/rail/" -> index.html; "/rail/<file>" -> dist/<file>.
  let rel = pathname.replace(/^\/rail\/?/, "");
  if (rel === "" || rel === "index.html") rel = "index.html";
  const filePath = path.normalize(path.join(RAIL_DIST_DIR, rel));
  // Contain within the dist dir (no path traversal).
  if (!filePath.startsWith(RAIL_DIST_DIR)) {
    writeJson(response, 403, { error: "Forbidden." });
    return;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    if (!fs.existsSync(RAIL_DIST_DIR)) {
      writeHtml(
        response,
        "<h1>Swiss Focus Rail isn't built yet.</h1><p>Run <code>npm --prefix apps/swiss-focus-rail run build</code>, then reload.</p>",
      );
      return;
    }
    writeJson(response, 404, { error: "Not found." });
    return;
  }
  const type = RAIL_CONTENT_TYPES[path.extname(filePath)] || "application/octet-stream";
  response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  response.end(fs.readFileSync(filePath));
}

function writeTimeManagerAsset(response, pathname) {
  const asset = TIME_MANAGER_ASSETS[pathname];
  if (!asset) {
    writeJson(response, 404, { error: "Not found." });
    return;
  }
  const filePath = path.join(TIME_MANAGER_ASSET_DIR, asset.file);
  if (!fs.existsSync(filePath)) {
    writeJson(response, 404, { error: "Not found." });
    return;
  }
  response.writeHead(200, {
    "content-type": asset.type,
    "cache-control": "no-store",
  });
  response.end(fs.readFileSync(filePath));
}

async function getDailyStatsWithFallback({ service, date = "" }) {
  const timeZone = service.resolveTimeZone();
  const targetDate = normalizeDate(date) || formatLocalDate(new Date(), timeZone);
  const today = formatLocalDate(new Date(), timeZone);
  if (targetDate === today) {
    return buildLiveDailyStats(service, targetDate, timeZone);
  }
  let summary = service.getDailySummary(targetDate);
  if (!summary) {
    await runDailyRollup(service.config, { date: targetDate });
    summary = service.getDailySummary(targetDate);
  }
  return summary;
}

async function getStatsRangeWithFallback({ service, from = "", to = "" }) {
  const fromDate = normalizeDate(from);
  const toDate = normalizeDate(to);
  if (!fromDate || !toDate) {
    throw new Error("Invalid date range. Use YYYY-MM-DD.");
  }
  const timeZone = service.resolveTimeZone();
  const today = formatLocalDate(new Date(), timeZone);
  const rows = [];
  for (const date of eachDateInclusive(fromDate, toDate)) {
    if (date === today) {
      rows.push(buildLiveDailyStats(service, date, timeZone));
      continue;
    }
    let summary = service.getDailySummary(date);
    if (!summary) {
      await runDailyRollup(service.config, { date });
      summary = service.getDailySummary(date);
    }
    if (summary) {
      rows.push(summary);
    }
  }
  return rows;
}

function buildLiveDailyStats(service, date, timeZone) {
  const sessions = service.store.getSessionsForDate(date, timeZone);
  let focusMinutes = 0;
  let driftMinutes = 0;
  let adminMinutes = 0;
  let mealMinutes = 0;
  let breakMinutes = 0;
  let pomosCompleted = 0;
  const focusByHour = {};

  for (const session of sessions) {
    if (!session.end_at) {
      continue;
    }
    const startMs = Date.parse(session.start_at);
    const endMs = Date.parse(session.end_at);
    const pausedSeconds = Number(session.paused_seconds || 0);
    const actualMinutes = Math.round(Math.max(0, Math.round((endMs - startMs) / 1000) - pausedSeconds) / 60);
    if (session.mode === "pomo" || session.mode === "stopwatch") {
      focusMinutes += actualMinutes;
      if (session.mode === "pomo") {
        pomosCompleted += 1;
      }
      const hour = Number(new Intl.DateTimeFormat("en-US", {
        timeZone,
        hour: "numeric",
        hour12: false,
      }).format(new Date(session.start_at)));
      focusByHour[hour] = (focusByHour[hour] || 0) + actualMinutes;
    } else if (session.mode === "drift") {
      driftMinutes += actualMinutes;
    } else if (session.mode === "admin") {
      adminMinutes += actualMinutes;
    } else if (session.mode === "meal") {
      mealMinutes += actualMinutes;
    } else if (session.mode === "short_break" || session.mode === "long_break") {
      breakMinutes += actualMinutes;
    }
  }

  let peakHour = null;
  let peakHourMinutes = 0;
  for (const [hourText, minutes] of Object.entries(focusByHour)) {
    if (minutes > peakHourMinutes) {
      peakHour = Number(hourText);
      peakHourMinutes = minutes;
    }
  }
  const denominator = focusMinutes + driftMinutes + adminMinutes;
  const focusRatio = denominator > 0 ? focusMinutes / denominator : 0;
  const plan = service.getDailyPlan({ date });
  const blocks = Array.isArray(plan?.plan?.blocks) ? plan.plan.blocks : [];
  const plannedMinutes = blocks.reduce((sum, block) => {
    return sum + Math.max(0, Number(block.endMinute || 0) - Number(block.startMinute || 0));
  }, 0);

  return {
    id: `live:${date}`,
    date,
    summaryText: "",
    focusMinutes,
    driftMinutes,
    adminMinutes,
    mealMinutes,
    breakMinutes,
    pomosCompleted,
    tasksCompleted: service.listTasks({ includeCompleted: true, includeHidden: true }).tasks.filter((task) => {
      return task.completedAt && formatLocalDate(new Date(task.completedAt), timeZone) === date;
    }).length,
    tasksPlanned: new Set(blocks.map((block) => block.taskId).filter(Boolean)).size,
    plannedMinutes,
    focusRatio,
    peakHour,
    adherenceScore: plannedMinutes > 0 ? Math.min(1, focusMinutes / plannedMinutes) : null,
    narrative: "",
    rolledUpAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function shiftIsoDate(date, days) {
  const parsed = new Date(`${date}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function eachDateInclusive(from, to) {
  const start = parseLocalDate(from);
  const end = parseLocalDate(to);
  if (!start || !end || start.getTime() > end.getTime()) {
    throw new Error("Invalid date range. Use YYYY-MM-DD.");
  }
  const dates = [];
  const cursor = new Date(start);
  while (cursor.getTime() <= end.getTime()) {
    dates.push(formatDateParts(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return dates;
}

function parseLocalDate(value) {
  const normalized = normalizeDate(value);
  if (!normalized) {
    return null;
  }
  const [year, month, day] = normalized.split("-").map((part) => Number.parseInt(part, 10));
  return new Date(year, month - 1, day);
}

function formatDateParts(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function renderHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pomo</title>
    <link rel="stylesheet" href="/assets/time-manager/main.css">
</head>
<body>
  <main>
    <header>
      <div>
        <h1>Pomo</h1>
        <div class="muted" id="todayLabel"></div>
        <div class="header-stats" id="headerStats"></div>
      </div>
      <div class="row">
        <span class="header-nav"><a href="/rail">🚆 Rail</a></span>
        <span class="header-nav"><a href="/stats">Stats</a></span>
        <button class="ghost" id="settingsBtn">Settings</button>
        <button class="ghost" id="refreshBtn">Refresh</button>
      </div>
    </header>

    <section class="panel stack" id="tasksSection">
      <div class="task-toolbar">
        <h2>Tasks</h2>
        <div class="task-toolbar-actions">
          <button id="addTaskBtn" type="button">Add Task</button>
          <label><input id="showHiddenTasks" type="checkbox"> Show hidden</label>
        </div>
      </div>
      <div class="task-list" id="taskList"></div>
      <button class="add-task-inline" id="addTaskBottomBtn" type="button">Add Task</button>
      <div class="estimate-box">
        <span>Pomos: <strong id="pomoEstimate">0 / 0</strong></span>
        <span>Finish at: <strong id="finishEstimate">--:--</strong> <span class="muted" id="durationEstimate"></span></span>
      </div>
    </section>

    <section class="panel timer" id="timerPanel">
        <div>
          <div class="muted" id="activeLabel">Idle</div>
          <div class="clock" id="clock">00:00</div>
        </div>
        <div class="row">
          <select id="mode">
            <option value="pomo">Pomo</option>
            <option value="short_break">Short break</option>
            <option value="long_break">Long break</option>
            <option value="stopwatch">Stopwatch</option>
            <option value="drift">Drift / unplanned</option>
            <option value="admin">Admin / overhead</option>
            <option value="meal">Meal</option>
          </select>
          <input id="plannedMinutes" type="number" min="0" value="25" aria-label="Minutes">
          <button id="startBtn">Start</button>
          <div style="position:relative;display:inline-block;">
            <button class="secondary" id="pauseBtn" disabled hidden>Pause</button>
            <div class="pause-reason-bar" id="pauseReasonBar">
              <span>Why pausing?</span>
              <button data-reason="interrupted">Interrupted</button>
              <button data-reason="distracted">Distracted</button>
              <button data-reason="blocked">Blocked</button>
              <button data-reason="physical">Physical need</button>
              <button data-reason="task_switch">Task switch</button>
              <button class="reason-skip" id="pauseReasonSkip">Skip</button>
            </div>
            <button class="secondary" id="resumeBtn" disabled hidden>Resume</button>
          </div>
          <button class="danger" id="stopBtn" disabled hidden>Stop</button>
        </div>
        <div id="resumePrompt" style="display:none;" class="resume-prompt">
          <span>Resume paused pomo?</span>
          <button id="resumePomoBtn">Yes, resume</button>
          <button class="secondary" id="skipResumeBtn">No thanks</button>
        </div>
        <div class="error" id="error"></div>
        <div id="audioRow" style="display:none;">
          <div class="audio-controls">
            <span class="muted audio-label">♪ Focus audio</span>
            <button class="secondary" id="audioPauseBtn" type="button">Pause audio</button>
            <button class="secondary" id="audioMuteBtn" type="button">Mute</button>
            <button class="secondary" id="audioVideoBtn" type="button">Show video</button>
          </div>
          <iframe id="audioFrame" class="collapsed" style="width:100%;border:0;border-radius:6px;" allow="autoplay" allowfullscreen></iframe>
        </div>
    </section>

    <section class="panel stack" id="daySection">
        <div class="day-toolbar">
          <div>
            <h2 id="dayGridTitle">Today</h2>
            <div class="muted" id="todaySummary"></div>
          </div>
          <div class="row">
            <span class="btn-group">
              <button class="secondary" id="dayPrevBtn" type="button">&#8592;</button>
              <button class="secondary" id="dayTodayBtn" type="button">Today</button>
              <button class="secondary" id="dayNextBtn" type="button">&#8594;</button>
            </span>
            <button class="ghost" id="scrollNowBtn" type="button">Now</button>
            <button class="ghost" id="shiftPlanBtn" type="button" title="Shift all future plan blocks to start from now">Shift plan →</button>
            <button class="secondary" id="addBlockBtn" type="button">Add Block</button>
          </div>
        </div>
        <div id="dayGrid"></div>
    </section>

    <section class="stack" id="sidePanel">
      <div class="panel stack" id="bossSaysPanel" hidden>
        <div class="panel-title-row">
          <h2>Notifications</h2>
          <span class="muted" id="notificationPolicySummary"></span>
        </div>
        <div id="bossSaysList" class="stack"></div>
      </div>
      <div class="panel stack" id="energyPanel">
        <div class="panel-title-row">
          <h2>Energy &amp; recovery</h2>
          <div class="muted" id="energyLatest">Not checked in</div>
        </div>
        <div class="segmented" id="energyButtons" role="group" aria-label="Current energy">
          <button class="secondary" type="button" data-energy="low">Low</button>
          <button class="secondary" type="button" data-energy="medium">Okay</button>
          <button class="secondary" type="button" data-energy="high">High</button>
        </div>
        <div class="energy-history" id="energyHistory"></div>
        <div class="recovery-head">
          <strong id="recoveryPacing">Recovery pending</strong>
          <span class="muted" id="recoveryDate">No synced data</span>
        </div>
        <div class="recovery-metrics" id="recoveryMetrics"></div>
        <div class="recovery-foot muted">
          <span id="recoveryBaseline">Baseline 0/5 days</span>
          <span id="peakFocusWindow">Peak focus learning</span>
        </div>
      </div>
      <div class="panel stack" id="habitsPanel">
        <h2>Habits</h2>
        <div id="habitsList" class="habits-grid"></div>
        <textarea id="habitNotes" class="habit-notes" placeholder="Notes"></textarea>
      </div>
      <div class="panel stack" id="presencePanel">
        <div class="panel-title-row">
          <h2>Showing up</h2>
          <div class="muted" id="presenceLevel">—</div>
        </div>
        <div class="presence-score-row">
          <strong id="presenceToday">0</strong><span class="muted presence-outof">/100 today</span>
          <span class="muted" id="presenceStreakLine"></span>
        </div>
        <div class="presence-components" id="presenceComponents"></div>
        <div class="presence-days" id="presenceDays"></div>
        <div class="muted presence-foot" id="presenceLevelProgress"></div>
      </div>
      <div class="panel stack" id="goalsPanel">
        <div class="panel-title-row">
          <h2>Current goals</h2>
          <button class="ghost" id="addGoalBtn" type="button">+ Goal</button>
        </div>
        <div id="goalsList" class="goals-list"></div>
      </div>
    </section>
  </main>

  <dialog id="notificationDialog">
    <div class="dialog-head">
      <h2 id="notificationTitle">Time check</h2>
      <button class="secondary icon-button" id="closeNotificationDialog" type="button">x</button>
    </div>
    <div class="dialog-body stack">
      <div id="notificationBody"></div>
      <div class="row">
        <button id="notificationDiscussBtn" type="button">Ask agent</button>
        <button class="secondary" id="notificationAcknowledgeBtn" type="button">Got it</button>
      </div>
    </div>
  </dialog>

  <dialog id="taskDialog">
    <div class="dialog-head">
      <h2 id="taskDialogTitle">Add Task</h2>
      <button class="secondary icon-button" id="closeTaskDialog" type="button">x</button>
    </div>
    <div class="dialog-body">
      <form class="stack" id="taskForm">
        <label>Task<input id="taskTitle" required maxlength="180"></label>
        <div class="two">
          <label>Project
            <select id="projectSelect"></select>
            <input id="projectName" maxlength="120" placeholder="New project name" hidden>
          </label>
          <label>Estimate
            <span class="row">
              <input id="estimateValue" type="number" min="0" value="1">
              <select id="estimateUnit">
                <option value="pomo">pomos</option>
                <option value="minute">minutes</option>
              </select>
            </span>
          </label>
        </div>
        <div class="two">
          <label>Deadline<input id="taskDeadline" type="datetime-local"></label>
          <label>Priority
            <select id="taskPriority">
              <option value="0">Low</option>
              <option value="1" selected>Normal</option>
              <option value="2">High</option>
              <option value="3">Urgent</option>
            </select>
          </label>
        </div>
        <div class="two">
          <label>Energy
            <select id="taskEnergy">
              <option value="low">Low</option>
              <option value="medium" selected>Medium</option>
              <option value="high">High</option>
            </select>
          </label>
          <label>Goal ref<input id="taskGoalRef" maxlength="240" placeholder="link to goal" list="goalRefList"><datalist id="goalRefList"></datalist></label>
        </div>
        <label>Parent task
          <select id="taskParent"><option value="">No parent</option></select>
        </label>
        <label>Definition of done / notes
          <textarea id="taskNotes" maxlength="1000" placeholder="What will be true when this action is finished?"></textarea>
        </label>
        <label>Park until (optional — hide from plan until this date)
          <input id="taskDeferUntil" type="date">
        </label>
        <button id="taskSubmitBtn" type="submit">Add Task</button>
      </form>
    </div>
  </dialog>

  <dialog id="settingsDialog">
    <div class="dialog-head">
      <h2>Settings</h2>
      <button class="secondary icon-button" id="closeSettingsDialog" type="button">x</button>
    </div>
    <div class="dialog-body">
      <form class="stack" id="settingsForm">
        <div class="settings-grid">
          <label>Pomodoro<input id="settingPomodoro" type="number" min="1"></label>
          <label>Short Break<input id="settingShortBreak" type="number" min="1"></label>
          <label>Long Break<input id="settingLongBreak" type="number" min="1"></label>
          <label>Long Interval<input id="settingLongInterval" type="number" min="1"></label>
          <label>Alarm Repeat<input id="settingAlarmRepeat" type="number" min="1"></label>
          <label>Alarm Volume<input id="settingFocusVolume" type="number" min="0" max="100"></label>
        </div>
        <label class="toggle-row"><input id="settingAutoBreaks" type="checkbox"> Auto start breaks</label>
        <label class="toggle-row"><input id="settingAutoPomos" type="checkbox"> Auto start pomodoros</label>
        <label class="toggle-row"><input id="settingAutoCheck" type="checkbox"> Auto check tasks when estimate is reached</label>
        <label class="toggle-row"><input id="settingCheckBottom" type="checkbox"> Checked tasks to bottom</label>
        <label>Background audio (YouTube URL)
          <input id="settingWhiteNoiseUrl" type="url" placeholder="https://www.youtube.com/watch?v=...">
        </label>
        <button type="submit">Save Settings</button>
      </form>
    </div>
  </dialog>

  <dialog id="goalDialog">
    <div class="dialog-head">
      <h2>Add Goal</h2>
      <button class="secondary icon-button" id="closeGoalDialog" type="button">x</button>
    </div>
    <div class="dialog-body">
      <form class="stack" id="goalForm">
        <label>Goal<input id="goalTitle" required maxlength="180" placeholder="Outcome, not activity"></label>
        <label>Under (parent goal)
          <select id="goalParent"><option value="">Top level</option></select>
        </label>
        <div class="muted" style="font-size:12px;">Writes into the Goals markdown (source of truth) and syncs back here.</div>
        <button type="submit">Add Goal</button>
      </form>
    </div>
  </dialog>

  <dialog id="blockDialog">
    <div class="dialog-head">
      <h2>Add Timeline Block</h2>
      <button class="secondary icon-button" id="closeBlockDialog" type="button">x</button>
    </div>
    <div class="dialog-body">
      <form class="stack" id="blockForm">
        <div class="two">
          <label>Type
            <select id="blockType">
              <option value="pomo">Task block</option>
              <option value="fixed">Fixed block</option>
              <option value="meal">Meal block</option>
              <option value="admin">Admin block</option>
              <option value="drift">Drift block</option>
            </select>
          </label>
          <label>Kind
            <select id="blockKind">
              <option value="deep_work">Deep work</option>
              <option value="meeting">Meeting</option>
              <option value="commitment">Commitment</option>
              <option value="meal">Meal</option>
              <option value="admin">Admin</option>
              <option value="drift">Drift</option>
              <option value="personal">Personal</option>
              <option value="buffer">Buffer</option>
              <option value="class">Class</option>
            </select>
          </label>
        </div>
        <label>Task
          <select id="blockTaskSelect"></select>
        </label>
        <label>Title
          <input id="blockTitle" maxlength="180" placeholder="Meeting, commitment, or note">
        </label>
        <div class="two">
          <label>Start
            <input id="blockStartTime" type="time" step="300" required>
          </label>
          <label>Minutes
            <input id="blockDuration" type="number" min="5" step="5" value="25">
          </label>
        </div>
        <button type="submit">Save Block</button>
      </form>
    </div>
  </dialog>

    <script src="/assets/time-manager/main.js"></script>
</body>
</html>`;
}

function renderStatsHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pomo — Stats</title>
    <link rel="stylesheet" href="/assets/time-manager/stats.css">
</head>
<body>
  <main>
    <header>
      <div><h1>Stats</h1><div class="muted" id="statsSubtitle">Loading...</div></div>
      <a href="/">← Back</a>
    </header>
    <div class="panel" id="todayBreakdown">
      <h2>Today</h2>
      <div id="todayBreakdownInner"><div class="loading">Loading...</div></div>
    </div>
    <div class="grid2">
      <div class="panel" id="focusPanel">
        <h2>Last 7 days — focus minutes</h2>
        <div class="chart-wrap" id="focusChart"><div class="loading">Loading...</div></div>
      </div>
      <div class="panel" id="ratioPanel">
        <h2>Focus ratio trend</h2>
        <div class="chart-wrap" id="ratioChart"><div class="loading">Loading...</div></div>
      </div>
    </div>
    <div class="panel" id="projectsPanel">
      <h2>Top projects (last 30 days)</h2>
      <div id="projectsChart"><div class="loading">Loading...</div></div>
    </div>
    <div class="grid2">
      <div class="panel">
        <h2>Peak focus hours</h2>
        <div id="peakHeatmap"><div class="loading">Loading...</div></div>
      </div>
      <div class="panel">
        <h2>Drift hotspots</h2>
        <div id="driftHeatmap"><div class="loading">Loading...</div></div>
      </div>
    </div>
    <div class="panel" id="energyFocusPanel">
      <h2>Energy × focus (last 30 days)</h2>
      <div id="energyFocusInner"><div class="loading">Loading...</div></div>
    </div>
    <div class="panel" id="distractionsPanel">
      <h2>Pause reasons (last 30 days)</h2>
      <div id="distractionsInner"><div class="loading">Loading...</div></div>
    </div>
    <div class="panel" id="narrativesPanel">
      <h2>Agent notes (last 7 days)</h2>
      <div id="narrativesList"><div class="loading">Loading...</div></div>
    </div>
    <div id="statsError" class="error-msg"></div>
  </main>
    <script src="/assets/time-manager/stats.js"></script>
</body>
</html>`;
}

function renderLifeHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Life · Pomo</title>
  <link rel="stylesheet" href="/assets/time-manager/life.css">
</head>
<body>
  <main class="life-shell">
    <header class="life-header">
      <div>
        <a class="back-link" href="/">← Pomo</a>
        <h1>Life systems</h1>
        <p>助理只保留长期协作需要的摘要。课程、聊天与娱乐本身留在它们原来的地方。</p>
      </div>
      <div class="sync-state" id="syncState">读取中</div>
    </header>

    <section class="calibration-card" id="calibrationCard">
      <div class="section-heading">
        <div>
          <span class="eyebrow">一次校准</span>
          <h2>助理怎样参与</h2>
        </div>
        <span class="status-pill" id="calibrationStatus">待开始</span>
      </div>
      <div class="calibration-grid" id="calibrationGrid"></div>
      <p class="empty-hint" id="calibrationHint">通过已连接的聊天渠道发起“生活系统校准”，确认提醒、主动程度和记录边界。</p>
    </section>

    <section>
      <div class="section-heading simple">
        <div>
          <span class="eyebrow">长期项目</span>
          <h2>现在维持什么</h2>
        </div>
      </div>
      <div class="project-grid" id="projectGrid"></div>
    </section>

    <section>
      <div class="section-heading simple">
        <div>
          <span class="eyebrow">轻量文化记录</span>
          <h2>正在读看与最近留下的东西</h2>
        </div>
        <span class="queue-note" id="queueNote"></span>
      </div>
      <div class="media-columns">
        <div class="media-column">
          <h3>正在进行</h3>
          <div class="media-list" id="activeMedia"></div>
        </div>
        <div class="media-column">
          <h3>候选队列</h3>
          <div class="media-list" id="queuedMedia"></div>
        </div>
        <div class="media-column">
          <h3>最近完成</h3>
          <div class="media-list" id="completedMedia"></div>
        </div>
      </div>
    </section>

    <footer>记录是为了延续，不是为了证明生活发生过。</footer>
  </main>
  <script src="/assets/time-manager/life.js"></script>
</body>
</html>`;
}

function readDailyHabits({ workspaceRoot = "", habitsFile = "", timeZone = "", date = "" } = {}) {
  const habitsPath = resolveHabitsFile(workspaceRoot, habitsFile);
  const targetDate = normalizeDate(date) || formatLocalDate(new Date(), timeZone);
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

// Consecutive ✓ days ending at targetDate. An explicit ✗ on the target day
// resets to 0; an unfilled target day (— or no row) starts the walk at the
// previous day so a not-yet-logged "today" never hides yesterday's streak.
// Earlier days break the run on anything that is not ✓.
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

function updateDailyHabits({ workspaceRoot = "", habitsFile = "", timeZone = "", date = "", patch = {} } = {}) {
  const habitsPath = resolveHabitsFile(workspaceRoot, habitsFile);
  if (!fs.existsSync(habitsPath)) {
    throw new Error(`Habits file not found: ${habitsPath}`);
  }
  const targetDate = normalizeDate(date) || formatLocalDate(new Date(), timeZone);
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
  const nextRaw = upsertHabitRow(raw, targetDate, nextRow);
  fs.writeFileSync(habitsPath, nextRaw, "utf8");
  return readDailyHabits({ workspaceRoot, habitsFile, timeZone, date: targetDate });
}

function resolveHabitsFile(workspaceRoot = "", habitsFile = "") {
  const configured = normalizeText(habitsFile);
  if (configured) {
    return path.resolve(configured);
  }
  const root = normalizeText(workspaceRoot) || process.cwd();
  return path.join(root, "00-identity", "daily-habits.md");
}

function parseDailyHabitsMarkdown(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  const purposeByName = parseHabitPurposes(lines);
  const streakHeaderIndex = lines.findIndex((line) => {
    const cells = splitMarkdownRow(line);
    return cells[0] === "Date" && cells.includes("Notes");
  });
  if (streakHeaderIndex < 0) {
    return { habits: [], rows: [] };
  }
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
    for (let col = 0; col < habitKeys.length; col += 1) {
      values[habitKeys[col]] = normalizeHabitValue(cells[col + 1]);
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
  return trimmed
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function normalizeHabitValue(value) {
  const normalized = normalizeText(value);
  if (normalized === "✓" || normalized === "✅" || normalized.toLowerCase() === "done") return "✓";
  if (normalized === "✗" || normalized === "×" || normalized === "x" || normalized.toLowerCase() === "missed") return "✗";
  return "—";
}

function sanitizeMarkdownCell(value) {
  return String(value || "").replace(/\r?\n/g, " ").replace(/\|/g, "／").trim();
}

function formatHabitRow({ date, habits, values, notes }) {
  const cells = [
    date,
    ...habits.map((habit) => normalizeHabitValue(values[habit.key])),
    sanitizeMarkdownCell(notes),
  ];
  return `| ${cells.join(" | ")} |`;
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
  // Removing a blank line shifts everything up; keep insertIndex pointing at
  // the legend or the new row lands below it instead of at the table's end.
  while (insertIndex > 0 && lines[insertIndex - 1] === "") {
    lines.splice(insertIndex - 1, 1);
    insertIndex -= 1;
  }
  lines.splice(insertIndex, 0, rowText, "");
  return lines.join("\n");
}

function formatLocalDate(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function readNotificationPolicy(config) {
  const checkins = new CheckinConfigStore({ filePath: config.checkinConfigFile })
    .getConfig(resolveDefaultCheckinRange());
  return {
    idleFirstMinutes: config.timeManagerIdleWithTasksMinutes || 30,
    ruleCooldownMinutes: config.timeManagerNudgeCooldownMinutes || 30,
    minimumMessageIntervalMinutes: config.proactiveMinIntervalMinutes || 45,
    maximumUnansweredMessages: config.proactiveMaxUnanswered || 3,
    randomCheckinMinMinutes: Math.round(checkins.minIntervalMs / 60_000),
    randomCheckinMaxMinutes: Math.round(checkins.maxIntervalMs / 60_000),
    quietHoursStart: checkins.quietHoursStart || "",
    quietHoursEnd: checkins.quietHoursEnd || "",
  };
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeDate(value) {
  const normalized = normalizeText(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : "";
}

function normalizePort(value, fallback) {
  if (value === 0 || value === "0") {
    return 0;
  }
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

module.exports = {
  runTimeManagerServer,
  routeRequest,
  readDailyHabits,
  updateDailyHabits,
  computeHabitStreaks,
  parseDailyHabitsMarkdown,
};
