const os = require("os");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");
const { createChannelAdapter } = require("../adapters/channel");
const { DEFAULT_MIN_WEIXIN_CHUNK, MAX_MIN_WEIXIN_CHUNK } = require("../adapters/channel/weixin/config-store");
const { persistIncomingWeixinAttachments } = require("../adapters/channel/weixin/media-receive");
const { createCodexRuntimeAdapter } = require("../adapters/runtime/codex");
const { createClaudeCodeRuntimeAdapter } = require("../adapters/runtime/claudecode");
const { findModelByQuery } = require("../adapters/runtime/codex/model-catalog");
const { createTimelineIntegration } = require("../integrations/timeline");
const {
  assembleRuntimeTurnText,
  buildInboundDraft,
  buildMergedInboundPrepared,
  clonePreparedInboundMessage,
  detectWeatherIntent,
  isPlainTextPreparedMessage,
  shouldBatchImageOnlyInbound,
  takeImageOnlyBatchMessages,
} = require("./inbound-turn");
const { resolveVisionContext } = require("../services/vision-context");
const { WeatherRiskService } = require("../services/weather-risk-service");
const { HabitEventService } = require("../services/habit-event-service");
const {
  buildWeixinHelpText,
} = require("./command-registry");
const { CheckinConfigStore, parseCheckinRangeMinutes, resolveDefaultCheckinRange } = require("./checkin-config-store");
const { resolvePreferredSenderId, resolvePreferredWorkspaceRoot } = require("./default-targets");
const { StreamDelivery } = require("./stream-delivery");
const { ThreadStateStore } = require("./thread-state-store");
const { DeferredSystemReplyStore } = require("./deferred-system-reply-store");
const { OutboundDeliveryQueueStore } = require("./outbound-delivery-queue-store");
const { SystemMessageQueueStore } = require("./system-message-queue-store");
const { SystemMessageDispatcher } = require("./system-message-dispatcher");
const { ProactiveContactStore } = require("./proactive-contact-store");
const { emitProactiveMessage } = require("./pet-events");
const { TimelineScreenshotQueueStore } = require("./timeline-screenshot-queue-store");
const { TurnGateStore } = require("./turn-gate-store");
const { PlanMoveChat, isPlanMoveCandidate } = require("./plan-move-chat");
const { RuntimeWatchdog } = require("./runtime-watchdog");
const { startRuntimeLogMaintenance } = require("./runtime-log-maintenance");
const { ReminderQueueStore } = require("../adapters/channel/weixin/reminder-queue-store");
const {
  matchesCommandPrefix,
  canonicalizeCommandTokens,
  extractApprovalFilePaths,
  isPathWithinRoot,
  normalizeCommandTokens,
  splitCommandLine,
} = require("../adapters/runtime/shared/approval-command");
const { runSystemCheckinPoller } = require("../app/system-checkin-poller");
const { runTimeManagerPoller } = require("../app/time-manager-poller");
const { handleQuickAction } = require("../app/quick-action-handler");
const { runTimeManagerServer } = require("../app/time-manager-server");
const { startObserverIngestServers } = require("../app/observer-ingest-server");
const { startScheduler } = require("../jobs/scheduler");
const { createProjectTooling } = require("../tools/create-project-tooling");
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const MIN_LONG_POLL_TIMEOUT_MS = 2_000;
const SESSION_EXPIRED_ERRCODE = -14;
const RETRY_DELAY_MS = 2_000;
const BACKOFF_DELAY_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const MAX_INBOUND_STICKER_IMAGE_BATCH = 10;
const INBOUND_IMAGE_BATCH_IDLE_MS = 1_500;
const MAX_SYSTEM_MESSAGE_DELIVERY_ATTEMPTS = 50;

function createRuntimeAdapter(config) {
  if (config.runtime === "claudecode" || config.runtime === "claude") {
    return createClaudeCodeRuntimeAdapter(config);
  }
  return createCodexRuntimeAdapter(config);
}

class CyberbossApp {
  constructor(config) {
    this.config = config;
    this.channelAdapter = createChannelAdapter(config);
    this.timelineIntegration = createTimelineIntegration(config);
    const projectTooling = createProjectTooling(config, {
      channelAdapter: this.channelAdapter,
      timelineIntegration: this.timelineIntegration,
    });
    this.projectServices = projectTooling.services;
    this.planMoveChat = config.candidateLive ? new PlanMoveChat({
      timeManager: this.projectServices.timeManager,
      model: config.planMoveModel,
      endpoint: config.planMoveEndpoint,
    }) : null;
    this.projectToolHost = projectTooling.toolHost;
    this.runtimeContextStore = projectTooling.runtimeContextStore;
    this.runtimeAdapter = createRuntimeAdapter(config);
    this.observerServer = null;
    this.threadStateStore = new ThreadStateStore();
    this.systemMessageQueue = new SystemMessageQueueStore({ filePath: config.systemMessageQueueFile });
    this.outboundDeliveryQueue = new OutboundDeliveryQueueStore({ filePath: config.outboundDeliveryQueueFile });
    this.deferredSystemReplyQueue = new DeferredSystemReplyStore({ filePath: config.deferredSystemReplyQueueFile });
    this.checkinConfigStore = new CheckinConfigStore({ filePath: config.checkinConfigFile });
    this.proactiveContactStore = new ProactiveContactStore({
      filePath: config.proactiveContactFile,
      maxUnanswered: config.proactiveMaxUnanswered,
      minIntervalMinutes: config.proactiveMinIntervalMinutes,
    });
    this.timelineScreenshotQueue = new TimelineScreenshotQueueStore({ filePath: config.timelineScreenshotQueueFile });
    this.reminderQueue = new ReminderQueueStore({ filePath: config.reminderQueueFile });
    this.turnGateStore = new TurnGateStore();
    this.runtimeWatchdog = new RuntimeWatchdog({
      enabled: config.runtimeWatchdogEnabled,
      threshold: config.runtimeWatchdogThreshold,
      cooldownMinutes: config.runtimeWatchdogCooldownMinutes,
      stateFile: config.runtimeWatchdogStateFile,
      appServerPidFile: config.sharedAppServerPidFile,
    });
    this.weatherRiskService = new WeatherRiskService({ filePath: config.weatherRiskStateFile });
    this.habitEventService = new HabitEventService({
      habitsService: this.projectServices.habits,
      timeZone: config.timeZone,
    });
    this.pendingInboundByScope = new Map();
    this.pendingImageInboundByScope = new Map();
    this.turnBoundaryScopeKeys = new Set();
    this.systemMessageDispatcher = null;
    this.stopRuntimeLogMaintenance = null;
    this.streamDelivery = new StreamDelivery({
      channelAdapter: this.channelAdapter,
      sessionStore: this.runtimeAdapter.getSessionStore(),
      onDeferredSystemReply: (payload) => this.deferSystemReply(payload),
      onQueuedOutboundReply: (payload) => this.queueOutboundReply(payload),
      onStickerRequest: (payload) => this.sendStickerByTag(payload),
    });
    this.pendingOperationByRunKey = new Map();
    this.pendingCompactOperationByThreadId = new Map();
    this.autoCompactRequestedAtByThreadId = new Map();
    this.postCompactMeasureByThreadId = new Map();
    this.runtimeEventChain = Promise.resolve();
    this.runtimeAdapter.onEvent((event) => {
      this.threadStateStore.applyRuntimeEvent(event);
      this.runtimeEventChain = this.runtimeEventChain
        .catch(() => {})
        .then(() => this.handleRuntimeEvent(event))
        .catch((error) => {
          const message = error instanceof Error ? error.stack || error.message : String(error);
          console.error(`[cyberboss] runtime event handling failed type=${event?.type || "(unknown)"} ${message}`);
        });
    });
  }

  printDoctor() {
    console.log(JSON.stringify({
      stateDir: this.config.stateDir,
      channel: this.channelAdapter.describe(),
      runtime: this.runtimeAdapter.describe(),
      timeline: this.timelineIntegration.describe(),
      threads: this.threadStateStore.snapshot(),
    }, null, 2));
  }

  async login() {
    await this.channelAdapter.login();
  }

  async sendStickerByTag({ tag = "", target = null } = {}) {
    const normalizedTag = normalizeText(tag);
    const userId = normalizeText(target?.userId);
    const channelId = normalizeText(this.channelAdapter.describe?.().id);
    if (!normalizedTag || !userId || channelId !== "telegram") {
      return false;
    }
    const picked = await this.projectServices.sticker.pick({ tag: normalizedTag, limit: 20 });
    const candidates = Array.isArray(picked?.candidates) ? picked.candidates : [];
    if (!candidates.length) {
      return false;
    }
    const seed = `${userId}:${normalizeText(target?.messageId)}:${normalizedTag}`;
    const digest = crypto.createHash("sha256").update(seed).digest();
    const candidate = candidates[digest.readUInt32BE(0) % candidates.length];
    await this.projectServices.sticker.sendToCurrentChat({
      stickerId: candidate.stickerId,
      userId,
    }, {
      accountId: this.activeAccountId || "",
      senderId: userId,
    });
    return true;
  }

  printAccounts() {
    this.channelAdapter.printAccounts();
  }

  async start() {
    this.stopRuntimeLogMaintenance = startRuntimeLogMaintenance(this.config);
    const account = this.channelAdapter.resolveAccount();
    this.activeAccountId = account.accountId;
    this.systemMessageDispatcher = new SystemMessageDispatcher({
      queueStore: this.systemMessageQueue,
      config: this.config,
      accountId: account.accountId,
    });
    const runtimeState = await this.runtimeAdapter.initialize();
    const knownContextTokens = Object.keys(this.channelAdapter.getKnownContextTokens()).length;
    const syncBuffer = this.channelAdapter.loadSyncBuffer();
    await this.restoreBoundThreadSubscriptions();

    console.log("[cyberboss] bootstrap ok");
    console.log(`[cyberboss] channel=${this.channelAdapter.describe().id}`);
    console.log(`[cyberboss] runtime=${this.runtimeAdapter.describe().id}`);
    console.log(`[cyberboss] timeline=${this.timelineIntegration.describe().id}`);
    console.log(`[cyberboss] account=${account.accountId}`);
    console.log(`[cyberboss] baseUrl=${account.baseUrl}`);
    console.log(`[cyberboss] workspaceRoot=${this.config.workspaceRoot}`);
    console.log(`[cyberboss] knownContextTokens=${knownContextTokens}`);
    console.log(`[cyberboss] syncBuffer=${syncBuffer ? "ready" : "empty"}`);
    console.log(`[cyberboss] runtimeEndpoint=${runtimeState.endpoint || runtimeState.command || "(spawn)"}`);
    console.log(`[cyberboss] runtimeModels=${runtimeState.models?.length || 0}`);
    if (this.config.startWithLocationServer) {
      await this.ensureLocationServerStarted();
    }
    if (this.config.startWithObserverServer) {
      await this.ensureObserverServerStarted();
    }
    // Complete the required web surface before starting long-lived pollers.
    // A failed bind/DB initialization must fail startup, not leave a half-live bridge.
    if (this.config.startWithTimeManagerPoller || this.config.candidateLive) {
      const result = await runTimeManagerServer({
        config: this.config,
        host: this.config.timeManagerHost,
        port: this.config.timeManagerPort,
        // Share the process's one observer instance so /api/pet-state reads the
        // same store the ingest server writes to, without a second connection.
        deviceObserver: this.projectServices?.deviceObserver || null,
      });
      console.log(`[cyberboss] time manager ui: ${result.url}`);
    }
    console.log(`[cyberboss] bridge loop started; waiting for ${this.channelAdapter.describe().id} messages.`);
    if (this.config.startWithCheckin) {
      console.log("[cyberboss] checkin: enabled");
      void runSystemCheckinPoller(this.config).catch((error) => {
        console.error(`[cyberboss] checkin poller stopped: ${error.message}`);
      });
    }
    if (this.config.startWithTimeManagerPoller) {
      console.log("[cyberboss] time manager poller: enabled");
      void runTimeManagerPoller(this.config, { channelAdapter: this.channelAdapter }).catch((error) => {
        console.error(`[cyberboss] time manager poller stopped: ${error.message}`);
      });
    }
    let scheduler = null;
    if (this.config.startWithTimeManagerPoller || this.config.candidateLive) {
      scheduler = startScheduler(this.config, {
        onAutoLoopCapped: (result) => this.handleAutoLoopCapped(result),
        weatherOutlookService: this.projectServices?.weather || null,
        weatherRiskService: this.weatherRiskService,
        onWeatherRiskAccepted: (result) => this.handleWeatherRiskAccepted(result, { kind: "scheduled:weather_risk" }),
      });
      console.log("[cyberboss] time manager scheduler: enabled");
    }

    const shutdown = createShutdownController(async () => {
      scheduler?.stop();
      this.stopRuntimeLogMaintenance?.();
      this.clearPendingImageInboundTimers();
      await this.closeLocationServer();
      await this.closeObserverServer();
      await this.runtimeAdapter.close();
    });

    try {
      let consecutiveFailures = 0;
      let lastPollErrorMessage = "";
      let lastPollErrorLoggedAt = 0;
      let suppressedPollErrors = 0;
      while (!shutdown.stopped) {
        try {
          await Promise.all([
            this.flushDueReminders(account),
            this.flushPendingOutboundDeliveries(account),
            this.flushPendingInboundMessages(),
            this.flushPendingSystemMessages(),
            this.flushPendingTimelineScreenshots(account),
          ]);
          const response = await this.channelAdapter.getUpdates({
            syncBuffer: this.channelAdapter.loadSyncBuffer(),
            timeoutMs: this.resolveLongPollTimeoutMs(),
          });
          assertWeixinUpdateResponse(response);
          if (consecutiveFailures > 0 && suppressedPollErrors > 0) {
            console.error(
              `[cyberboss] poll recovered at=${new Date().toISOString()} suppressed=${suppressedPollErrors}`
            );
          }
          consecutiveFailures = 0;
          lastPollErrorMessage = "";
          lastPollErrorLoggedAt = 0;
          suppressedPollErrors = 0;
          const messages = sortInboundUpdateMessages(Array.isArray(response?.msgs) ? response.msgs : []);
          for (const message of messages) {
            if (shutdown.stopped) {
              break;
            }
            await this.handleIncomingMessage(message);
            if (typeof response?.ackUpdate === "function") {
              await response.ackUpdate(message);
            }
          }
          await Promise.all([
            this.flushDueReminders(account),
            this.flushPendingOutboundDeliveries(account),
            this.flushPendingInboundMessages(),
            this.flushPendingSystemMessages(),
            this.flushPendingTimelineScreenshots(account),
          ]);
        } catch (error) {
          if (shutdown.stopped) {
            break;
          }

          if (isSessionExpiredError(error)) {
            throw new Error("The WeChat session has expired. Run `npm run login` again.");
          }

          consecutiveFailures += 1;
          const errorMessage = formatErrorMessage(error);
          const nowMs = Date.now();
          const shouldLog = consecutiveFailures <= MAX_CONSECUTIVE_FAILURES
            || errorMessage !== lastPollErrorMessage
            || nowMs - lastPollErrorLoggedAt >= 5 * 60_000;
          if (shouldLog) {
            const suppressed = suppressedPollErrors ? ` suppressed=${suppressedPollErrors}` : "";
            console.error(
              `[cyberboss] poll failed at=${new Date(nowMs).toISOString()} consecutive=${consecutiveFailures}${suppressed}: ${errorMessage}`
            );
            lastPollErrorMessage = errorMessage;
            lastPollErrorLoggedAt = nowMs;
            suppressedPollErrors = 0;
          } else {
            suppressedPollErrors += 1;
          }
          await sleep(consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ? BACKOFF_DELAY_MS : RETRY_DELAY_MS);
        }
      }
    } finally {
      shutdown.dispose();
      this.clearPendingImageInboundTimers();
      await this.closeLocationServer();
      await this.closeObserverServer();
      await this.runtimeAdapter.close();
    }
  }

  async ensureLocationServerStarted() {
    if (!this.projectServices?.whereabouts) {
      return null;
    }
    await this.projectServices.whereabouts.startServer({
      weatherRiskService: this.weatherRiskService,
      habitEventService: this.habitEventService,
      onAccepted: (result) => this.handleLocationAccepted(result),
      onWeatherRiskAccepted: (result) => this.handleWeatherRiskAccepted(result),
      onHabitEventAccepted: (result) => this.handleHabitEventAccepted(result),
    });
    console.log(
      `[cyberboss] semanticLocationServer=http://${this.config.locationHost}:${this.config.locationPort} privacy=semantic_places_only`
    );
    return this.projectServices.whereabouts.server || null;
  }

  async closeLocationServer() {
    if (!this.projectServices?.whereabouts) {
      return;
    }
    await this.projectServices.whereabouts.closeServer();
  }

  async ensureObserverServerStarted() {
    if (!this.projectServices?.deviceObserver || this.observerServer) {
      return this.observerServer || null;
    }
    try {
      this.observerServer = await startObserverIngestServers({
        service: this.projectServices.deviceObserver,
        token: this.config.deviceObserverToken,
        hosts: this.config.deviceObserverHost,
        port: this.config.deviceObserverPort,
      });
      console.log(`[cyberboss] observerStore=${this.config.deviceObserverDbFile}`);
    } catch (error) {
      // Presence is an enhancement: never let it stop the chat bridge starting.
      console.error(`[cyberboss] observer ingest server failed to start: ${error.message}`);
      this.observerServer = null;
    }
    return this.observerServer;
  }

  async closeObserverServer() {
    if (!this.observerServer) {
      return;
    }
    const servers = this.observerServer;
    this.observerServer = null;
    await servers.close();
  }

  handleLocationAccepted(result) {
    const point = result?.appended?.point || null;
    const movementEvent = result?.appended?.movementEvent || null;
    recordZeroTokenEvent(this.projectServices?.timeManager, {
      kind: "phone:semantic_location",
      payload: {
        trigger: normalizeText(point?.trigger),
        placeTag: normalizeText(point?.placeTag),
        fromPlaceTag: normalizeText(movementEvent?.fromPlaceTag),
        toPlaceTag: normalizeText(movementEvent?.toPlaceTag),
      },
      at: normalizeIsoTime(point?.receivedAt)
        || normalizeIsoTime(point?.timestamp)
        || normalizeIsoTime(movementEvent?.movedAt),
    });
    if (!this.config.locationWakeAgent || !this.activeAccountId) {
      return;
    }

    const triggerText = buildLocationTriggerSystemText(point?.trigger);
    if (!triggerText && !movementEvent) {
      return;
    }

    const sessionStore = this.runtimeAdapter.getSessionStore();
    const senderId = resolvePreferredSenderId({
      config: this.config,
      accountId: this.activeAccountId,
      sessionStore,
    });
    const workspaceRoot = resolvePreferredWorkspaceRoot({
      config: this.config,
      accountId: this.activeAccountId,
      senderId,
      sessionStore,
    });
    if (!senderId || !workspaceRoot) {
      return;
    }

    // One accepted phone event should wake the agent at most once. The trigger
    // already carries the coarse place/action; the agent can read the semantic
    // snapshot if it needs transition history. Keeping the movement record in
    // storage, but not enqueueing a second turn, preserves context while saving
    // tokens.
    const messageText = triggerText || (movementEvent ? buildLocationMovementSystemText(movementEvent) : "");
    const messageId = point?.id
      ? `location-trigger:${point.id}`
      : movementEvent?.id
        ? `location-move:${movementEvent.id}`
        : "";
    if (!messageText || !messageId) {
      return;
    }
    this.systemMessageQueue.enqueue({
      id: messageId,
      accountId: this.activeAccountId,
      senderId,
      workspaceRoot,
      text: messageText,
      createdAt: normalizeIsoTime(point?.receivedAt)
        || normalizeIsoTime(point?.timestamp)
        || normalizeIsoTime(movementEvent?.movedAt)
        || new Date().toISOString(),
    });
  }

  async handleWeatherRiskAccepted(result, { kind = "phone:weather_risk" } = {}) {
    const notification = result?.notification || {};
    recordZeroTokenEvent(this.projectServices?.timeManager, {
      kind,
      payload: {
        acceptedRisks: Array.isArray(notification.acceptedRisks) ? notification.acceptedRisks : [],
        notifiedRisks: Array.isArray(notification.notifyRisks) ? notification.notifyRisks : [],
      },
      at: normalizeIsoTime(notification.acceptedAt),
    });
    const text = normalizeText(result?.notification?.notificationText);
    if (!text || !this.activeAccountId) return;
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const senderId = resolvePreferredSenderId({
      config: this.config,
      accountId: this.activeAccountId,
      sessionStore,
    });
    if (!senderId) return;
    const contextToken = this.channelAdapter.getKnownContextTokens?.()[senderId] || "";
    await this.channelAdapter.sendText({ userId: senderId, text, contextToken });
    // Direct sends bypass the proactive store by design (D56); mirror them to
    // the pet here instead (D62). A weather risk is time-critical: alert.
    emitProactiveMessage({ kind: "weather_risk", alert: true });
  }

  async handleAutoLoopCapped(result) {
    recordZeroTokenEvent(this.projectServices?.timeManager, {
      kind: "timer:auto_loop_capped",
      payload: {
        stoppedSessionId: normalizeText(result?.stopped?.id),
        stoppedMode: normalizeText(result?.stopped?.mode),
      },
      at: normalizeIsoTime(result?.stopped?.endAt),
    });
    if (!this.activeAccountId) return;
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const senderId = resolvePreferredSenderId({
      config: this.config,
      accountId: this.activeAccountId,
      sessionStore,
    });
    if (!senderId) return;
    const text = "⏱️ 番茄钟自动循环连着跑了很久都没有人工操作，我先帮你停下计时了。回来点开始就能继续。";
    const contextToken = this.channelAdapter.getKnownContextTokens?.()[senderId] || "";
    await this.channelAdapter.sendText({ userId: senderId, text, contextToken });
    emitProactiveMessage({ kind: "auto_loop_capped", alert: true });
  }

  async handleHabitEventAccepted(result) {
    const event = result?.event || {};
    recordZeroTokenEvent(this.projectServices?.timeManager, {
      kind: "phone:habit_completion",
      payload: {
        event: normalizeText(event.acceptedEvent),
        habit: normalizeText(event.habit),
        date: normalizeText(event.date),
        streak: Number.isFinite(Number(event.streak)) ? Number(event.streak) : 0,
      },
      at: normalizeIsoTime(event.acceptedAt),
    });
    const text = normalizeText(result?.event?.notificationText);
    if (!text || !this.activeAccountId) return;
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const senderId = resolvePreferredSenderId({
      config: this.config,
      accountId: this.activeAccountId,
      sessionStore,
    });
    if (!senderId) return;
    const contextToken = this.channelAdapter.getKnownContextTokens?.()[senderId] || "";
    await this.channelAdapter.sendText({ userId: senderId, text, contextToken });
  }

  async sendTimelineScreenshot({
    senderId = "",
    outputFile = "",
    selector = "",
    range = "",
    date = "",
    week = "",
    month = "",
    category = "",
    subcategory = "",
    width = 0,
    height = 0,
    sidePadding = undefined,
    locale = "",
  } = {}) {
    return this.projectServices.timeline.queueScreenshot({
      userId: senderId,
      outputFile,
      selector,
      range,
      date,
      week,
      month,
      category,
      subcategory,
      width,
      height,
      sidePadding,
      locale,
    }, {});
  }

  async sendLocalFileToCurrentChat({ senderId = "", filePath = "" } = {}) {
    return this.projectServices.channelFile.sendToCurrentChat({
      userId: senderId,
      filePath,
    }, {});
  }

  async handleIncomingMessage(message) {
    const normalized = this.channelAdapter.normalizeIncomingMessage(message);
    if (!normalized) {
      return;
    }

    if (normalized.provider !== "system") {
      this.proactiveContactStore.recordUserMessage({
        accountId: normalized.accountId,
        senderId: normalized.senderId,
        at: normalized.receivedAt,
      });
      try {
        if (!this.presenceTimeManagerService) {
          const { TimeManagerService } = require("../services/time-manager-service");
          this.presenceTimeManagerService = new TimeManagerService({ config: this.config });
        }
        this.presenceTimeManagerService.recordPresence(normalized.receivedAt || new Date());
      } catch (error) {
        console.error(`[cyberboss] presence recording failed: ${error?.message || error}`);
      }
    }

    if (normalized.kind === "quick_action") {
      await this.handleQuickActionTap(normalized);
      return;
    }

    await this.flushDeferredSystemRepliesForSender(normalized);
    await this.handlePreparedMessage(normalized, { allowCommands: true });
  }

  // Button taps from quick-action nudges resolve deterministically — no agent
  // turn unless the user explicitly asked to talk/plan (those enqueue a
  // system message that the normal flush path delivers).
  async handleQuickActionTap(normalized) {
    try {
      if (!this.quickActionDeps) {
        const { TimeManagerService } = require("../services/time-manager-service");
        const { QuickActionStore } = require("./quick-action-store");
        this.quickActionDeps = {
          service: new TimeManagerService({ config: this.config }),
          quickActionStore: new QuickActionStore({ filePath: this.config.quickActionsFile }),
        };
      }
      const workspaceRoot = resolvePreferredWorkspaceRoot({
        config: this.config,
        accountId: normalized.accountId,
        senderId: normalized.senderId,
        sessionStore: this.runtimeAdapter.getSessionStore(),
      });
      const result = await handleQuickAction({
        normalized,
        service: this.quickActionDeps.service,
        quickActionStore: this.quickActionDeps.quickActionStore,
        systemMessageQueue: this.systemMessageQueue,
        channelAdapter: this.channelAdapter,
        workspaceRoot,
        cooldownMinutes: this.config.timeManagerNudgeCooldownMinutes || 30,
        timeZone: this.config.timeZone,
      });
      console.log(`[cyberboss] quick action handled verb=${result?.verb || "?"} sender=${normalized.senderId}`);
      if (result?.escalated) {
        await this.flushPendingSystemMessages();
      }
    } catch (error) {
      console.error(`[cyberboss] quick action failed: ${formatErrorMessage(error)}`);
    }
  }

  deferSystemReply({ threadId = "", userId = "", text = "", error = null, kind = "plain_reply" }) {
    return this.deferredSystemReplyQueue.enqueue({
      id: `${normalizeCommandArgument(threadId) || "system"}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      accountId: this.activeAccountId || this.channelAdapter.resolveAccount().accountId,
      senderId: userId,
      threadId,
      text,
      kind,
      createdAt: new Date().toISOString(),
      failedAt: new Date().toISOString(),
      lastError: error instanceof Error ? error.message : String(error || ""),
    });
  }

  queueOutboundReply({ threadId = "", userId = "", text = "", preserveBlock = false, error = null, kind = "plain_reply" }) {
    const now = new Date().toISOString();
    return this.outboundDeliveryQueue.enqueue({
      id: crypto.randomUUID(),
      accountId: this.activeAccountId || this.channelAdapter.resolveAccount().accountId,
      senderId: userId,
      threadId,
      text,
      preserveBlock,
      kind,
      createdAt: now,
      nextAttemptAt: now,
      attempts: 0,
      lastError: error instanceof Error ? error.message : String(error || ""),
    });
  }

  async flushPendingOutboundDeliveries(account) {
    const pending = this.outboundDeliveryQueue.listDueForAccount(account.accountId, new Date(), 10);
    for (const message of pending) {
      try {
        await this.channelAdapter.sendText({
          userId: message.senderId,
          text: message.text,
          preserveBlock: message.preserveBlock,
        });
        this.outboundDeliveryQueue.complete(message.id);
        console.log(
          `[cyberboss] retried outbound reply delivered id=${message.id} attempts=${message.attempts + 1} kind=${message.kind}`
        );
      } catch (error) {
        const nextAttemptAt = new Date(Date.now() + outboundRetryDelayMs(message.attempts + 1));
        this.outboundDeliveryQueue.retry(message.id, {
          error: formatErrorMessage(error),
          nextAttemptAt,
          maxAttempts: 50,
        });
        console.error(
          `[cyberboss] outbound reply retry failed id=${message.id} attempt=${message.attempts + 1} next=${nextAttemptAt.toISOString()}: ${formatErrorMessage(error)}`
        );
      }
    }
  }

  async flushDeferredSystemRepliesForSender({ accountId, senderId, contextToken }) {
    const normalizedAccountId = normalizeText(accountId);
    const normalizedSenderId = normalizeText(senderId);
    const normalizedContextToken = normalizeText(contextToken);
    if (!normalizedAccountId || !normalizedSenderId || !normalizedContextToken) {
      return;
    }
    const pendingReplies = this.deferredSystemReplyQueue.drainForSender(normalizedAccountId, normalizedSenderId);
    if (!pendingReplies.length) {
      return;
    }
    console.warn(
      `[cyberboss] flushing deferred replies sender=${normalizedSenderId} count=${pendingReplies.length}`
    );
    for (const reply of pendingReplies) {
      try {
        await this.channelAdapter.sendText({
          userId: normalizedSenderId,
          text: reply.text,
          contextToken: normalizedContextToken,
        });
      } catch (error) {
        const lastError = error instanceof Error ? error.message : String(error || "");
        console.warn(`[cyberboss] deferred reply resend failed sender=${normalizedSenderId}: ${lastError}`);
        try {
          this.deferredSystemReplyQueue.enqueue({
            ...reply,
            failedAt: new Date().toISOString(),
            lastError,
          });
        } catch {
          // best effort
        }
      }
    }
  }

  async handlePreparedMessage(normalized, { allowCommands }) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const bindingReplyTarget = {
      userId: normalized.senderId,
      contextToken: normalized.contextToken,
      provider: normalized.provider,
    };
    if (normalized.messageId) {
      bindingReplyTarget.messageId = normalized.messageId;
    }
    this.streamDelivery.setReplyTarget(bindingKey, bindingReplyTarget);

    const command = parseChannelCommand(normalized.text);
    if (allowCommands && command) {
      await this.dispatchChannelCommand(normalized, command);
      return;
    }

    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const prepared = await this.prepareIncomingMessageForRuntime(normalized, workspaceRoot);
    if (!prepared) {
      return;
    }

    if (shouldBatchImageOnlyInbound(prepared)) {
      this.enqueuePendingImageInbound({ bindingKey, workspaceRoot, prepared });
      return;
    }

    if (this.hasPendingImageInbound(bindingKey, workspaceRoot) && isPlainTextPreparedMessage(prepared)) {
      const merged = await this.flushPendingImageInboundBatch({
        bindingKey,
        workspaceRoot,
        trailingPrepared: prepared,
      });
      if (merged) {
        return;
      }
    }

    if (this.hasPendingImageInbound(bindingKey, workspaceRoot)) {
      await this.flushPendingImageInboundBatch({ bindingKey, workspaceRoot });
    }

    await this.routePreparedInbound({ bindingKey, workspaceRoot, prepared });
  }

  isTurnDispatchBlocked(bindingKey, workspaceRoot, { ignoreBoundary = false } = {}) {
    const scopeKey = buildScopeKey(bindingKey, workspaceRoot);
    if (!ignoreBoundary && scopeKey && this.turnBoundaryScopeKeys?.has(scopeKey)) {
      return true;
    }
    if (this.turnGateStore.isPending(bindingKey, workspaceRoot)) {
      return true;
    }
    const threadId = this.runtimeAdapter.getSessionStore().getThreadIdForWorkspace(bindingKey, workspaceRoot);
    const threadState = threadId ? this.threadStateStore.getThreadState(threadId) : null;
    return threadState?.status === "running" || hasRpcId(threadState?.pendingApproval?.requestId);
  }

  async dispatchPreparedTurn({ bindingKey, workspaceRoot, prepared }) {
    if (this.config.candidateLive) workspaceRoot = this.config.workspaceRoot;
    const pendingScopeKey = this.turnGateStore.begin(bindingKey, workspaceRoot);
    await this.channelAdapter.sendTyping({
      userId: prepared.senderId,
      status: 1,
      contextToken: prepared.contextToken,
    }).catch(() => {});

    try {
      if (this.planMoveChat && prepared.provider !== "system" && !prepared.attachments?.length &&
        !prepared.attachmentFailures?.length) {
        const deliveryKey = prepared.messageId ? JSON.stringify([bindingKey, prepared.provider, prepared.messageId]) : "";
        const result = await this.planMoveChat.handle({
          text: prepared.originalText || prepared.text, deliveryKey, receivedAt: prepared.receivedAt,
        });
        if (result) {
          try {
            await this.channelAdapter.sendText({ userId: prepared.senderId, text: result.text,
              contextToken: prepared.contextToken, preserveBlock: true });
          } catch (error) {
            try {
              this.queueOutboundReply({ userId: prepared.senderId, text: result.text,
                preserveBlock: true, error, kind: "plan_move" });
            } catch {
              console.warn("[cyberboss] could not queue a plan move receipt for retry");
            }
          } finally {
            this.turnGateStore.releaseScope(bindingKey, workspaceRoot);
          }
          return true;
        }
      }
      const model = this.runtimeAdapter.getSessionStore().getRuntimeParamsForWorkspace(bindingKey, workspaceRoot).model;
      const runtimeTurn = await this.buildRuntimeTurn({
        prepared,
        model,
        bindingKey,
        workspaceRoot,
      });
      const sendTurn = typeof this.runtimeAdapter.sendTurn === "function"
        ? this.runtimeAdapter.sendTurn.bind(this.runtimeAdapter)
        : this.runtimeAdapter.sendTextTurn.bind(this.runtimeAdapter);
      const turn = await sendTurn({
        bindingKey,
        workspaceRoot,
        text: runtimeTurn.text,
        attachments: runtimeTurn.attachments,
        model,
        ...(prepared.provider === "system" && prepared.dailyDiscovery ? { dailyDiscovery: true } : {}),
        metadata: {
          workspaceId: prepared.workspaceId,
          accountId: prepared.accountId,
          senderId: prepared.senderId,
        },
      });
      this.runtimeContextStore?.setActiveContext?.({
        workspaceRoot,
        runtimeId: this.runtimeAdapter.describe().id,
        threadId: turn.threadId,
        bindingKey,
        accountId: prepared.accountId,
        senderId: prepared.senderId,
      });
      this.turnGateStore.attachThread(pendingScopeKey, turn.threadId);
      const replyTarget = {
        userId: prepared.senderId,
        contextToken: prepared.contextToken,
        provider: prepared.provider,
        ...(prepared.provider === "system" && prepared.dailyDiscovery ? { dailyDiscovery: true } : {}),
      };
      if (prepared.messageId) {
        replyTarget.messageId = prepared.messageId;
      }
      if (turn.turnId) {
        this.streamDelivery.bindReplyTargetForTurn({
          threadId: turn.threadId,
          turnId: turn.turnId,
          target: replyTarget,
        });
      } else {
        this.streamDelivery.queueReplyTargetForThread(turn.threadId, replyTarget);
      }
      this.runtimeWatchdog?.recordDispatchSuccess();
      return true;
    } catch (error) {
      this.turnGateStore.releaseScope(bindingKey, workspaceRoot);
      const messageText = error instanceof Error ? error.message : String(error || "unknown error");
      console.error(`[cyberboss] turn dispatch failed sender=${prepared.senderId}: ${messageText}`);
      await this.channelAdapter.sendText({
        userId: prepared.senderId,
        text: `❌ Request failed\n${messageText}`,
        contextToken: prepared.contextToken,
      }).catch(() => {});
      this.runtimeWatchdog?.recordDispatchFailure(messageText);
      return false;
    }
  }

  async buildRuntimeTurn({ prepared, model = "", bindingKey = "", workspaceRoot = "" }) {
    if (prepared?.provider === "system") {
      const text = await CyberbossApp.prototype.attachAutomaticSystemContext.call(this, {
        prepared,
        bindingKey,
        workspaceRoot,
      });
      return {
        text,
        attachments: [],
      };
    }
    const visionContext = await resolveVisionContext({
      prepared,
      config: this.config,
      runtimeAdapter: this.runtimeAdapter,
      model,
    });
    const weatherContext = await CyberbossApp.prototype.resolveInboundWeatherContext.call(this, prepared);
    return {
      text: assembleRuntimeTurnText({
        prepared: { ...prepared, weatherContext },
        config: this.config,
        visionContext,
      }),
      attachments: Array.isArray(visionContext.runtimeAttachments) ? visionContext.runtimeAttachments : [],
      visionContext,
    };
  }

  async attachAutomaticSystemContext({ prepared, bindingKey = "", workspaceRoot = "" }) {
    const text = String(prepared?.text || "").trim();
    const request = parseAutomaticContextRequest(text);
    if (!request || typeof this.projectToolHost?.invokeTool !== "function") {
      return text;
    }
    try {
      const result = await this.projectToolHost.invokeTool(request.tool, request.args, {
        workspaceRoot,
        bindingKey,
        runtimeId: this.runtimeAdapter?.describe?.().id || "",
        accountId: prepared?.accountId || "",
        senderId: prepared?.senderId || "",
      });
      return [
        text,
        "",
        "SYSTEM STATE SNAPSHOT (prepared deterministically by Cyberboss):",
        `Operation: ${request.op}`,
        "Use this snapshot directly. Do not call the corresponding read operation again.",
        JSON.stringify(result?.data ?? null),
      ].join("\n");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || "unknown error");
      console.warn(`[cyberboss] automatic system context unavailable op=${request.op}: ${message}`);
      return [
        text,
        "",
        "SYSTEM STATE SNAPSHOT unavailable.",
        `Operation: ${request.op}`,
        `Error: ${message}`,
        "Do not invent missing state. Continue only if the trigger itself contains enough facts.",
      ].join("\n");
    }
  }

  async resolveInboundWeatherContext(prepared) {
    const mode = detectWeatherIntent(prepared?.originalText ?? prepared?.text);
    if (!mode) return null;
    try {
      return await this.projectServices.weather.getOutlook({ mode });
    } catch (error) {
      const code = normalizeText(error?.message) || "weather_provider_unavailable";
      console.warn(`[cyberboss] inbound weather context unavailable mode=${mode} code=${code}`);
      return { status: "unavailable", mode, error: code };
    }
  }

  async routePreparedInbound({ bindingKey, workspaceRoot, prepared }) {
    if (this.isTurnDispatchBlocked(bindingKey, workspaceRoot)) {
      this.bufferPendingInboundMessage({ bindingKey, workspaceRoot, prepared });
      return false;
    }
    return this.dispatchPreparedTurn({ bindingKey, workspaceRoot, prepared });
  }

  hasPendingImageInbound(bindingKey, workspaceRoot) {
    return this.pendingImageInboundByScope.has(buildScopeKey(bindingKey, workspaceRoot));
  }

  enqueuePendingImageInbound({ bindingKey, workspaceRoot, prepared }) {
    const scopeKey = buildScopeKey(bindingKey, workspaceRoot);
    if (!scopeKey || !prepared) {
      return;
    }

    const current = this.pendingImageInboundByScope.get(scopeKey) || {
      bindingKey,
      workspaceRoot,
      messages: [],
      timer: null,
    };
    current.messages.push(clonePreparedInboundMessage(prepared));
    this.pendingImageInboundByScope.set(scopeKey, current);
    this.schedulePendingImageInboundFlush(scopeKey, bindingKey, workspaceRoot);
    void this.channelAdapter.sendTyping({
      userId: prepared.senderId,
      status: 1,
      contextToken: prepared.contextToken,
    }).catch(() => {});
  }

  schedulePendingImageInboundFlush(scopeKey, bindingKey, workspaceRoot, delayMs = INBOUND_IMAGE_BATCH_IDLE_MS) {
    const draft = this.pendingImageInboundByScope.get(scopeKey);
    if (!draft) {
      return;
    }
    if (draft.timer) {
      clearTimeout(draft.timer);
    }
    draft.timer = setTimeout(() => {
      void this.flushPendingImageInboundBatch({ bindingKey, workspaceRoot }).catch((error) => {
        const message = error instanceof Error ? error.stack || error.message : String(error);
        console.error(`[cyberboss] image inbound debounce flush failed ${message}`);
      });
    }, Math.max(0, Number(delayMs) || 0));
    this.pendingImageInboundByScope.set(scopeKey, draft);
  }

  clearPendingImageInboundTimer(scopeKey) {
    const draft = this.pendingImageInboundByScope.get(scopeKey);
    if (!draft?.timer) {
      return;
    }
    clearTimeout(draft.timer);
    draft.timer = null;
  }

  clearPendingImageInboundTimers() {
    for (const [scopeKey] of this.pendingImageInboundByScope.entries()) {
      this.clearPendingImageInboundTimer(scopeKey);
    }
  }

  async flushPendingImageInboundBatch({ bindingKey = "", workspaceRoot = "", trailingPrepared = null } = {}) {
    const scopeKey = buildScopeKey(bindingKey, workspaceRoot);
    const draft = scopeKey ? this.pendingImageInboundByScope.get(scopeKey) || null : null;
    if (!draft?.bindingKey || !draft?.workspaceRoot) {
      if (scopeKey) {
        this.pendingImageInboundByScope.delete(scopeKey);
      }
      return false;
    }

    this.clearPendingImageInboundTimer(scopeKey);
    this.pendingImageInboundByScope.delete(scopeKey);

    const queued = Array.isArray(draft.messages)
      ? draft.messages
        .filter((message) => message && typeof message === "object")
        .slice()
        .sort(comparePendingInboundMessages)
      : [];
    if (!queued.length) {
      return false;
    }

    const { batchMessages, remainingMessages } = takeImageOnlyBatchMessages(queued, MAX_INBOUND_STICKER_IMAGE_BATCH);
    if (!batchMessages.length) {
      return false;
    }

    if (remainingMessages.length) {
      this.pendingImageInboundByScope.set(scopeKey, {
        bindingKey: draft.bindingKey,
        workspaceRoot: draft.workspaceRoot,
        messages: remainingMessages,
        timer: null,
      });
    }

    const prepared = buildMergedInboundPrepared({
      bindingKey: draft.bindingKey,
      workspaceRoot: draft.workspaceRoot,
      messages: batchMessages,
      trailingPrepared,
    });
    await this.routePreparedInbound({
      bindingKey: draft.bindingKey,
      workspaceRoot: draft.workspaceRoot,
      prepared,
    });

    if (remainingMessages.length) {
      await this.flushPendingImageInboundBatch({
        bindingKey: draft.bindingKey,
        workspaceRoot: draft.workspaceRoot,
      });
    }

    return true;
  }

  bufferPendingInboundMessage({ bindingKey, workspaceRoot, prepared }) {
    const scopeKey = buildScopeKey(bindingKey, workspaceRoot);
    if (!scopeKey || !prepared) {
      return;
    }

    const current = this.pendingInboundByScope.get(scopeKey) || {
      bindingKey,
      workspaceRoot,
      messages: [],
    };
    current.messages.push({
      workspaceId: prepared.workspaceId,
      accountId: prepared.accountId,
      senderId: prepared.senderId,
      messageId: prepared.messageId,
      contextToken: prepared.contextToken,
      provider: prepared.provider,
      originalText: prepared.originalText,
      text: prepared.text,
      attachments: Array.isArray(prepared.attachments) ? prepared.attachments : [],
      attachmentFailures: Array.isArray(prepared.attachmentFailures) ? prepared.attachmentFailures : [],
      receivedAt: prepared.receivedAt,
    });
    this.pendingInboundByScope.set(scopeKey, current);
    void this.channelAdapter.sendTyping({
      userId: prepared.senderId,
      status: 1,
      contextToken: prepared.contextToken,
    }).catch(() => {});
  }

  hasPendingInboundMessage(bindingKey, workspaceRoot) {
    return this.pendingInboundByScope.has(buildScopeKey(bindingKey, workspaceRoot));
  }

  async flushPendingInboundMessages({ bindingKey = "", workspaceRoot = "", ignoreBoundary = false } = {}) {
    const targetScopeKey = buildScopeKey(bindingKey, workspaceRoot);
    const scopeEntries = targetScopeKey
      ? [[targetScopeKey, this.pendingInboundByScope.get(targetScopeKey) || null]]
      : [...this.pendingInboundByScope.entries()];

    for (const [scopeKey, draft] of scopeEntries) {
      if (!draft?.bindingKey || !draft?.workspaceRoot) {
        this.pendingInboundByScope.delete(scopeKey);
        continue;
      }
      if (this.isTurnDispatchBlocked(draft.bindingKey, draft.workspaceRoot, { ignoreBoundary })) {
        continue;
      }
      const pendingDispatch = this.mergePendingInboundDraft(draft);
      if (!pendingDispatch?.prepared) {
        this.pendingInboundByScope.delete(scopeKey);
        continue;
      }
      this.pendingInboundByScope.delete(scopeKey);
      const dispatched = await this.dispatchPreparedTurn({
        bindingKey: pendingDispatch.prepared.bindingKey,
        workspaceRoot: pendingDispatch.prepared.workspaceRoot,
        prepared: {
          workspaceId: pendingDispatch.prepared.workspaceId,
          accountId: pendingDispatch.prepared.accountId,
          senderId: pendingDispatch.prepared.senderId,
          messageId: pendingDispatch.prepared.messageId,
          contextToken: pendingDispatch.prepared.contextToken,
          provider: pendingDispatch.prepared.provider,
          originalText: pendingDispatch.prepared.originalText,
          text: pendingDispatch.prepared.text,
          attachments: pendingDispatch.prepared.attachments,
          attachmentFailures: pendingDispatch.prepared.attachmentFailures,
          receivedAt: pendingDispatch.prepared.receivedAt,
        },
      });
      if (!dispatched) {
        this.pendingInboundByScope.set(scopeKey, { ...draft,
          messages: [...draft.messages, ...(this.pendingInboundByScope.get(scopeKey)?.messages || [])] });
        continue;
      }
      if (pendingDispatch.remainingMessages.length) {
        this.pendingInboundByScope.set(scopeKey, {
          bindingKey: draft.bindingKey,
          workspaceRoot: draft.workspaceRoot,
          messages: [...pendingDispatch.remainingMessages, ...(this.pendingInboundByScope.get(scopeKey)?.messages || [])],
        });
      }
    }
  }

  mergePendingInboundDraft(draft) {
    const queued = Array.isArray(draft?.messages)
      ? draft.messages
        .filter((message) => message && typeof message === "object")
        .slice()
        .sort(comparePendingInboundMessages)
      : [];
    if (!queued.length) {
      return null;
    }
    if (queued.every((message) => shouldBatchImageOnlyInbound(message))) {
      const { batchMessages, remainingMessages } = takeImageOnlyBatchMessages(queued, MAX_INBOUND_STICKER_IMAGE_BATCH);
      return {
        prepared: buildMergedInboundPrepared({
          bindingKey: draft.bindingKey,
          workspaceRoot: draft.workspaceRoot,
          messages: batchMessages,
        }),
        remainingMessages,
      };
    }

    if (queued.length === 1 || (this.planMoveChat && queued.some((message) =>
      !message.attachments?.length && !message.attachmentFailures?.length &&
      isPlanMoveCandidate(message.originalText || message.text)))) {
      return {
        prepared: {
          bindingKey: draft.bindingKey,
          workspaceRoot: draft.workspaceRoot,
          ...queued[0],
        },
        remainingMessages: queued.slice(1),
      };
    }

    const latest = queued[queued.length - 1];
    const blocks = queued
      .map((message) => String(message.text || "").trim())
      .filter(Boolean);

    return {
      prepared: {
        bindingKey: draft.bindingKey,
        workspaceRoot: draft.workspaceRoot,
        ...latest,
        text: [
          "Multiple newer WeChat messages arrived while you were still handling the previous turn.",
          "Treat the following blocks as one ordered batch of fresh user input and respond once after considering all of them.",
          "",
          blocks.join("\n\n"),
        ].join("\n").trim(),
      },
      remainingMessages: [],
    };
  }

  async prepareIncomingMessageForRuntime(normalized, workspaceRoot) {
    if (normalized?.provider === "system") {
      return {
        ...normalized,
        originalText: normalized.text,
        text: String(normalized.text || "").trim(),
        attachments: [],
        attachmentFailures: [],
      };
    }

    const attachments = Array.isArray(normalized.attachments) ? normalized.attachments : [];
    if (!attachments.length) {
      return buildInboundDraft(normalized);
    }

    const persisted = await persistIncomingWeixinAttachments({
      attachments,
      stateDir: this.config.stateDir,
      cdnBaseUrl: this.config.weixinCdnBaseUrl,
      messageId: normalized.messageId,
      receivedAt: normalized.receivedAt,
    });

    if (!persisted.saved.length && persisted.failed.length && !String(normalized.text || "").trim()) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `⚠️ Failed to receive image or attachment\n${persisted.failed.map((item) => item.reason).join("\n")}`,
        contextToken: normalized.contextToken,
        preserveBlock: true,
      }).catch(() => {});
      return null;
    }

    const prepared = buildInboundDraft(normalized, {
      attachments: persisted.saved,
      attachmentFailures: persisted.failed,
    });
    if (!prepared.originalText && !prepared.attachments.length && prepared.attachmentFailures.length) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `⚠️ Failed to receive image or attachment\n${persisted.failed.map((item) => item.reason).join("\n")}`,
        contextToken: normalized.contextToken,
        preserveBlock: true,
      }).catch(() => {});
      return null;
    }

    return prepared;
  }

  async flushPendingSystemMessages() {
    const pendingMessages = this.systemMessageDispatcher?.drainPending() || [];
    for (const message of pendingMessages) {
      let outcome = false;
      try {
        outcome = await this.dispatchSystemMessage(message);
      } catch (error) {
        outcome = false;
        const messageText = error instanceof Error ? error.message : String(error || "unknown error");
        console.error(`[cyberboss] system message dispatch failed id=${message.id}: ${messageText}`);
      }
      if (outcome === true) {
        continue;
      }
      if (outcome === "blocked") {
        // A turn is already running for this binding — wait, don't burn attempts.
        this.systemMessageDispatcher?.requeue(message);
        continue;
      }
      const attempts = (Number(message.attempts) || 0) + 1;
      if (attempts >= MAX_SYSTEM_MESSAGE_DELIVERY_ATTEMPTS) {
        this.systemMessageQueue.deadLetter({ ...message, attempts }, "max_delivery_attempts");
        console.error(`[cyberboss] system message dropped after ${attempts} delivery attempts id=${message.id}`);
      } else {
        this.systemMessageDispatcher?.requeue({ ...message, attempts });
      }
    }
  }

  async flushPendingTimelineScreenshots(account) {
    const pendingJobs = this.timelineScreenshotQueue.drainForAccount(account.accountId);
    for (const job of pendingJobs) {
      try {
        const captured = await this.projectServices.timeline.captureScreenshot({
          outputFile: job.outputFile,
          selector: job.selector,
          range: job.range,
          date: job.date,
          week: job.week,
          month: job.month,
          category: job.category,
          subcategory: job.subcategory,
          width: job.width,
          height: job.height,
          sidePadding: job.sidePadding,
          locale: job.locale,
        });
        await this.sendLocalFileToCurrentChat({
          senderId: job.senderId,
          filePath: captured.outputFile,
        });
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error || "unknown error");
        console.error(`[cyberboss] timeline screenshot failed job=${job.id} ${messageText}`);
        await this.channelAdapter.sendTyping({
          userId: job.senderId,
          status: 0,
        }).catch(() => {});
        await this.channelAdapter.sendText({
          userId: job.senderId,
          text: `❌ Timeline screenshot failed\n${messageText}`,
          preserveBlock: true,
        }).catch(() => {});
      }
    }
  }

  resolveLongPollTimeoutMs() {
    if (this.systemMessageDispatcher?.hasPending()) {
      return MIN_LONG_POLL_TIMEOUT_MS;
    }
    if (this.activeAccountId && this.timelineScreenshotQueue.hasPendingForAccount(this.activeAccountId)) {
      return MIN_LONG_POLL_TIMEOUT_MS;
    }

    const nextDueAtMs = minPositiveTime(
      this.reminderQueue.peekNextDueAtMs(),
      this.activeAccountId ? this.outboundDeliveryQueue.peekNextDueAtMs(this.activeAccountId) : 0
    );
    if (!nextDueAtMs) {
      return DEFAULT_LONG_POLL_TIMEOUT_MS;
    }

    const remainingMs = nextDueAtMs - Date.now();
    if (remainingMs <= MIN_LONG_POLL_TIMEOUT_MS) {
      return MIN_LONG_POLL_TIMEOUT_MS;
    }
    return Math.max(MIN_LONG_POLL_TIMEOUT_MS, Math.min(DEFAULT_LONG_POLL_TIMEOUT_MS, remainingMs));
  }

  async flushDueReminders(account) {
    const dueReminders = this.reminderQueue
      .listDue(Date.now())
      .filter((reminder) => reminder.accountId === account.accountId);

    for (const reminder of dueReminders) {
      try {
        const queued = this.systemMessageQueue.enqueue({
          id: `reminder:${reminder.id}`,
          accountId: reminder.accountId,
          senderId: reminder.senderId,
          workspaceRoot: this.resolveReminderWorkspaceRoot(reminder),
          text: buildReminderSystemTrigger(reminder, this.config),
          createdAt: new Date().toISOString(),
        });
        this.proactiveContactStore.recordProactiveMessage({
          accountId: reminder.accountId,
          senderId: reminder.senderId,
          kind: `reminder:${reminder.id}`,
          context: reminder.text,
          at: queued.createdAt,
          // She asked for this one explicitly and it always fires (D14).
          alert: true,
        });
      } catch {
        this.reminderQueue.enqueue({
          ...reminder,
          dueAtMs: Date.now() + 5_000,
        });
      }
    }
  }

  resolveReminderWorkspaceRoot(reminder) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: this.config.workspaceId,
      accountId: reminder.accountId,
      senderId: reminder.senderId,
    });
    return this.runtimeAdapter.getSessionStore().getActiveWorkspaceRoot(bindingKey) || this.config.workspaceRoot;
  }

  async dispatchSystemMessage(message) {
    const prepared = this.systemMessageDispatcher?.buildPreparedMessage(message, this.channelAdapter.getKnownContextTokens()[message.senderId] || "");
    if (!prepared) {
      throw new Error("system message could not be prepared");
    }
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: prepared.workspaceId,
      accountId: prepared.accountId,
      senderId: prepared.senderId,
    });
    const workspaceRoot = prepared.workspaceRoot || this.resolveWorkspaceRoot(bindingKey);
    if (this.isTurnDispatchBlocked(bindingKey, workspaceRoot)) {
      return "blocked";
    }
    return this.dispatchPreparedTurn({ bindingKey, workspaceRoot, prepared });
  }

  async dispatchChannelCommand(normalized, command) {
    switch (command.name) {
      case "bind":
        await this.handleBindCommand(normalized, command);
        return;
      case "status":
        await this.handleStatusCommand(normalized);
        return;
      case "new":
        await this.handleNewCommand(normalized);
        return;
      case "reread":
        await this.handleRereadCommand(normalized);
        return;
      case "compact":
        await this.handleCompactCommand(normalized);
        return;
      case "switch":
        await this.handleSwitchCommand(normalized, command);
        return;
      case "stop":
        await this.handleStopCommand(normalized);
        return;
      case "checkin":
        await this.handleCheckinCommand(normalized, command);
        return;
      case "chunk":
        await this.handleChunkCommand(normalized, command);
        return;
      case "yes":
      case "always":
      case "no":
        await this.handleApprovalCommand(normalized, command);
        return;
      case "model":
        await this.handleModelCommand(normalized, command);
        return;
      case "star":
        await this.handleStarCommand(normalized);
        return;
      case "help":
        await this.handleHelpCommand(normalized);
        return;
      default:
        await this.channelAdapter.sendText({
          userId: normalized.senderId,
          text: buildWeixinHelpText(),
          contextToken: normalized.contextToken,
        });
    }
  }

  async handleBindCommand(normalized, command) {
    if (this.config.candidateLive) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "Pomo uses a dedicated local workspace.",
        contextToken: normalized.contextToken,
      });
      return;
    }
    const workspaceRoot = normalizeWorkspacePath(command.args);
    if (!workspaceRoot) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "💡 Usage: /bind /absolute/path",
        contextToken: normalized.contextToken,
      });
      return;
    }

    if (!isAbsoluteWorkspacePath(workspaceRoot)) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "⚠️ Only absolute paths are supported for /bind.",
        contextToken: normalized.contextToken,
      });
      return;
    }

    if (!isPathWithinAllowedDirectories(workspaceRoot)) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "⚠️ The path must be within your home directory or the current working directory.",
        contextToken: normalized.contextToken,
      });
      return;
    }

    const stats = await fs.promises.stat(workspaceRoot).catch(() => null);
    if (!stats?.isDirectory()) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `❌ Workspace does not exist\n${workspaceRoot}`,
        contextToken: normalized.contextToken,
      });
      return;
    }

    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    this.runtimeAdapter.getSessionStore().setActiveWorkspaceRoot(bindingKey, workspaceRoot);
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: `✅ Workspace bound\nworkspace: ${workspaceRoot}`,
      contextToken: normalized.contextToken,
    });
  }

  async handleStatusCommand(normalized) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const threadId = sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
    const pendingThreadId = sessionStore.getPendingThreadIdForWorkspace?.(bindingKey, workspaceRoot) || "";
    const threadState = threadId ? this.threadStateStore.getThreadState(threadId) : null;
    const runtimeName = this.runtimeAdapter.describe().id || "runtime";
    const context = threadState?.context?.runtimeId === runtimeName
      ? threadState.context
      : this.threadStateStore.getLatestContext(runtimeName);
    const runtimeParams = sessionStore.getRuntimeParamsForWorkspace(bindingKey, workspaceRoot);
    const storedModel = runtimeParams.model || "";
    const storedModelProvider = runtimeParams.modelProvider || this.runtimeAdapter.describe().modelProvider || "";
    const isLikelyCodexModel = /gpt|o1|o3|codex/i.test(storedModel);
    const effectiveModel = (runtimeName === "claudecode" && isLikelyCodexModel)
      ? (this.config.claudeModel || "")
      : storedModel;

    const lines = [
      `📍 workspace: ${workspaceRoot}`,
      `🧵 thread: ${threadId || "(none)"}${pendingThreadId ? " (pending verification)" : ""}`,
      `📊 status: ${threadState?.status || "idle"}`,
      `🤖 runtime: ${runtimeName}`,
      `🤖 model: ${effectiveModel || "(default)"}`,
      `🤖 provider: ${storedModelProvider || "(default)"}`,
    ];
    if (pendingThreadId) {
      lines.splice(2, 0, `🔁 target: ${pendingThreadId}`);
    }
    lines.push(formatContextStatusLine({
      runtimeName,
      context,
      claudeContextWindow: this.config.claudeContextWindow,
      claudeMaxOutputTokens: this.config.claudeMaxOutputTokens,
    }));
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: lines.join("\n"),
      contextToken: normalized.contextToken,
    });
  }

  async handleNewCommand(normalized) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    if (typeof this.runtimeAdapter.prepareFreshThreadHandoff === "function") {
      try {
        await this.runtimeAdapter.prepareFreshThreadHandoff({ bindingKey, workspaceRoot });
      } catch (error) {
        console.error(`[cyberboss] /new handoff preparation failed: ${error?.message || error}`);
        await this.channelAdapter.sendText({
          userId: normalized.senderId,
          text: "⚠️ 没有切换窗口：最新 handoff 未能写入并验证，旧窗口仍然保留。请稍后重试 /new。",
          contextToken: normalized.contextToken,
        });
        return;
      }
    }
    if (typeof this.runtimeAdapter.startFreshThreadDraft === "function") {
      await this.runtimeAdapter.startFreshThreadDraft({ bindingKey, workspaceRoot });
    }
    this.runtimeAdapter.getSessionStore().clearPendingThreadIdForWorkspace?.(bindingKey, workspaceRoot);
    this.runtimeAdapter.getSessionStore().clearThreadIdForWorkspace(bindingKey, workspaceRoot);
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: `✅ 已保存并验证最新 handoff，切换到新窗口\n新窗口会在第一轮读取项目进度和待办状态。\nworkspace: ${workspaceRoot}`,
      contextToken: normalized.contextToken,
    });
  }

  async handleRereadCommand(normalized) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const threadId = sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
    if (!threadId) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "💡 There is no active thread yet. Send a normal message first.",
        contextToken: normalized.contextToken,
      });
      return;
    }

    try {
      this.streamDelivery.queueReplyTargetForThread(threadId, {
        userId: normalized.senderId,
        contextToken: normalized.contextToken,
        provider: normalized.provider,
      });
      const runtimeParams = sessionStore.getRuntimeParamsForWorkspace(bindingKey, workspaceRoot);
      await this.runtimeAdapter.refreshThreadInstructions({
        threadId,
        workspaceRoot,
        model: runtimeParams.model,
        modelProvider: runtimeParams.modelProvider,
      });
    } catch (error) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `❌ Reread failed\n${error instanceof Error ? error.message : String(error || "unknown error")}`,
        contextToken: normalized.contextToken,
      }).catch(() => {});
    }
  }

  async handleCompactCommand(normalized) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const threadId = sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
    if (!threadId) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "💡 There is no active thread yet. Send a normal message first.",
        contextToken: normalized.contextToken,
      });
      return;
    }

    try {
      this.streamDelivery.queueReplyTargetForThread(threadId, {
        userId: normalized.senderId,
        contextToken: normalized.contextToken,
        provider: normalized.provider,
      });
      await this.runtimeAdapter.compactThread({
        threadId,
        workspaceRoot,
        model: sessionStore.getRuntimeParamsForWorkspace(bindingKey, workspaceRoot).model,
      }).then((result) => {
        const operation = {
          kind: "compact",
          userId: normalized.senderId,
          contextToken: normalized.contextToken,
        };
        const compactTurnId = normalizeCommandArgument(result?.turnId);
        if (compactTurnId) {
          this.pendingOperationByRunKey.set(buildRunKey(threadId, compactTurnId), operation);
        } else {
          if (!this.pendingCompactOperationByThreadId) {
            this.pendingCompactOperationByThreadId = new Map();
          }
          this.pendingCompactOperationByThreadId.set(threadId, operation);
        }
      });
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `🗜️ Compact request sent\nthread: ${threadId}`,
        contextToken: normalized.contextToken,
      });
    } catch (error) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `❌ Compact failed\n${error instanceof Error ? error.message : String(error || "unknown error")}`,
        contextToken: normalized.contextToken,
      }).catch(() => {});
    }
  }

  async handleSwitchCommand(normalized, command) {
    const targetThreadId = normalizeThreadId(command.args);
    if (!targetThreadId) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "💡 Usage: /switch <threadId>",
        contextToken: normalized.contextToken,
      });
      return;
    }

    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const runtimeId = this.runtimeAdapter.describe().id || "";
    const resumed = await this.runtimeAdapter.resumeThread({
      threadId: targetThreadId,
      workspaceRoot,
    });
    if (runtimeId === "claudecode") {
      sessionStore.setThreadIdForWorkspace(
        bindingKey,
        workspaceRoot,
        resumed?.threadId || targetThreadId,
      );
      sessionStore.setPendingThreadIdForWorkspace?.(
        bindingKey,
        workspaceRoot,
        resumed?.threadId || targetThreadId,
      );
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `🔁 Thread switch requested\nworkspace: ${workspaceRoot}\ntarget: ${resumed?.threadId || targetThreadId}\nIt will be verified on the next normal message.`,
        contextToken: normalized.contextToken,
      });
      return;
    }
    sessionStore.setThreadIdForWorkspace(
      bindingKey,
      workspaceRoot,
      resumed?.threadId || targetThreadId,
    );
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: `✅ Thread switched\nworkspace: ${workspaceRoot}\nthread: ${resumed?.threadId || targetThreadId}`,
      contextToken: normalized.contextToken,
    });
  }

  async handleStopCommand(normalized) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const threadId = this.runtimeAdapter.getSessionStore().getThreadIdForWorkspace(bindingKey, workspaceRoot);
    const threadState = threadId ? this.threadStateStore.getThreadState(threadId) : null;
    if (!threadId || !threadState?.turnId || !["running", "waiting_approval"].includes(threadState.status)) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "💡 There is no running thread right now.",
        contextToken: normalized.contextToken,
      });
      return;
    }

    await this.runtimeAdapter.cancelTurn({
      threadId,
      turnId: threadState.turnId,
      workspaceRoot,
    });
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: `⏹️ Stop request sent\nthread: ${threadId}`,
      contextToken: normalized.contextToken,
    });
  }

  async handleCheckinCommand(normalized, command) {
    const rangeInput = normalizeCommandArgument(command.args);
    if (!rangeInput) {
      const currentRange = this.checkinConfigStore.getRange(resolveDefaultCheckinRange());
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `⏰ Current check-in interval is ${Math.round(currentRange.minIntervalMs / 60000)}-${Math.round(currentRange.maxIntervalMs / 60000)} minutes.`,
        contextToken: normalized.contextToken,
      });
      return;
    }

    const parsedRange = parseCheckinRangeMinutes(rangeInput);
    if (!parsedRange) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "💡 Usage: /checkin <min>-<max>",
        contextToken: normalized.contextToken,
      });
      return;
    }

    this.checkinConfigStore.setRange({
      minIntervalMs: parsedRange.minMinutes * 60_000,
      maxIntervalMs: parsedRange.maxMinutes * 60_000,
    });
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: `✅ Check-in interval reset to ${parsedRange.minMinutes}-${parsedRange.maxMinutes} minutes and will apply on the next polling cycle.`,
      contextToken: normalized.contextToken,
    });
  }

  async handleChunkCommand(normalized, command) {
    const arg = normalizeCommandArgument(command.args);
    if (!arg) {
      const current = this.channelAdapter.getMinChunkChars?.() ?? DEFAULT_MIN_WEIXIN_CHUNK;
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `💡 Current minimum merge chunk is ${current} characters. Usage: /chunk <number> (e.g. /chunk 50)`,
        contextToken: normalized.contextToken,
      });
      return;
    }
    const parsed = Number.parseInt(arg, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_MIN_WEIXIN_CHUNK) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `⚠️  Invalid value. Please provide a number between 1 and ${MAX_MIN_WEIXIN_CHUNK}.`,
        contextToken: normalized.contextToken,
      });
      return;
    }
    const updated = this.channelAdapter.setMinChunkChars?.(parsed) ?? parsed;
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: `✅ Minimum merge chunk set to ${updated} characters. Shorter fragments will be merged into one message up to this size.`,
      contextToken: normalized.contextToken,
    });
  }

  async handleApprovalCommand(normalized, command) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const threadId = this.runtimeAdapter.getSessionStore().getThreadIdForWorkspace(bindingKey, workspaceRoot);
    const threadState = threadId ? this.threadStateStore.getThreadState(threadId) : null;
    const approval = threadState?.pendingApproval || null;
  if (!threadId || approval?.requestId == null || String(approval.requestId).trim() === "") {
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: "💡 There is no pending approval request right now.",
      contextToken: normalized.contextToken,
      });
      return;
    }

    if (approval?.kind === "mcp_tool_call" && command.name === "always") {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "⚠️ Persistent approval for this Codex MCP tool request is not available from the current chat.",
        contextToken: normalized.contextToken,
      });
      return;
    }

    const approvalResponse = buildApprovalResponsePayload(approval, command.name);
    if (!approvalResponse) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: "⚠️ This Codex MCP request cannot be answered from the current chat.",
        contextToken: normalized.contextToken,
      });
      return;
    }
    console.log(
      `[cyberboss] approval response requested thread=${threadId} requestId=${approval.requestId} mode=${approvalResponse.result ? "result" : "decision"} workspace=${workspaceRoot}`
    );
    await this.runtimeAdapter.respondApproval(approvalResponse);
    this.runtimeAdapter.getSessionStore().clearApprovalPrompt(threadId);
    console.log(
      `[cyberboss] approval response delivered thread=${threadId} requestId=${approval.requestId}`
    );
    if (command.name === "always" && approvalResponse.decision === "accept") {
      this.runtimeAdapter.getSessionStore().rememberApprovalPrefixForWorkspace(workspaceRoot, approval.commandTokens);
    }
    this.threadStateStore.resolveApproval(threadId, "running");
    const text = buildApprovalResponseText(approval, command.name, approvalResponse);
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text,
      contextToken: normalized.contextToken,
    });
  }

  async handleModelCommand(normalized, command) {
    const bindingKey = this.runtimeAdapter.getSessionStore().buildBindingKey({
      workspaceId: normalized.workspaceId,
      accountId: normalized.accountId,
      senderId: normalized.senderId,
    });
    const workspaceRoot = this.resolveWorkspaceRoot(bindingKey);
    const query = normalizeCommandArgument(command.args);
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const catalog = sessionStore.getAvailableModelCatalog();
    const currentModel = sessionStore.getRuntimeParamsForWorkspace(bindingKey, workspaceRoot).model;

    if (!query) {
      const lines = [
        `Current model: ${currentModel || "(default)"}`,
      ];
      if (catalog?.models?.length) {
        lines.push(`Available models: ${catalog.models.map((item) => item.model).join(", ")}`);
      } else {
        lines.push("Available models: (not available)");
      }
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: lines.join("\n"),
        contextToken: normalized.contextToken,
      });
      return;
    }

    const runtimeId = this.runtimeAdapter.describe().id || "runtime";
    let matched = findModelByQuery(catalog?.models || [], query);
    if (!matched && runtimeId !== "codex" && !catalog?.models?.length) {
      matched = { model: query };
    }
    if (!matched) {
      await this.channelAdapter.sendText({
        userId: normalized.senderId,
        text: `❌ Model not found\n${query}`,
        contextToken: normalized.contextToken,
      });
      return;
    }

    sessionStore.setRuntimeParamsForWorkspace(bindingKey, workspaceRoot, {
      model: matched.model,
    });
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: `✅ Model switched\nworkspace: ${workspaceRoot}\nmodel: ${matched.model}`,
      contextToken: normalized.contextToken,
    });
  }

  async handleStarCommand(normalized) {
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: [
        "⭐️ Liked this project? Throw me a star on GitHub!",
        "It really means a lot to an indie dev working on passion projects 💖",
        "",
        "https://github.com/WenXiaoWendy/cyberboss",
      ].join("\n"),
      contextToken: normalized.contextToken,
    });
    await this.channelAdapter.sendFile({
      userId: normalized.senderId,
      filePath: path.join(__dirname, "../../assets/star-guide.jpg"),
      contextToken: normalized.contextToken,
    }).catch(() => {});
  }

  async handleHelpCommand(normalized) {
    await this.channelAdapter.sendText({
      userId: normalized.senderId,
      text: buildWeixinHelpText(),
      contextToken: normalized.contextToken,
    });
  }

  resolveWorkspaceRoot(bindingKey) {
    const sessionStore = this.runtimeAdapter.getSessionStore();
    return sessionStore.getActiveWorkspaceRoot(bindingKey) || this.config.workspaceRoot;
  }

  async handleRuntimeEvent(event) {
    const failureReplyTarget = event?.type === "runtime.turn.failed"
      ? this.streamDelivery.resolveReplyTargetForRun({
          threadId: event?.payload?.threadId,
          turnId: event?.payload?.turnId,
        })
      : null;
    await this.streamDelivery.handleRuntimeEvent(event);
    if (!event) {
      return;
    }
    if (event.type === "runtime.turn.started") {
      const pendingCompact = this.pendingCompactOperationByThreadId?.get?.(event.payload.threadId) || null;
      if (pendingCompact && event.payload.turnId) {
        this.pendingCompactOperationByThreadId.delete(event.payload.threadId);
        this.pendingOperationByRunKey.set(
          buildRunKey(event.payload.threadId, event.payload.turnId),
          pendingCompact,
        );
      }
      return;
    }
    if (event.type === "runtime.turn.completed" || event.type === "runtime.turn.failed") {
      const completedRunKey = buildRunKey(event.payload.threadId, event.payload.turnId);
      const pendingOperations = this.pendingOperationByRunKey;
      const pendingOperation = pendingOperations?.get?.(completedRunKey) || null;
      if (pendingOperation && pendingOperations?.delete) {
        pendingOperations.delete(completedRunKey);
      }
      const sessionStore = this.runtimeAdapter.getSessionStore();
      sessionStore.clearApprovalPrompt(event.payload.threadId);
      const linked = this.runtimeAdapter.getSessionStore().findBindingForThreadId(event.payload.threadId);
      const scopeKey = linked?.bindingKey && linked?.workspaceRoot
        ? buildScopeKey(linked.bindingKey, linked.workspaceRoot)
        : "";
      if (scopeKey) {
        this.turnBoundaryScopeKeys.add(scopeKey);
      }
      try {
        this.turnGateStore.releaseThread(event.payload.threadId);
        if (event.type === "runtime.turn.failed") {
          await this.sendFailureToThread(
            event.payload.threadId,
            event.payload.text || "❌ Execution failed",
            failureReplyTarget,
          );
        }
        if (linked?.bindingKey && linked?.workspaceRoot) {
          await this.flushPendingInboundMessages({
            bindingKey: linked.bindingKey,
            workspaceRoot: linked.workspaceRoot,
            ignoreBoundary: true,
          });
        } else {
          await this.flushPendingInboundMessages();
        }
        await this.flushPendingSystemMessages();
        if (!pendingOperation && typeof this.maybeAutoCompactThread === "function") {
          await this.maybeAutoCompactThread({
            threadId: event.payload.threadId,
            linked,
          });
        }
        if (pendingOperation?.kind === "compact" && event.type === "runtime.turn.completed") {
          await this.channelAdapter.sendText({
            userId: pendingOperation.userId,
            text: `✅ Compact finished\nthread: ${event.payload.threadId}`,
            contextToken: pendingOperation.contextToken,
          }).catch(() => {});
        }
        if (pendingOperation?.kind === "auto_compact" && event.type === "runtime.turn.completed") {
          // Armed here rather than at compact start so the reading is taken at a
          // later turn boundary, once token usage for the compacted thread has
          // settled.
          this.postCompactMeasureByThreadId.set(event.payload.threadId, {
            beforePercent: pendingOperation.usedPercent,
          });
          await this.channelAdapter.sendText({
            userId: pendingOperation.userId,
            text: `Context 已自动 compact（触发前约 ${pendingOperation.usedPercent}%）。仍是同一个 session，我会继续使用压缩后的上下文；你不需要回复。`,
            contextToken: pendingOperation.contextToken,
          }).catch(() => {});
        }
        const shouldKeepTyping = linked?.bindingKey && linked?.workspaceRoot
          ? (
            this.turnGateStore.isPending(linked.bindingKey, linked.workspaceRoot)
            || this.hasPendingInboundMessage(linked.bindingKey, linked.workspaceRoot)
          )
          : false;
        if (!shouldKeepTyping) {
          await this.stopTypingForThread(event.payload.threadId);
        }
      } finally {
        if (scopeKey) {
          this.turnBoundaryScopeKeys.delete(scopeKey);
        }
      }
      return;
    }
    if (event.type !== "runtime.approval.requested") {
      return;
    }
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const linked = sessionStore.findBindingForThreadId(event.payload.threadId);
    if (!linked?.workspaceRoot) {
      return;
    }
    if (
      event.payload.kind === "mcp_elicitation"
      && event.payload.responseTemplate?.autoDecline === true
    ) {
      const declineResponse = buildApprovalResponsePayload(event.payload, "no");
      if (!declineResponse) {
        throw new Error("unsupported MCP elicitation is missing its decline response");
      }
      await this.runtimeAdapter.respondApproval(declineResponse);
      sessionStore.clearApprovalPrompt(event.payload.threadId);
      this.threadStateStore.resolveApproval(event.payload.threadId, "running");
      console.log(
        `[cyberboss] unsupported MCP elicitation declined thread=${event.payload.threadId} requestId=${event.payload.requestId}`
      );
      return;
    }
    const allowlist = sessionStore.getApprovalCommandAllowlistForWorkspace(linked.workspaceRoot);
    const shouldAutoApprove = isAutoApprovedStateDirOperation(event.payload, this.config)
      || matchesBuiltInCommandPrefix(event.payload.commandTokens)
      || matchesCommandPrefix(event.payload.commandTokens, allowlist);
    if (!shouldAutoApprove) {
      const promptState = sessionStore.getApprovalPromptState(event.payload.threadId);
      const promptSignature = buildApprovalPromptSignature(event.payload);
      if (promptState?.signature && promptState.signature === promptSignature) {
        sessionStore.rememberApprovalPrompt(event.payload.threadId, event.payload.requestId, promptSignature);
        console.log(
          `[cyberboss] approval prompt deduped thread=${event.payload.threadId} requestId=${event.payload.requestId}`
        );
        return;
      }
      sessionStore.rememberApprovalPrompt(event.payload.threadId, event.payload.requestId, promptSignature);
      await this.sendApprovalPrompt({
        bindingKey: linked.bindingKey,
        approval: event.payload,
      }).catch((error) => {
        sessionStore.clearApprovalPrompt(event.payload.threadId);
        throw error;
      });
      return;
    }
    const approvalResponse = buildApprovalResponsePayload(event.payload, "yes");
    if (!approvalResponse) {
      sessionStore.clearApprovalPrompt(event.payload.threadId);
      await this.sendApprovalPrompt({
        bindingKey: linked.bindingKey,
        approval: event.payload,
      }).catch(() => {});
      return;
    }
    await this.runtimeAdapter.respondApproval(approvalResponse).catch(() => {});
    this.threadStateStore.resolveApproval(event.payload.threadId, "running");
  }

  async maybeAutoCompactThread({ threadId, linked }) {
    if (this.config.runtime !== "codex" || !linked?.bindingKey || !linked?.workspaceRoot) {
      return false;
    }
    const thresholdPercent = Number(this.config.autoCompactPercent);
    if (!Number.isFinite(thresholdPercent) || thresholdPercent <= 0) {
      return false;
    }
    if (this.turnGateStore.isPending(linked.bindingKey, linked.workspaceRoot)) {
      return false;
    }
    const context = this.threadStateStore.getThreadState(threadId)?.context;
    const currentTokens = Number(context?.currentTokens);
    const contextWindow = Number(context?.contextWindow);
    if (!Number.isFinite(currentTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) {
      return false;
    }
    const usedPercent = currentTokens / contextWindow * 100;

    // First settled reading after a compact turn finished: record how much the
    // compaction actually reclaimed. Without this the logs only ever show the
    // trigger point, so a compact that frees almost nothing looks identical to
    // one that frees half the window.
    const postCompactMeasure = this.postCompactMeasureByThreadId?.get(threadId);
    if (postCompactMeasure) {
      this.postCompactMeasureByThreadId.delete(threadId);
      const beforePercent = Math.round(Number(postCompactMeasure.beforePercent) || 0);
      const afterPercent = Math.round(usedPercent);
      console.log(
        `[cyberboss] auto compact result thread=${threadId} before=${beforePercent}% after=${afterPercent}% reclaimed=${beforePercent - afterPercent}pt`,
      );
    }

    if (usedPercent < thresholdPercent) {
      return false;
    }
    const now = Date.now();
    const cooldownMs = Math.max(1, Number(this.config.autoCompactCooldownMinutes) || 360) * 60_000;
    const lastRequestedAt = this.autoCompactRequestedAtByThreadId?.get(threadId) || 0;
    if (now - lastRequestedAt < cooldownMs) {
      return false;
    }

    // Pre-compaction memory flush (OpenClaw pattern): before compacting, run
    // one agent turn that persists unsaved durable state to files. When that
    // turn completes, this method runs again (still above threshold, flush
    // marker fresh) and proceeds to the actual compact below.
    if (this.config.autoCompactMemoryFlush !== false) {
      if (!this.memoryFlushStateByThreadId) {
        this.memoryFlushStateByThreadId = new Map();
      }
      const flushState = this.memoryFlushStateByThreadId.get(threadId);
      const flushFresh = flushState && now - flushState.requestedAt < 30 * 60_000;
      if (!flushFresh) {
        const target = this.resolveReplyTargetForBinding(linked.bindingKey);
        if (target?.userId) {
          this.systemMessageQueue.enqueue({
            id: `memory-flush:${threadId}:${now}`,
            accountId: this.activeAccountId || this.channelAdapter.resolveAccount().accountId,
            senderId: target.userId,
            workspaceRoot: linked.workspaceRoot,
            text: buildMemoryFlushSystemText(Math.round(usedPercent)),
            createdAt: new Date(now).toISOString(),
          });
          this.memoryFlushStateByThreadId.set(threadId, { requestedAt: now });
          console.log(`[cyberboss] memory flush requested before compact thread=${threadId} context=${Math.round(usedPercent)}%`);
          await this.flushPendingSystemMessages();
          return true;
        }
      }
      this.memoryFlushStateByThreadId.delete(threadId);
    }

    const scopeKey = this.turnGateStore.begin(linked.bindingKey, linked.workspaceRoot);
    try {
      const result = await this.runtimeAdapter.compactThread({
        threadId,
        workspaceRoot: linked.workspaceRoot,
        model: this.runtimeAdapter.getSessionStore()
          .getRuntimeParamsForWorkspace(linked.bindingKey, linked.workspaceRoot).model,
      });
      const compactTurnId = normalizeCommandArgument(result?.turnId);
      this.turnGateStore.attachThread(scopeKey, threadId);
      const target = this.resolveReplyTargetForBinding(linked.bindingKey);
      const operation = {
        kind: "auto_compact",
        userId: target?.userId || "",
        contextToken: target?.contextToken || "",
        usedPercent: Math.round(usedPercent),
      };
      if (compactTurnId) {
        this.pendingOperationByRunKey.set(buildRunKey(threadId, compactTurnId), operation);
      } else {
        if (!this.pendingCompactOperationByThreadId) {
          this.pendingCompactOperationByThreadId = new Map();
        }
        this.pendingCompactOperationByThreadId.set(threadId, operation);
      }
      this.autoCompactRequestedAtByThreadId.set(threadId, now);
      console.log(`[cyberboss] auto compact started thread=${threadId} context=${Math.round(usedPercent)}%`);
      return true;
    } catch (error) {
      this.turnGateStore.releaseScope(linked.bindingKey, linked.workspaceRoot);
      console.error(`[cyberboss] auto compact failed thread=${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async stopTypingForThread(threadId) {
    const linked = this.runtimeAdapter.getSessionStore().findBindingForThreadId(threadId);
    const target = linked?.bindingKey ? this.resolveReplyTargetForBinding(linked.bindingKey) : null;
    if (!target) {
      return;
    }
    await this.channelAdapter.sendTyping({
      userId: target.userId,
      status: 0,
      contextToken: target.contextToken,
    }).catch(() => {});
  }

  async sendFailureToThread(threadId, text, fallbackTarget = null) {
    const linked = this.runtimeAdapter.getSessionStore().findBindingForThreadId(threadId);
    const target = normalizeReplyTarget(
      linked?.bindingKey ? this.resolveReplyTargetForBinding(linked.bindingKey) : null
    ) || normalizeReplyTarget(fallbackTarget);
    if (!target) {
      return;
    }
    await this.channelAdapter.sendText({
      userId: target.userId,
      text: normalizeText(text) || "❌ Execution failed",
      contextToken: target.contextToken,
    }).catch(() => {});
  }

  async sendApprovalPrompt({ bindingKey, approval }) {
    const target = this.resolveReplyTargetForBinding(bindingKey);
    if (!target) {
      console.warn(
        `[cyberboss] approval prompt skipped binding=${bindingKey} requestId=${approval?.requestId || ""} reason=no_reply_target`
      );
      return;
    }
    console.log(
      `[cyberboss] approval prompt sending binding=${bindingKey} user=${target.userId} requestId=${approval?.requestId || ""}`
    );
    await this.channelAdapter.sendTyping({
      userId: target.userId,
      status: 0,
      contextToken: target.contextToken,
    }).catch(() => {});
    await this.channelAdapter.sendText({
      userId: target.userId,
      text: buildApprovalPromptText(approval),
      contextToken: target.contextToken,
      preserveBlock: true,
    });
    console.log(
      `[cyberboss] approval prompt delivered binding=${bindingKey} user=${target.userId} requestId=${approval?.requestId || ""}`
    );
  }

  async restoreBoundThreadSubscriptions() {
    const sessionStore = this.runtimeAdapter.getSessionStore();
    const bindings = sessionStore.listBindings();
    const seenThreadIds = new Set();

    for (const binding of bindings) {
      const bindingKey = normalizeText(binding?.bindingKey);
      if (!bindingKey) {
        continue;
      }

      const target = this.resolveReplyTargetForBinding(bindingKey);
      if (target) {
        this.streamDelivery.setReplyTarget(bindingKey, target);
      }

      for (const workspaceRoot of sessionStore.listWorkspaceRoots(bindingKey)) {
        const normalizedWorkspaceRoot = normalizeCommandArgument(workspaceRoot);
        const normalizedThreadId = normalizeCommandArgument(
          sessionStore.getThreadIdForWorkspace(bindingKey, normalizedWorkspaceRoot)
        );
        if (!normalizedThreadId || seenThreadIds.has(normalizedThreadId)) {
          continue;
        }
        seenThreadIds.add(normalizedThreadId);
        await this.runtimeAdapter.resumeThread({
          threadId: normalizedThreadId,
          workspaceRoot: normalizedWorkspaceRoot,
        }).catch(() => {});
      }
    }
  }

  resolveReplyTargetForBinding(bindingKey) {
    const binding = this.runtimeAdapter.getSessionStore().getBinding(bindingKey) || null;
    const userId = normalizeCommandArgument(binding?.senderId);
    if (!userId) {
      return null;
    }
    const contextToken = this.channelAdapter.getKnownContextTokens()[userId] || "";
    if (!contextToken) {
      return null;
    }
    return {
      userId,
      contextToken,
      provider: "weixin",
    };
  }
}

// Instruction for the one agent turn that runs right before auto-compaction:
// persist durable conversational state to files so the compact summary is
// never the only copy (OpenClaw's pre-compaction flush pattern, D16).
function buildMemoryFlushSystemText(usedPercent) {
  return [
    `Context is ${usedPercent}% and will compact after this turn.`,
    "Persist only unrecorded durable state: objective/next/waiting/decisions in assistant-handoff.md; changed cross-thread state in active-context.md; changed goals or today's narrative via op summary.day when warranted.",
    "Do not duplicate existing records or start work. Then send one short Chinese line saying state is saved and no reply is needed.",
  ].join("\n");
}

function buildRunKey(threadId, turnId) {
  return `${normalizeCommandArgument(threadId)}:${normalizeCommandArgument(turnId)}`;
}

function normalizeReplyTarget(target) {
  if (!target?.userId || !target?.contextToken) {
    return null;
  }
  return {
    userId: String(target.userId).trim(),
    contextToken: String(target.contextToken).trim(),
    provider: normalizeText(target.provider),
  };
}

function recordZeroTokenEvent(timeManagerService, { kind = "", payload = {}, at = "" } = {}) {
  const store = timeManagerService?.store;
  const normalizedKind = normalizeText(kind);
  if (!store || !normalizedKind || typeof store.insertAgentEvent !== "function") return;
  const timestamp = normalizeIsoTime(at) || new Date().toISOString();
  try {
    const id = crypto.randomUUID();
    store.insertAgentEvent({
      id,
      kind: normalizedKind,
      cooldownKey: `record:${normalizedKind}:${id}`,
      payloadJson: JSON.stringify(payload && typeof payload === "object" ? payload : {}),
      triggeredAt: timestamp,
      createdAt: timestamp,
    });
    store.markAgentEventDelivered(id, timestamp);
  } catch (error) {
    console.error(`[cyberboss] zero-token event record failed kind=${normalizedKind}: ${formatErrorMessage(error)}`);
  }
}

function formatCompactNumber(value) {
  const normalized = Number(value);
  if (!Number.isFinite(normalized) || normalized <= 0) {
    return "0";
  }
  if (normalized >= 1_000_000) {
    return `${Math.round(normalized / 100_000) / 10}m`;
  }
  if (normalized >= 1_000) {
    return `${Math.round(normalized / 100) / 10}k`;
  }
  return String(Math.round(normalized));
}

function formatContextStatusLine({ runtimeName, context, claudeContextWindow, claudeMaxOutputTokens }) {
  if (runtimeName === "claudecode") {
    const configuredWindow = Number(claudeContextWindow);
    if (!Number.isFinite(configuredWindow) || configuredWindow <= 0) {
      return "📦 context: set CYBERBOSS_CLAUDE_CONTEXT_WINDOW";
    }
    const reservedOutputTokens = Math.max(0, Number(claudeMaxOutputTokens) || 0);
    const availableMessageWindow = configuredWindow - reservedOutputTokens;
    if (availableMessageWindow <= 0) {
      return "📦 context: reduce CLAUDE_CODE_MAX_OUTPUT_TOKENS";
    }
    if (!context || !Number.isFinite(Number(context.currentTokens))) {
      return "📦 context: unavailable";
    }
    const summary = formatContextUsage(Number(context.currentTokens), availableMessageWindow);
    if (reservedOutputTokens > 0) {
      return `📦 context: approx ${summary} | reserve ${formatCompactNumber(reservedOutputTokens)}`;
    }
    return `📦 context: approx ${summary}`;
  }
  if (!context) {
    return "📦 context: unavailable";
  }
  const currentTokens = Number(context.currentTokens);
  const contextWindow = Number(context.contextWindow);
  if (!Number.isFinite(currentTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return "📦 context: unavailable";
  }
  return `📦 context: ${formatContextUsage(currentTokens, contextWindow)}`;
}

function formatContextUsage(currentTokens, contextWindow) {
  const safeCurrent = Math.max(0, Number(currentTokens) || 0);
  const safeWindow = Math.max(1, Number(contextWindow) || 1);
  const clampedCurrent = Math.min(safeCurrent, safeWindow);
  const leftPercent = Math.max(0, Math.min(100, Math.round(((safeWindow - clampedCurrent) / safeWindow) * 100)));
  return `${formatCompactNumber(clampedCurrent)}/${formatCompactNumber(safeWindow)} | ${leftPercent}% left`;
}

function buildLocationMovementSystemText(event) {
  const fromLabel = normalizeSafePlace(event?.fromPlaceTag);
  const toLabel = normalizeSafePlace(event?.toPlaceTag);
  const movedAt = normalizeText(event?.movedAt) || new Date().toISOString();
  return [
    "System context: the user's coarse place label changed.",
    fromLabel ? `From: ${fromLabel}` : "",
    toLabel ? `To: ${toLabel}` : "",
    `Observed at: ${movedAt}.`,
  ].filter(Boolean).join("\n");
}

function buildLocationTriggerSystemText(trigger) {
  const match = normalizeText(trigger).toLowerCase().match(/^(arrive|leave|update)_([a-z][a-z0-9_-]{0,31})$/);
  if (!match) return "";
  const action = match[1];
  const place = normalizeSafePlace(match[2]);
  if (!place) return "";
  if (action === "arrive") return `User arrives at coarse place: ${place}.`;
  if (action === "leave") return `User leaves coarse place: ${place}.`;
  return `User reports coarse place: ${place}.`;
}

function normalizeSafePlace(value) {
  const normalized = normalizeText(value).toLowerCase();
  return /^[a-z][a-z0-9_-]{0,31}$/.test(normalized) ? normalized : "";
}
function createShutdownController(onStop) {
  let stopped = false;
  let stoppingPromise = null;

  const stop = async () => {
    if (stopped) {
      return stoppingPromise;
    }
    stopped = true;
    stoppingPromise = Promise.resolve().then(onStop);
    return stoppingPromise;
  };

  const handleSignal = () => {
    stop().finally(() => {
      process.exit(0);
    });
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  return {
    get stopped() {
      return stopped;
    },
    dispose() {
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
    },
  };
}

function assertWeixinUpdateResponse(response) {
  const ret = normalizeErrorCode(response?.ret);
  const errcode = normalizeErrorCode(response?.errcode);
  if ((ret !== 0 && ret !== null) || (errcode !== 0 && errcode !== null)) {
    const error = new Error(
      `weixin getUpdates ret=${ret ?? ""} errcode=${errcode ?? ""} errmsg=${normalizeText(response?.errmsg) || ""}`
    );
    error.ret = ret;
    error.errcode = errcode;
    throw error;
  }
}

function isSessionExpiredError(error) {
  const ret = normalizeErrorCode(error?.ret);
  const errcode = normalizeErrorCode(error?.errcode);
  const message = String(error?.message || "");
  return ret === SESSION_EXPIRED_ERRCODE
    || errcode === SESSION_EXPIRED_ERRCODE
    || message.includes("session expired")
    || message.includes("session invalidated")
    || /\b401\b/.test(message);
}

function normalizeErrorCode(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function formatErrorMessage(error) {
  const raw = error instanceof Error ? error.message : String(error || "unknown error");
  if (isSessionExpiredError(error)) {
    return "The WeChat session has expired. Run `npm run login` again.";
  }
  return raw;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { CyberbossApp };

function parseChannelCommand(text) {
  const normalized = typeof text === "string" ? text.trim() : "";
  if (!normalized.startsWith("/")) {
    return null;
  }
  const [rawName, ...rest] = normalized.slice(1).split(/\s+/);
  const name = normalizeCommandName(rawName);
  if (!name) {
    return null;
  }
  return {
    name,
    args: rest.join(" ").trim(),
  };
}

function normalizeCommandName(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:\//;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:\/$/;
const WINDOWS_UNC_PREFIX_RE = /^\/\/\?\//;

function normalizeWorkspacePath(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return "";
  }

  const fromFileUri = extractPathFromFileUri(normalized);
  const rawPath = fromFileUri || normalized;
  const withForwardSlashes = rawPath.replace(/\\/g, "/").replace(WINDOWS_UNC_PREFIX_RE, "");
  const normalizedDrivePrefix = /^\/[A-Za-z]:\//.test(withForwardSlashes)
    ? withForwardSlashes.slice(1)
    : withForwardSlashes;

  if (WINDOWS_DRIVE_ROOT_RE.test(normalizedDrivePrefix)) {
    return normalizedDrivePrefix;
  }
  if (WINDOWS_DRIVE_PATH_RE.test(normalizedDrivePrefix)) {
    return normalizedDrivePrefix.replace(/\/+$/g, "");
  }
  return normalizedDrivePrefix.replace(/\/+$/g, "");
}

function isAbsoluteWorkspacePath(value) {
  const normalized = normalizeWorkspacePath(value);
  if (!normalized) {
    return false;
  }
  if (WINDOWS_DRIVE_PATH_RE.test(normalized)) {
    return true;
  }
  return path.posix.isAbsolute(normalized);
}

function extractPathFromFileUri(value) {
  const input = String(value || "").trim();
  if (!/^file:\/\//i.test(input)) {
    return "";
  }

  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "file:") {
      return "";
    }
    const pathname = decodeURIComponent(parsed.pathname || "");
    const withHost = parsed.host && parsed.host !== "localhost"
      ? `//${parsed.host}${pathname}`
      : pathname;
    return withHost;
  } catch {
    return "";
  }
}

function isPathWithinAllowedDirectories(rawPath) {
  const resolved = path.resolve(rawPath);
  const normalized = resolved.replace(/\\/g, "/") + "/";
  const allowedDirs = [
    os.homedir(),
    process.cwd(),
    this?.config?.workspaceRoot,
  ]
    .filter(Boolean)
    .map((dir) => path.resolve(dir).replace(/\\/g, "/") + "/");
  return allowedDirs.some((prefix) => normalized.startsWith(prefix));
}

function normalizeCommandArgument(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeThreadId(value) {
  const normalized = normalizeCommandArgument(value);
  if (!normalized) {
    return "";
  }
  return normalized.replace(/\s+/g, "");
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeIsoTime(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    return "";
  }
  return new Date(parsed).toISOString();
}

function matchesBuiltInCommandPrefix(commandTokens) {
  const normalized = normalizeCommandTokensForMatching(commandTokens);
  if (!normalized.length) {
    return false;
  }

  if (normalized[0] === "view_image") {
    return true;
  }

   if (normalized[0] === "mcp_tool" && normalized[1] === "cyberboss_tools") {
    return true;
  }

  return false;
}

function normalizeCommandTokensForMatching(commandTokens) {
  return canonicalizeCommandTokens(commandTokens);
}

function buildApprovalPromptText(approval) {
  if (approval?.kind === "mcp_elicitation") {
    return buildElicitationApprovalPromptText(approval);
  }
  const reasonText = normalizeText(approval?.reason);
  const commandText = normalizeText(approval?.command);
  const toolName = extractToolNameFromReason(reasonText) || "";
  const commandLines = commandText ? commandText.split("\n") : [];
  const firstCommandLine = normalizeText(commandLines[0]);
  const restCommandLines = commandLines.slice(1);
  const shouldShowReason = reasonText && normalizeText(reasonText) !== normalizeText(`Tool: ${firstCommandLine}`);

  const out = [];
  out.push(`🔐 【Approval】${toolName || "Tool request"}`);

  if (shouldShowReason) {
    out.push(`📋 ${reasonText}`);
  }

  if (commandText) {
    if (firstCommandLine) {
      out.push(`⌨️ ${firstCommandLine}`);
    }
    if (restCommandLines.length) {
      out.push(restCommandLines.map((line) => `  ${line}`).join("\n"));
    }
  }

  if (!reasonText && !commandText) {
    out.push("❓ (unknown)");
  }

  out.push("━━━━━━━━━━━━━");
  out.push("💬 Reply with:");
  out.push("👉 /yes    allow once");
  out.push("👉 /always auto-allow");
  out.push("👉 /no     deny");

  return out.join("\n");
}

function extractToolNameFromReason(reason) {
  const normalized = normalizeText(reason);
  if (!normalized) return "";
  if (normalized.toLowerCase().startsWith("tool:")) {
    return normalized.slice(5).trim();
  }
  return normalized;
}

function buildApprovalPromptSignature(approval) {
  const reasonText = normalizeText(approval?.reason);
  const commandText = normalizeText(approval?.command);
  const commandTokens = Array.isArray(approval?.commandTokens)
    ? approval.commandTokens.map((token) => normalizeCommandArgument(token)).filter(Boolean)
    : [];
  return JSON.stringify({
    kind: normalizeText(approval?.kind),
    reason: reasonText,
    command: commandText,
    commandTokens,
    responseTemplate: approval?.responseTemplate || null,
  });
}

function buildApprovalResponsePayload(approval, commandName) {
  const requestId = approval?.requestId;
  if (requestId == null || String(requestId).trim() === "") {
    return null;
  }
  if (approval?.kind === "mcp_tool_call" || approval?.kind === "mcp_elicitation") {
    const responseByCommand = approval?.responseTemplate?.responseByCommand;
    const result = responseByCommand && typeof responseByCommand === "object"
      ? responseByCommand[commandName]
      : null;
    if (!result || typeof result !== "object") {
      return null;
    }
    return { requestId, result };
  }
  const decision = commandName === "no" ? "decline" : "accept";
  return { requestId, decision };
}

function buildApprovalResponseText(approval, commandName, approvalResponse) {
  if (approval?.kind === "mcp_tool_call" || approval?.kind === "mcp_elicitation") {
    if (commandName === "yes") {
      return "✅ This request has been approved.";
    }
    return "❌ This request has been cancelled.";
  }
  return commandName === "always"
    ? "💡 Auto-approve enabled for this command prefix in the current workspace."
    : (commandName === "yes" ? "✅ This request has been approved." : "❌ This request has been denied.");
}

function buildElicitationApprovalPromptText(approval) {
  const elicitation = approval?.elicitation || {};
  const messageText = normalizeText(elicitation?.message);
  const commandText = normalizeText(approval?.command);
  const approvalKind = normalizeText(elicitation?.approvalKind);
  const out = [];
  out.push(`🔐 【Approval】${normalizeText(approval?.reason) || "MCP request"}`);
  if (messageText) {
    out.push(`📋 ${messageText.split("\n")[0]}`);
  }
  if (commandText) {
    const commandLines = commandText.split("\n").map((line) => normalizeText(line)).filter(Boolean);
    if (commandLines.length) {
      out.push(`⌨️ ${commandLines[0]}`);
      if (commandLines.length > 1) {
        out.push(commandLines.slice(1).map((line) => `  ${line}`).join("\n"));
      }
    }
  }

  const toolDescription = normalizeText(elicitation?.toolDescription);
  if (toolDescription && approvalKind === "mcp_tool_call") {
    out.push("━━━━━━━━━━━━━");
    out.push(`🧾 ${toolDescription}`);
  }

  const supportedCommands = new Set(
    Array.isArray(approval?.responseTemplate?.supportedCommands)
      ? approval.responseTemplate.supportedCommands
      : []
  );
  out.push("━━━━━━━━━━━━━");
  out.push("💬 Reply with:");
  if (supportedCommands.has("yes")) {
    out.push("👉 /yes    allow once");
  }
  if (supportedCommands.has("no")) {
    out.push("👉 /no     cancel this request");
  }
  if (!supportedCommands.size) {
    out.push("⚠️ This Codex MCP request cannot be answered from the current chat.");
  }

  return out.join("\n");
}

function buildReminderSystemTrigger(reminder, config = {}) {
  const reminderText = String(reminder?.text || "").trim();
  const userName = String(config?.userName || "").trim() || "the user";
  return `Due reminder for ${userName}: ${reminderText}`;
}

function buildScopeKey(bindingKey, workspaceRoot) {
  const normalizedBindingKey = normalizeText(bindingKey);
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  if (!normalizedBindingKey || !normalizedWorkspaceRoot) {
    return "";
  }
  return `${normalizedBindingKey}::${normalizedWorkspaceRoot}`;
}

function isAutoApprovedStateDirOperation(approval, config = {}) {
  const stateDir = normalizeText(config?.stateDir);
  if (!stateDir) {
    return false;
  }

  const filePaths = extractApprovalFilePaths(approval);
  if (!filePaths.length) {
    return false;
  }

  return filePaths.every((filePath) => isPathWithinRoot(filePath, stateDir));
}

function sortInboundUpdateMessages(messages) {
  return Array.isArray(messages)
    ? messages.slice().sort(compareRawInboundUpdateMessages)
    : [];
}

function minPositiveTime(...values) {
  const valid = values.map(Number).filter((value) => Number.isFinite(value) && value > 0);
  return valid.length ? Math.min(...valid) : 0;
}

function outboundRetryDelayMs(attempt) {
  const delays = [5_000, 15_000, 30_000, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];
  const index = Math.max(0, Math.min(delays.length - 1, Math.floor(Number(attempt) || 1) - 1));
  return delays[index];
}

function compareRawInboundUpdateMessages(left, right) {
  const leftTime = resolveRawInboundMessageTimeMs(left);
  const rightTime = resolveRawInboundMessageTimeMs(right);
  if (leftTime !== rightTime) {
    return leftTime - rightTime;
  }

  const leftMessageId = parseMessageIdForOrdering(left?.message_id);
  const rightMessageId = parseMessageIdForOrdering(right?.message_id);
  if (leftMessageId !== rightMessageId) {
    return leftMessageId - rightMessageId;
  }

  const leftSeq = parseNumericOrderValue(left?.seq);
  const rightSeq = parseNumericOrderValue(right?.seq);
  if (leftSeq !== rightSeq) {
    return leftSeq - rightSeq;
  }

  return String(left?.client_id || "").localeCompare(String(right?.client_id || ""));
}

function resolveRawInboundMessageTimeMs(message) {
  const createdAtMs = parseNumericOrderValue(message?.create_time_ms);
  if (createdAtMs > 0) {
    return createdAtMs;
  }
  const createdAtSeconds = parseNumericOrderValue(message?.create_time);
  return createdAtSeconds > 0 ? createdAtSeconds * 1000 : 0;
}

function comparePendingInboundMessages(left, right) {
  const leftTime = Date.parse(String(left?.receivedAt || "")) || 0;
  const rightTime = Date.parse(String(right?.receivedAt || "")) || 0;
  if (leftTime !== rightTime) {
    return leftTime - rightTime;
  }

  const leftMessageId = parseMessageIdForOrdering(left?.messageId);
  const rightMessageId = parseMessageIdForOrdering(right?.messageId);
  if (leftMessageId !== rightMessageId) {
    return leftMessageId - rightMessageId;
  }

  return String(left?.text || "").localeCompare(String(right?.text || ""));
}

function parseMessageIdForOrdering(value) {
  const numeric = parseNumericOrderValue(value);
  return numeric > 0 ? numeric : Number.MAX_SAFE_INTEGER;
}

function parseNumericOrderValue(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

const DEFERRED_REPLY_NOTICE = "由于微信 context_token 的限制，上轮对话里有一部分内容当时没能送达；这次用户再次发来消息、context_token 刷新后，先把遗留内容补上。如果这种情况反复出现，可发送 /chunk <数字>（例如 /chunk 50）调大最小合并字符数，减少消息分片。";
const DEFERRED_PLAIN_REPLY_HEADER = "===== 上轮对话遗留内容 =====";
const DEFERRED_SYSTEM_REPLY_HEADER = "===== 期间模型主动联系 =====";

function formatDeferredSystemReplyText(text) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return DEFERRED_REPLY_NOTICE;
  }
  if (normalized.startsWith(DEFERRED_REPLY_NOTICE)) {
    return normalized;
  }
  return `${DEFERRED_REPLY_NOTICE}\n\n${normalized}`;
}

function formatDeferredSystemReplyBatch(replies) {
  const grouped = groupDeferredReplies(replies);
  if (!grouped.plain.length && !grouped.system.length) {
    return DEFERRED_REPLY_NOTICE;
  }
  const parts = [
    DEFERRED_REPLY_NOTICE,
  ];
  if (grouped.plain.length) {
    parts.push("", DEFERRED_PLAIN_REPLY_HEADER, grouped.plain.join("\n\n"));
  }
  if (grouped.system.length) {
    parts.push("", DEFERRED_SYSTEM_REPLY_HEADER, grouped.system.join("\n\n"));
  }
  return parts.join("\n");
}

function groupDeferredReplies(replies) {
  const grouped = { plain: [], system: [] };
  for (const reply of Array.isArray(replies) ? replies : []) {
    const normalizedText = String(reply?.text || "").trim();
    if (!normalizedText) {
      continue;
    }
    if (reply?.kind === "system_reply") {
      grouped.system.push(normalizedText);
      continue;
    }
    grouped.plain.push(normalizedText);
  }
  return grouped;
}

function formatWechatLocalTime(receivedAt) {
  const value = typeof receivedAt === "string" ? receivedAt.trim() : "";
  if (!value) {
    return "";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: getLocalTimeZone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(parsed).replace(/\//g, "-");
}

function getLocalTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
}

function stringifyRpcId(value) {
  if (value == null) {
    return "";
  }
  return String(value).trim();
}

function hasRpcId(value) {
  return stringifyRpcId(value) !== "";
}

const AUTOMATIC_SYSTEM_CONTEXT_ROUTES = Object.freeze({
  "plan.read": "cyberboss_planning_snapshot",
  "stats.day": "cyberboss_time_stats_day",
});

function parseAutomaticContextRequest(text) {
  const match = String(text || "").match(/^AUTO-CONTEXT:\s*([a-z.]+)(?:\s+(\{.*\}))?\s*$/mu);
  if (!match) return null;
  const op = match[1];
  const tool = AUTOMATIC_SYSTEM_CONTEXT_ROUTES[op];
  if (!tool) return null;
  let args = {};
  if (match[2]) {
    try {
      const parsed = JSON.parse(match[2]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
    } catch {
      return null;
    }
  }
  return { op, tool, args };
}
