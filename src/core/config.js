const path = require("path");
const { DEFAULT_LOCAL_PLAN_MODEL, DEFAULT_LOCAL_PLAN_ENDPOINT } = require("./local-planning-model");

function readConfig() {
  const argv = process.argv.slice(2);
  const mode = argv[0] || "";
  const stateDir = process.env.CYBERBOSS_STATE_DIR || path.resolve(__dirname, "..", "..", ".state", "demo");
  const activeContextFile = readTextEnv("CYBERBOSS_ACTIVE_CONTEXT_FILE") || path.join(stateDir, "active-context.md");
  const assistantHandoffFile = readTextEnv("CYBERBOSS_ASSISTANT_HANDOFF_FILE")
    || path.join(path.dirname(activeContextFile), "assistant-handoff.md");

  return {
    mode,
    argv,
    stateDir,
    workspaceId: readTextEnv("CYBERBOSS_WORKSPACE_ID") || "default",
    workspaceRoot: readTextEnv("CYBERBOSS_WORKSPACE_ROOT") || process.cwd(),
    userName: readTextEnv("CYBERBOSS_USER_NAME") || "User",
    userGender: readTextEnv("CYBERBOSS_USER_GENDER"),
    timeZone: readTextEnv("CYBERBOSS_TIME_ZONE") || getLocalTimeZone(),
    allowedUserIds: readListEnv("CYBERBOSS_ALLOWED_USER_IDS"),
    channel: readTextEnv("CYBERBOSS_CHANNEL") || "telegram",
    runtime: normalizeRuntimeId(readTextEnv("CYBERBOSS_RUNTIME") || "codex"),
    timelineEnabled: readBoolEnv("CYBERBOSS_ENABLE_TIMELINE"),
    toolPlanningCatalog: readBoolEnv("CYBERBOSS_TOOL_PLANNING_CATALOG"),
    planMoveModel: readTextEnv("CYBERBOSS_PLAN_MOVE_MODEL") || DEFAULT_LOCAL_PLAN_MODEL,
    planMoveEndpoint: readTextEnv("CYBERBOSS_PLAN_MOVE_ENDPOINT") || DEFAULT_LOCAL_PLAN_ENDPOINT,
    timelineCommand: readTextEnv("CYBERBOSS_TIMELINE_COMMAND") || "timeline-for-agent",
    accountId: readTextEnv("CYBERBOSS_ACCOUNT_ID"),
    weixinBaseUrl: readTextEnv("CYBERBOSS_WEIXIN_BASE_URL") || "https://ilinkai.weixin.qq.com",
    weixinCdnBaseUrl: readTextEnv("CYBERBOSS_WEIXIN_CDN_BASE_URL") || "https://novac2c.cdn.weixin.qq.com/c2c",
    weixinConfigFile: path.join(stateDir, "weixin-config.json"),
    weixinMinChunkChars: readIntEnv("CYBERBOSS_WEIXIN_MIN_CHUNK_CHARS"),
    weixinQrBotType: readTextEnv("CYBERBOSS_WEIXIN_QR_BOT_TYPE") || "3",
    accountsDir: path.join(stateDir, "accounts"),
    reminderQueueFile: path.join(stateDir, "reminder-queue.json"),
    systemMessageQueueFile: path.join(stateDir, "system-message-queue.json"),
    outboundDeliveryQueueFile: path.join(stateDir, "outbound-delivery-queue.json"),
    nudgePoolFile: path.join(stateDir, "nudge-pool.json"),
    standingBedtimeCheckTime: readTextEnv("CYBERBOSS_BEDTIME_CHECK_TIME") || "off",
    // The 09:00 day plan supersedes the old vague morning greeting; set a time
    // here to bring it back alongside the plan.
    standingMorningCheckTime: readTextEnv("CYBERBOSS_MORNING_CHECK_TIME") || "off",
    dailyPlanCheckTime: readTextEnv("CYBERBOSS_DAILY_PLAN_TIME") || "off",
    dailyDiscoveryCheckTime: readTextEnv("CYBERBOSS_DAILY_DISCOVERY_TIME") || "off",
    dailyReportCheckTime: readTextEnv("CYBERBOSS_DAILY_REPORT_TIME") || "off",
    runtimeWatchdogEnabled: readOptionalBoolEnv("CYBERBOSS_RUNTIME_WATCHDOG") ?? false,
    runtimeWatchdogThreshold: readIntEnv("CYBERBOSS_RUNTIME_WATCHDOG_THRESHOLD") ?? 5,
    runtimeWatchdogCooldownMinutes: readIntEnv("CYBERBOSS_RUNTIME_WATCHDOG_COOLDOWN_MINUTES") ?? 30,
    runtimeWatchdogStateFile: path.join(stateDir, "runtime-watchdog.json"),
    sharedAppServerPidFile: path.join(stateDir, "logs", "shared-app-server.pid"),
    runtimeLogDir: path.join(stateDir, "logs"),
    runtimeLogMaxBytes: (readIntEnv("CYBERBOSS_LOG_MAX_MB") ?? 10) * 1024 * 1024,
    runtimeLogKeepBytes: (readIntEnv("CYBERBOSS_LOG_KEEP_MB") ?? 2) * 1024 * 1024,
    runtimeLogMaintenanceMinutes: readIntEnv("CYBERBOSS_LOG_MAINTENANCE_MINUTES") ?? 360,
    deferredSystemReplyQueueFile: path.join(stateDir, "deferred-system-replies.json"),
    checkinConfigFile: path.join(stateDir, "checkin-config.json"),
    proactiveContactFile: path.join(stateDir, "proactive-contact.json"),
    proactiveMaxUnanswered: readIntEnv("CYBERBOSS_PROACTIVE_MAX_UNANSWERED") || 3,
    proactiveMinIntervalMinutes: readIntEnv("CYBERBOSS_PROACTIVE_MIN_INTERVAL_MINUTES") || 45,
    timelineScreenshotQueueFile: path.join(stateDir, "timeline-screenshot-queue.json"),
    projectToolContextFile: path.join(stateDir, "project-tool-runtime-context.json"),
    timeManagerDbFile: path.join(stateDir, "time-manager", "time-manager.sqlite"),
    timeManagerPollerStateFile: path.join(stateDir, "time-manager", "poller-state.json"),
    timeManagerHost: readTextEnv("CYBERBOSS_TIME_MANAGER_HOST") || "127.0.0.1",
    timeManagerPort: readIntEnv("CYBERBOSS_TIME_MANAGER_PORT") || 4426,
    timeManagerPollIntervalSeconds: readIntEnv("CYBERBOSS_TIME_MANAGER_POLL_INTERVAL_SECONDS") || 60,
    timeManagerDailyNotesDir: readTextEnv("CYBERBOSS_TIME_MANAGER_DAILY_NOTES_DIR"),
    timeManagerNudgeCooldownMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_NUDGE_COOLDOWN_MINUTES") || 30,
    timeManagerBreakOverdueMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_BREAK_OVERDUE_MINUTES") || 3,
    timeManagerDriftOverdueMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_DRIFT_OVERDUE_MINUTES") || 10,
    timeManagerAdminOverdueMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_ADMIN_OVERDUE_MINUTES") || 30,
    timeManagerIdleWithTasksMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_IDLE_WITH_TASKS_MINUTES") || 30,
    // Present at the machine with nothing recorded (D37). 0 disables; it needs
    // the observer, so it is inert until CYBERBOSS_ENABLE_OBSERVER_SERVER is on.
    timeManagerUntrackedPresenceMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_UNTRACKED_PRESENCE_MINUTES") ?? 30,
    // Interrupt-tier repeats bypass the ambient 45-minute floor (D31).
    timeManagerEscalatedMinIntervalMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_ESCALATED_MIN_INTERVAL_MINUTES") ?? 15,
    // Quiet window after a tracked session ends, so finishing work is never
    // answered with "you have no timer running".
    timeManagerMediaGraceAfterTrackedMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_MEDIA_GRACE_MINUTES") ?? 20,
    timeManagerTaskOverEstimateMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_TASK_OVER_ESTIMATE_MINUTES") || 5,
    // Late-night window: no idle "get started" nudges, over-estimate nudges
    // become wrapup-tier. Poller applies defaults (22–5) when unset.
    timeManagerInterruptOverEstimateMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_INTERRUPT_OVER_ESTIMATE_MINUTES"),
    timeManagerLateNightStartHour: readIntEnv("CYBERBOSS_TIME_MANAGER_LATE_NIGHT_START_HOUR"),
    timeManagerLateNightEndHour: readIntEnv("CYBERBOSS_TIME_MANAGER_LATE_NIGHT_END_HOUR"),
    timeManagerStalePausedMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_STALE_PAUSED_MINUTES") || 180,
    timeManagerStaleRunningMinutes: readIntEnv("CYBERBOSS_TIME_MANAGER_STALE_RUNNING_MINUTES") || 720,
    // Auto-start chaining (pomo↔break) stops after this many consecutive
    // unattended auto-started sessions (D57). 0 removes the cap.
    timerAutoLoopMaxSessions: readIntEnv("CYBERBOSS_TIMER_AUTO_LOOP_MAX_SESSIONS") ?? 8,
    timeManagerQuickActions: readOptionalBoolEnv("CYBERBOSS_TIME_MANAGER_QUICK_ACTIONS") ?? true,
    quickActionsFile: path.join(stateDir, "quick-actions.json"),
    telegramBotToken: readTextEnv("CYBERBOSS_TELEGRAM_BOT_TOKEN"),
    goalsDir: readTextEnv("CYBERBOSS_GOALS_DIR"),
    habitsFile: readTextEnv("CYBERBOSS_HABITS_FILE"),
    lifeSystemFile: readTextEnv("CYBERBOSS_LIFE_SYSTEM_FILE"),
    weixinInstructionsFile: path.join(stateDir, "weixin-instructions.md"),
    weixinOperationsFile: path.resolve(__dirname, "..", "..", "templates", "weixin-operations.md"),
    stickersDir: path.join(stateDir, "stickers"),
    stickerAssetsDir: path.join(stateDir, "stickers", "assets"),
    stickersIndexFile: path.join(stateDir, "stickers", "index.json"),
    stickerTagsFile: path.join(stateDir, "stickers", "tags.json"),
    stickersTemplateDir: path.resolve(__dirname, "..", "..", "templates", "stickers"),
    stickersTemplateIndexFile: path.resolve(__dirname, "..", "..", "templates", "stickers", "index.json"),
    stickerTagsTemplateFile: path.resolve(__dirname, "..", "..", "templates", "stickers", "tags.json"),
    stickerNormalizeGifScript: path.resolve(__dirname, "..", "..", "scripts", "normalize-sticker-gif.js"),
    healthEnabled: readBoolEnv("CYBERBOSS_ENABLE_HEALTH"),
    googleHealthClientId: readTextEnv("CYBERBOSS_GOOGLE_HEALTH_CLIENT_ID"),
    googleHealthClientSecret: readTextEnv("CYBERBOSS_GOOGLE_HEALTH_CLIENT_SECRET"),
    googleHealthTokenFile: path.join(stateDir, "google-health-token.json"),
    diaryDir: path.join(stateDir, "diary"),
    locationStoreFile: path.join(stateDir, "locations.json"),
    locationHost: readTextEnv("CYBERBOSS_LOCATION_HOST") || "127.0.0.1",
    locationPort: readIntEnv("CYBERBOSS_LOCATION_PORT") || 4429,
    locationToken: readTextEnv("CYBERBOSS_LOCATION_TOKEN"),
    locationHistoryLimit: readIntEnv("CYBERBOSS_LOCATION_HISTORY_LIMIT") || 1000,
    locationMovementEventLimit: readIntEnv("CYBERBOSS_LOCATION_MOVEMENT_EVENT_LIMIT"),
    locationAllowedPlaces: readListEnv("CYBERBOSS_LOCATION_ALLOWED_PLACES"),
    locationWakeAgent: readOptionalBoolEnv("CYBERBOSS_LOCATION_WAKE_AGENT") ?? false,
    weatherRiskStateFile: path.join(stateDir, "weather-risk-state.json"),
    weatherConfigFile: path.join(stateDir, "weather-config.json"),
    weatherCity: readTextEnv("CYBERBOSS_WEATHER_CITY"),
    weatherRegion: readTextEnv("CYBERBOSS_WEATHER_REGION"),
    weatherCountryCode: readTextEnv("CYBERBOSS_WEATHER_COUNTRY_CODE") || "US",
    weatherTimeoutMs: readIntEnv("CYBERBOSS_WEATHER_TIMEOUT_MS") || 8_000,
    // Mac-side scheduled risk checks (D56), as HH:MM or HH:MM@lookaheadHours.
    // Checking is disabled unless times are configured.
    weatherCheckTimes: readWeatherCheckTimes("CYBERBOSS_WEATHER_CHECK_TIMES", []),
    startWithLocationServer: resolveLocationServerEnabled({
      mode,
      enabled: readOptionalBoolEnv("CYBERBOSS_ENABLE_LOCATION_SERVER"),
    }),
    // macOS device observer (docs/DESIGN-desktop-presence.md). Raw snapshots stay
    // in their own SQLite file so retention pruning can never touch the
    // authoritative time-manager planning data.
    deviceObserverDbFile: path.join(stateDir, "device-observer", "device-observer.sqlite"),
    deviceObserverHost: readTextEnv("CYBERBOSS_OBSERVER_HOST") || "127.0.0.1",
    deviceObserverPort: readIntEnv("CYBERBOSS_OBSERVER_PORT") || 4427,
    deviceObserverToken: readTextEnv("CYBERBOSS_OBSERVER_TOKEN"),
    deviceObserverRetentionDays: readIntEnv("CYBERBOSS_OBSERVER_RETENTION_DAYS") || 7,
    deviceObserverSummaryWindowMinutes: readIntEnv("CYBERBOSS_OBSERVER_SUMMARY_WINDOW_MINUTES") || 120,
    // Select the device whose coarse location signal represents the user.
    deviceObserverLocationDevice: readTextEnv("CYBERBOSS_OBSERVER_LOCATION_DEVICE"),
    startWithObserverServer: readOptionalBoolEnv("CYBERBOSS_ENABLE_OBSERVER_SERVER") ?? false,
    // Third-party desktop pet integration stays disabled in the candidate.
    clawdBridgeEnabled: readOptionalBoolEnv("CYBERBOSS_CLAWD_BRIDGE") ?? false,
    // Desktop pet expression layer. "off" keeps the feature dormant; the agent
    // still gets a well-formed "not available" answer rather than an error.
    desktopPetAdapter: readTextEnv("CYBERBOSS_DESKTOP_PET") || "off",
    desktopPetId: readTextEnv("CYBERBOSS_DESKTOP_PET_ID"),
    desktopPetDiscoveryFile: readTextEnv("CYBERBOSS_DESKTOP_PET_DISCOVERY_FILE"),
    syncBufferDir: path.join(stateDir, "sync-buffers"),
    codexEndpoint: readTextEnv("CYBERBOSS_CODEX_ENDPOINT"),
    codexCommand: readTextEnv("CYBERBOSS_CODEX_COMMAND"),
    codexModel: readTextEnv("CYBERBOSS_CODEX_MODEL"),
    codexModelProvider: readTextEnv("CYBERBOSS_CODEX_MODEL_PROVIDER"),
    codexEffort: readTextEnv("CYBERBOSS_CODEX_EFFORT"),
    codexAccessMode: readTextEnv("CYBERBOSS_CODEX_ACCESS_MODE"),
    codexSystemEffort: readTextEnv("CYBERBOSS_CODEX_SYSTEM_EFFORT") || "low",
    codexInvitedSystemEffort: readTextEnv("CYBERBOSS_CODEX_INVITED_SYSTEM_EFFORT") || "medium",
    codexNativeImageInput: readOptionalBoolEnv("CYBERBOSS_CODEX_NATIVE_IMAGE_INPUT"),
    // Bytes of AGENTS.md the agent app-server loads per thread. Chat behavior comes from the
    // injected session instructions, so the dev briefing is skipped by default (0). Set -1 to
    // restore the codex default; interactive `codex` runs in the repo are unaffected either way.
    codexProjectDocMaxBytes: readIntEnv("CYBERBOSS_CODEX_PROJECT_DOC_MAX_BYTES") ?? 0,
    autoCompactPercent: readIntEnv("CYBERBOSS_AUTO_COMPACT_PERCENT") ?? 72,
    autoCompactCooldownMinutes: readIntEnv("CYBERBOSS_AUTO_COMPACT_COOLDOWN_MINUTES") ?? 360,
    autoCompactMemoryFlush: readOptionalBoolEnv("CYBERBOSS_AUTO_COMPACT_MEMORY_FLUSH") ?? true,
    visionMode: readTextEnv("CYBERBOSS_VISION_MODE") || "auto",
    visionProvider: readTextEnv("CYBERBOSS_VISION_PROVIDER") || "openai-compatible",
    visionApiBaseUrl: readTextEnv("CYBERBOSS_VISION_API_BASE_URL"),
    visionApiKey: readTextEnv("CYBERBOSS_VISION_API_KEY"),
    visionModel: readTextEnv("CYBERBOSS_VISION_MODEL"),
    visionTimeoutMs: readIntEnv("CYBERBOSS_VISION_TIMEOUT_MS") || 30_000,
    claudeCommand: readTextEnv("CYBERBOSS_CLAUDE_COMMAND") || "claude",
    claudeModel: readTextEnv("CYBERBOSS_CLAUDE_MODEL") || "",
    claudeContextWindow: readIntEnv("CYBERBOSS_CLAUDE_CONTEXT_WINDOW"),
    claudeMaxOutputTokens: readIntEnv("CLAUDE_CODE_MAX_OUTPUT_TOKENS"),
    claudePermissionMode: readTextEnv("CYBERBOSS_CLAUDE_PERMISSION_MODE") || "default",
    claudeDisableVerbose: readBoolEnv("CYBERBOSS_CLAUDE_DISABLE_VERBOSE"),
    claudeExtraArgs: readListEnv("CYBERBOSS_CLAUDE_EXTRA_ARGS"),
    identityFile: readTextEnv("CYBERBOSS_IDENTITY_FILE"),
    activeContextFile,
    assistantHandoffFile,
    sessionsFile: path.join(stateDir, "sessions.json"),
    startWithCheckin: (mode === "start" && hasArgFlag(argv, "--checkin")) || readBoolEnv("CYBERBOSS_ENABLE_CHECKIN"),
    startWithTimeManagerPoller: (mode === "start" && hasArgFlag(argv, "--time-manager")) || readBoolEnv("CYBERBOSS_ENABLE_TIME_MANAGER_POLLER"),
  };
}

function readWeatherCheckTimes(name, defaults) {
  const raw = readTextEnv(name);
  if (!raw) {
    return defaults;
  }
  if (raw.toLowerCase() === "off") {
    return [];
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => /^([01]?\d|2[0-3]):[0-5]\d(@\d{1,2})?$/.test(item));
}

function readListEnv(name) {
  return String(process.env[name] || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function readTextEnv(name) {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function readBoolEnv(name) {
  const value = readTextEnv(name).toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function readOptionalBoolEnv(name) {
  const value = readTextEnv(name).toLowerCase();
  if (!value) {
    return undefined;
  }
  if (value === "1" || value === "true" || value === "yes" || value === "on") {
    return true;
  }
  if (value === "0" || value === "false" || value === "no" || value === "off") {
    return false;
  }
  return undefined;
}

function readIntEnv(name) {
  const value = readTextEnv(name);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hasArgFlag(argv, flag) {
  return Array.isArray(argv) && argv.some((item) => String(item || "").trim() === flag);
}

function resolveLocationServerEnabled({ mode, enabled }) {
  if (mode !== "start") {
    return false;
  }
  if (typeof enabled === "boolean") {
    return enabled;
  }
  return false;
}

function normalizeRuntimeId(value) {
  const normalized = readInlineText(value).toLowerCase();
  return normalized === "claude" ? "claudecode" : normalized || "codex";
}

function readInlineText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function getLocalTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
}

module.exports = { readConfig };
