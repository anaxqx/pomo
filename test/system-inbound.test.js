const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { CyberbossApp } = require("../src/core/app");
const { detectWeatherIntent } = require("../src/core/inbound-turn");

function createRecordedEventService(records) {
  return {
    store: {
      insertAgentEvent(event) { records.push({ ...event }); },
      markAgentEventDelivered(id, deliveredAt) {
        const event = records.find((item) => item.id === id);
        if (event) event.deliveredAt = deliveredAt;
      },
    },
  };
}

test("near-term departure and sleep phrases receive bounded weather intent", () => {
  assert.equal(detectWeatherIntent("我一会儿出门"), "departure");
  assert.equal(detectWeatherIntent("我要睡觉了，晚上会不会下雨？"), "sleep");
  assert.equal(detectWeatherIntent("明天要出门"), "");
  assert.equal(detectWeatherIntent("我今天不出门"), "");
});

test("old threads receive a privacy-filtered weather context without an MCP tool call", async () => {
  let calls = 0;
  const runtimeTurn = await CyberbossApp.prototype.buildRuntimeTurn.call({
    config: { timeZone: "America/New_York" },
    runtimeAdapter: {
      getTurnCapabilities() {
        return { nativeImageInput: false };
      },
    },
    projectServices: {
      weather: {
        async getOutlook({ mode }) {
          calls += 1;
          return {
            city: "Example City",
            mode,
            horizonHours: 8,
            current: { condition: "partly_cloudy", temperatureF: 83 },
            nextEightHours: { maxRainChancePercent: 16 },
            advice: { closeWindows: false, bringUmbrella: false, useSunProtection: false },
            latitude: 11.125,
            longitude: 22.375,
          };
        },
      },
    },
  }, {
    prepared: {
      provider: "telegram",
      originalText: "我一会儿出门",
      text: "我一会儿出门",
      attachments: [],
      attachmentFailures: [],
      receivedAt: "2026-08-06T20:00:00-04:00",
    },
    model: "",
  });

  assert.equal(calls, 1);
  assert.match(runtimeTurn.text, /SYSTEM WEATHER CONTEXT/);
  assert.match(runtimeTurn.text, /"city":"Example City"/);
  assert.match(runtimeTurn.text, /"maxRainChancePercent":16/);
  assert.match(runtimeTurn.text, /Do not call a weather tool or web search/);
  assert.doesNotMatch(runtimeTurn.text, /latitude|longitude|11\.125|22\.375/);
});

test("system messages bypass normal inbound wrapping", async () => {
  const prepared = await CyberbossApp.prototype.prepareIncomingMessageForRuntime.call({}, {
    provider: "system",
    text: "SYSTEM ACTION MODE\n\nTrigger:\n测试 system send 命令",
    attachments: [],
  }, "/tmp");

  assert.deepEqual(prepared, {
    provider: "system",
    text: "SYSTEM ACTION MODE\n\nTrigger:\n测试 system send 命令",
    originalText: "SYSTEM ACTION MODE\n\nTrigger:\n测试 system send 命令",
    attachments: [],
    attachmentFailures: [],
  });
});

test("planning system actions receive a deterministic planning snapshot before the model turn", async () => {
  const calls = [];
  const runtimeTurn = await CyberbossApp.prototype.buildRuntimeTurn.call({
    runtimeAdapter: { describe: () => ({ id: "codex" }) },
    projectToolHost: {
      async invokeTool(tool, args, context) {
        calls.push({ tool, args, context });
        return { data: { tasks: [{ id: "task-1", title: "Read paper" }], days: [] } };
      },
    },
  }, {
    prepared: {
      provider: "system",
      senderId: "user-1",
      accountId: "account-1",
      text: "SYSTEM ACTION MODE\n\nTrigger:\nUSER-INVITED ACTION\nAUTO-CONTEXT: plan.read",
    },
    bindingKey: "binding-1",
    workspaceRoot: "/workspace",
  });

  assert.deepEqual(calls, [{
    tool: "cyberboss_planning_snapshot",
    args: {},
    context: {
      workspaceRoot: "/workspace",
      bindingKey: "binding-1",
      runtimeId: "codex",
      accountId: "account-1",
      senderId: "user-1",
    },
  }]);
  assert.match(runtimeTurn.text, /SYSTEM STATE SNAPSHOT/);
  assert.match(runtimeTurn.text, /Read paper/);
  assert.match(runtimeTurn.text, /Do not call the corresponding read operation again/);
});

test("day-end system actions receive the requested date summary automatically", async () => {
  const calls = [];
  const runtimeTurn = await CyberbossApp.prototype.buildRuntimeTurn.call({
    projectToolHost: {
      async invokeTool(tool, args) {
        calls.push({ tool, args });
        return { data: { date: args.date, focusMinutes: 75, narrative: "" } };
      },
    },
  }, {
    prepared: {
      provider: "system",
      text: "SYSTEM ACTION MODE\n\nTrigger:\nTime manager event: event:day_ended\nAUTO-CONTEXT: stats.day {\"date\":\"2026-08-06\"}",
    },
  });

  assert.deepEqual(calls, [{
    tool: "cyberboss_time_stats_day",
    args: { date: "2026-08-06" },
  }]);
  assert.match(runtimeTurn.text, /"focusMinutes":75/);
});

test("image attachments stay as inbound drafts before runtime turn assembly", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-inbound-test-"));
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? "image/jpeg" : "";
      },
    },
    async arrayBuffer() {
      return Buffer.from("fake-jpeg-bytes");
    },
  });

  try {
    const prepared = await CyberbossApp.prototype.prepareIncomingMessageForRuntime.call({
      config: {
        stateDir,
        weixinCdnBaseUrl: "https://cdn.example.com",
        userName: "User",
      },
      runtimeAdapter: {
        describe() {
          return { id: "codex" };
        },
      },
      channelAdapter: {
        async sendText() {},
      },
    }, {
      provider: "weixin",
      text: "",
      senderId: "user-1",
      contextToken: "ctx-1",
      attachments: [{
        kind: "image",
        fileName: "photo.jpg",
        directUrls: ["https://example.com/photo.jpg"],
        mediaRef: { encryptType: 0 },
      }],
      receivedAt: "2026-04-17T10:00:00.000Z",
    }, "/workspace");

    assert.equal(prepared.text, "");
    assert.equal(prepared.originalText, "");
    assert.equal(prepared.attachments[0].contentType, "image/jpeg");
    assert.equal(prepared.attachments[0].isImage, true);

    const runtimeTurn = await CyberbossApp.prototype.buildRuntimeTurn.call({
      config: {
        userName: "User",
      },
      runtimeAdapter: {
        getTurnCapabilities() {
          return { nativeImageInput: false };
        },
      },
    }, { prepared, model: "" });
    assert.match(runtimeTurn.text, /Saved attachments:/i);
    assert.match(runtimeTurn.text, /vision caption provider is not configured/i);
    assert.match(runtimeTurn.text, /cyberboss_sticker_save_from_inbox/i);
    assert.match(runtimeTurn.text, /`items` array/i);
    assert.match(runtimeTurn.text, /cyberboss_sticker_tags/i);
    assert.match(runtimeTurn.text, /short new tag/i);
    assert.match(runtimeTurn.text, /Do not describe save steps/i);
    assert.doesNotMatch(runtimeTurn.text, /view_image/i);
    assert.doesNotMatch(runtimeTurn.text, /Read every image first/i);
  } finally {
    global.fetch = originalFetch;
  }
});

test("image prompt assembly is runtime-neutral for claudecode drafts", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-inbound-test-"));
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? "image/jpeg" : "";
      },
    },
    async arrayBuffer() {
      return Buffer.from("fake-jpeg-bytes");
    },
  });

  try {
    const prepared = await CyberbossApp.prototype.prepareIncomingMessageForRuntime.call({
      config: {
        stateDir,
        weixinCdnBaseUrl: "https://cdn.example.com",
        userName: "User",
      },
      runtimeAdapter: {
        describe() {
          return { id: "claudecode" };
        },
      },
      channelAdapter: {
        async sendText() {},
      },
    }, {
      provider: "weixin",
      text: "",
      senderId: "user-1",
      contextToken: "ctx-1",
      attachments: [{
        kind: "image",
        fileName: "photo.jpg",
        directUrls: ["https://example.com/photo.jpg"],
        mediaRef: { encryptType: 0 },
      }],
      receivedAt: "2026-04-17T10:00:00.000Z",
    }, "/workspace");

    const runtimeTurn = await CyberbossApp.prototype.buildRuntimeTurn.call({
      config: {
        userName: "User",
      },
      runtimeAdapter: {
        getTurnCapabilities() {
          return { nativeImageInput: false };
        },
      },
    }, { prepared, model: "" });

    assert.match(runtimeTurn.text, /Saved attachments:/i);
    assert.match(runtimeTurn.text, /cyberboss_sticker_save_from_inbox/i);
    assert.match(runtimeTurn.text, /`items` array/i);
    assert.match(runtimeTurn.text, /cyberboss_sticker_tags/i);
    assert.match(runtimeTurn.text, /short new tag/i);
    assert.match(runtimeTurn.text, /Do not describe save steps/i);
    assert.doesNotMatch(runtimeTurn.text, /Read every image first/i);
    assert.doesNotMatch(runtimeTurn.text, /view_image/i);
    assert.equal(prepared.attachments[0].contentType, "image/jpeg");
    assert.equal(prepared.attachments[0].isImage, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test("text-only runtimes receive vision API captions as visual context", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-vision-test-"));
  const imagePath = path.join(stateDir, "photo.jpg");
  fs.writeFileSync(imagePath, Buffer.from("fake-jpeg-bytes"));
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    assert.equal(String(url), "https://dashscope.example.com/compatible-mode/v1/chat/completions");
    const body = JSON.parse(options.body);
    assert.equal(body.model, "qwen-vl-demo");
    assert.equal(body.messages[0].content[1].type, "image_url");
    assert.match(body.messages[0].content[1].image_url.url, /^data:image\/jpeg;base64,/);
    return {
      ok: true,
      async text() {
        return JSON.stringify({
          choices: [{
            message: {
              content: "一杯带拉花的咖啡放在桌上。",
            },
          }],
        });
      },
    };
  };

  try {
    const runtimeTurn = await CyberbossApp.prototype.buildRuntimeTurn.call({
      config: {
        visionMode: "auto",
        visionProvider: "openai-compatible",
        visionApiBaseUrl: "https://dashscope.example.com/compatible-mode/v1",
        visionModel: "qwen-vl-demo",
      },
      runtimeAdapter: {
        getTurnCapabilities() {
          return { nativeImageInput: false };
        },
      },
    }, {
      prepared: {
        provider: "weixin",
        originalText: "",
        text: "",
        attachments: [{
          kind: "image",
          contentType: "image/jpeg",
          isImage: true,
          absolutePath: imagePath,
        }],
        attachmentFailures: [],
        receivedAt: "2026-04-17T10:00:00.000Z",
      },
      model: "deepseek-chat",
    });

    assert.match(runtimeTurn.text, /Visual context from attachments:/i);
    assert.match(runtimeTurn.text, /一杯带拉花的咖啡/);
    assert.match(runtimeTurn.text, /cyberboss_sticker_save_from_inbox/i);
    assert.deepEqual(runtimeTurn.attachments, []);
    assert.equal(runtimeTurn.visionContext.route, "caption");
  } finally {
    global.fetch = originalFetch;
  }
});

test("native image-capable runtimes receive attachments without caption fallback", async () => {
  const attachment = {
    kind: "image",
    contentType: "image/jpeg",
    isImage: true,
    absolutePath: "/tmp/native.jpg",
  };
  const runtimeTurn = await CyberbossApp.prototype.buildRuntimeTurn.call({
    config: {
      visionMode: "auto",
    },
    runtimeAdapter: {
      getTurnCapabilities() {
        return { nativeImageInput: true };
      },
    },
  }, {
    prepared: {
      provider: "weixin",
      originalText: "看看这个",
      text: "看看这个",
      attachments: [attachment],
      attachmentFailures: [],
      receivedAt: "2026-04-17T10:00:00.000Z",
    },
    model: "vision-model",
  });

  assert.match(runtimeTurn.text, /Saved attachments:/i);
  assert.doesNotMatch(runtimeTurn.text, /Visual context from attachments:/i);
  assert.deepEqual(runtimeTurn.attachments, [attachment]);
  assert.equal(runtimeTurn.visionContext.route, "native");
});

test("image-only inbound turns enter the dedicated debounce queue", async () => {
  const queued = [];
  let routed = 0;
  await CyberbossApp.prototype.handlePreparedMessage.call({
    runtimeAdapter: {
      getSessionStore() {
        return {
          buildBindingKey() {
            return "binding-1";
          },
        };
      },
    },
    streamDelivery: {
      setReplyTarget() {},
    },
    resolveWorkspaceRoot() {
      return "/workspace";
    },
    async prepareIncomingMessageForRuntime() {
      return {
        workspaceId: "default",
        accountId: "wx-account",
        senderId: "user-1",
        contextToken: "ctx-1",
        provider: "weixin",
        originalText: "",
        text: "image prompt",
        attachments: [{
          kind: "image",
          contentType: "image/jpeg",
          isImage: true,
          absolutePath: "/tmp/a.jpg",
        }],
        attachmentFailures: [],
        receivedAt: "2026-04-30T10:00:00.000Z",
      };
    },
    isTurnDispatchBlocked() {
      return false;
    },
    enqueuePendingImageInbound(payload) {
      queued.push(payload);
    },
    async routePreparedInbound() {
      routed += 1;
    },
  }, {
    workspaceId: "default",
    accountId: "wx-account",
    senderId: "user-1",
    contextToken: "ctx-1",
    text: "",
    attachments: [],
  }, {
    allowCommands: false,
  });

  assert.equal(queued.length, 1);
  assert.equal(routed, 0);
});

test("debounced image batches merge with a trailing text message into one prepared turn", async () => {
  const scopeKey = "binding-1::/workspace";
  let routed = null;
  const app = {
    config: {
      userName: "User",
    },
    pendingImageInboundByScope: new Map([[scopeKey, {
      bindingKey: "binding-1",
      workspaceRoot: "/workspace",
      messages: [{
        senderId: "user-1",
        accountId: "wx-account",
        workspaceId: "default",
        provider: "weixin",
        contextToken: "ctx-1",
        originalText: "",
        text: "image prompt 1",
        attachments: [{
          kind: "image",
          contentType: "image/jpeg",
          isImage: true,
          absolutePath: "/tmp/a.jpg",
        }],
        attachmentFailures: [],
        receivedAt: "2026-04-30T10:00:00.000Z",
      }, {
        senderId: "user-1",
        accountId: "wx-account",
        workspaceId: "default",
        provider: "weixin",
        contextToken: "ctx-1",
        originalText: "",
        text: "image prompt 2",
        attachments: [{
          kind: "image",
          contentType: "image/png",
          isImage: true,
          absolutePath: "/tmp/b.png",
        }],
        attachmentFailures: [],
        receivedAt: "2026-04-30T10:00:01.000Z",
      }],
      timer: null,
    }]]),
    runtimeAdapter: {
      describe() {
        return { id: "codex" };
      },
    },
    clearPendingImageInboundTimer: CyberbossApp.prototype.clearPendingImageInboundTimer,
    async routePreparedInbound({ prepared }) {
      routed = prepared;
      return true;
    },
  };

  await CyberbossApp.prototype.flushPendingImageInboundBatch.call(app, {
    bindingKey: "binding-1",
    workspaceRoot: "/workspace",
    trailingPrepared: {
      senderId: "user-1",
      accountId: "wx-account",
      workspaceId: "default",
      provider: "weixin",
      contextToken: "ctx-2",
      originalText: "这是补充文字",
      text: "text prompt",
      attachments: [],
      attachmentFailures: [],
      receivedAt: "2026-04-30T10:00:02.000Z",
    },
  });

  assert.ok(routed);
  assert.equal(routed.attachments.length, 2);
  assert.equal(routed.contextToken, "ctx-2");
  assert.match(routed.originalText, /这是补充文字/);
  assert.match(routed.text, /这是补充文字/);
  assert.doesNotMatch(routed.text, /Saved attachments:/i);
  assert.doesNotMatch(routed.text, /Read every image first/i);
});

test("debounced image batches still hand off to the normal pending buffer when the runtime is blocked", async () => {
  const scopeKey = "binding-1::/workspace";
  const buffered = [];
  const app = {
    pendingImageInboundByScope: new Map([[scopeKey, {
      bindingKey: "binding-1",
      workspaceRoot: "/workspace",
      messages: [{
        senderId: "user-1",
        accountId: "wx-account",
        workspaceId: "default",
        provider: "weixin",
        contextToken: "ctx-1",
        originalText: "",
        text: "image prompt",
        attachments: [{
          kind: "image",
          contentType: "image/jpeg",
          isImage: true,
          absolutePath: "/tmp/a.jpg",
        }],
        attachmentFailures: [],
        receivedAt: "2026-04-30T10:00:00.000Z",
      }],
      timer: null,
    }]]),
    config: {
      userName: "User",
    },
    runtimeAdapter: {
      describe() {
        return { id: "codex" };
      },
    },
    isTurnDispatchBlocked() {
      return true;
    },
    bufferPendingInboundMessage(payload) {
      buffered.push(payload);
    },
    async dispatchPreparedTurn() {
      throw new Error("should not dispatch while blocked");
    },
    clearPendingImageInboundTimer: CyberbossApp.prototype.clearPendingImageInboundTimer,
    routePreparedInbound: CyberbossApp.prototype.routePreparedInbound,
  };

  await CyberbossApp.prototype.flushPendingImageInboundBatch.call(app, {
    bindingKey: "binding-1",
    workspaceRoot: "/workspace",
  });

  assert.equal(buffered.length, 1);
  assert.equal(buffered[0].prepared.attachments.length, 1);
});

test("pending image-only inbox messages merge into one clean inbound draft", () => {
  const merged = CyberbossApp.prototype.mergePendingInboundDraft.call({
    config: {
      userName: "User",
    },
    runtimeAdapter: {
      describe() {
        return { id: "codex" };
      },
    },
  }, {
    bindingKey: "binding-1",
    workspaceRoot: "/workspace",
    messages: [{
      senderId: "user-1",
      accountId: "wx-account",
      workspaceId: "default",
      provider: "weixin",
      contextToken: "ctx-1",
      originalText: "",
      text: "old image prompt 1",
      attachments: [{
        kind: "image",
        contentType: "image/jpeg",
        isImage: true,
        absolutePath: "/tmp/a.jpg",
      }],
      attachmentFailures: [],
      receivedAt: "2026-04-30T10:00:00.000Z",
    }, {
      senderId: "user-1",
      accountId: "wx-account",
      workspaceId: "default",
      provider: "weixin",
      contextToken: "ctx-1",
      originalText: "",
      text: "old image prompt 2",
      attachments: [{
        kind: "image",
        contentType: "image/png",
        isImage: true,
        absolutePath: "/tmp/b.png",
      }],
      attachmentFailures: [],
      receivedAt: "2026-04-30T10:00:01.000Z",
    }],
  });

  assert.equal(merged.prepared.attachments.length, 2);
  assert.equal(merged.remainingMessages.length, 0);
  assert.equal(merged.prepared.text, "");
  assert.doesNotMatch(merged.prepared.text, /Saved attachments:/i);
  assert.doesNotMatch(merged.prepared.text, /Read every image first/i);
});

test("pending image-only inbox messages are split into batches of 10 attachments", () => {
  const merged = CyberbossApp.prototype.mergePendingInboundDraft.call({
    config: {
      userName: "User",
    },
    runtimeAdapter: {
      describe() {
        return { id: "codex" };
      },
    },
  }, {
    bindingKey: "binding-1",
    workspaceRoot: "/workspace",
    messages: [{
      senderId: "user-1",
      accountId: "wx-account",
      workspaceId: "default",
      provider: "weixin",
      contextToken: "ctx-1",
      originalText: "",
      text: "old image prompt",
      attachments: Array.from({ length: 12 }, (_, index) => ({
        kind: "image",
        contentType: "image/jpeg",
        isImage: true,
        absolutePath: `/tmp/${index + 1}.jpg`,
      })),
      attachmentFailures: [],
      receivedAt: "2026-04-30T10:00:00.000Z",
    }],
  });

  assert.equal(merged.prepared.attachments.length, 10);
  assert.equal(merged.remainingMessages.length, 1);
  assert.equal(merged.remainingMessages[0].attachments.length, 2);
});

test("location arrive_home trigger enqueues a system action message", () => {
  const queued = [];
  CyberbossApp.prototype.handleLocationAccepted.call({
    activeAccountId: "wx-account",
    config: {
      locationWakeAgent: true,
      allowedUserIds: ["user-1"],
      workspaceRoot: "/workspace",
      workspaceId: "default",
    },
    runtimeAdapter: {
      getSessionStore() {
        return {};
      },
    },
    systemMessageQueue: {
      enqueue(message) {
        queued.push(message);
        return message;
      },
    },
  }, {
    appended: {
      point: {
        id: "point-1",
        trigger: "arrive_home",
        timestamp: "2026-04-18T16:00:00.000Z",
        receivedAt: "2026-04-18T16:00:01.000Z",
      },
      movementEvent: null,
    },
  });

  assert.equal(queued.length, 1);
  assert.equal(queued[0].id, "location-trigger:point-1");
  assert.equal(queued[0].senderId, "user-1");
  assert.equal(queued[0].workspaceRoot, "/workspace");
  assert.equal(queued[0].text, "User arrives at coarse place: home.");
});

test("location leave_home trigger and major move wake the agent only once", () => {
  const queued = [];
  CyberbossApp.prototype.handleLocationAccepted.call({
    activeAccountId: "wx-account",
    config: {
      locationWakeAgent: true,
      allowedUserIds: ["user-1"],
      workspaceRoot: "/workspace",
      workspaceId: "default",
    },
    runtimeAdapter: {
      getSessionStore() {
        return {};
      },
    },
    systemMessageQueue: {
      enqueue(message) {
        queued.push(message);
        return message;
      },
    },
  }, {
    appended: {
      point: {
        id: "point-2",
        trigger: "leave_home",
        timestamp: "2026-04-18T17:00:00.000Z",
        receivedAt: "2026-04-18T17:00:02.000Z",
      },
      movementEvent: {
        id: "move-1",
        fromPlaceTag: "home",
        toPlaceTag: "work",
        movedAt: "2026-04-18T17:20:00.000Z",
      },
    },
  });

  assert.equal(queued.length, 1);
  assert.equal(queued[0].id, "location-trigger:point-2");
  assert.equal(queued[0].text, "User leaves coarse place: home.");
  assert.doesNotMatch(queued[0].text, /distance|latitude|longitude|centerLat|centerLng/i);
});

test("semantic location updates stay silent by default to save agent tokens", () => {
  const queued = [];
  const recorded = [];
  CyberbossApp.prototype.handleLocationAccepted.call({
    activeAccountId: "account",
    config: { locationWakeAgent: false },
    projectServices: { timeManager: createRecordedEventService(recorded) },
    systemMessageQueue: { enqueue(message) { queued.push(message); } },
  }, {
    appended: {
      point: { id: "point", trigger: "arrive_home" },
      movementEvent: { id: "move", fromPlaceTag: "transit", toPlaceTag: "home" },
    },
  });
  assert.deepEqual(queued, []);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].kind, "phone:semantic_location");
  assert.equal(JSON.parse(recorded[0].payloadJson).toPlaceTag, "home");
  assert.ok(recorded[0].deliveredAt);
});

test("weather risk notification bypasses the agent and sends fixed text directly", async () => {
  const sent = [];
  const recorded = [];
  await CyberbossApp.prototype.handleWeatherRiskAccepted.call({
    activeAccountId: "account",
    config: { allowedUserIds: ["user-1"], workspaceId: "default", workspaceRoot: "/workspace" },
    projectServices: { timeManager: createRecordedEventService(recorded) },
    runtimeAdapter: { getSessionStore() { return {}; } },
    channelAdapter: {
      getKnownContextTokens() { return { "user-1": "ctx" }; },
      async sendText(payload) { sent.push(payload); },
    },
  }, { notification: {
    notificationText: "🌦️ 今晚可能下雨，睡前记得关窗。",
    acceptedRisks: ["overnight_rain"],
    notifyRisks: ["overnight_rain"],
    acceptedAt: "2026-04-18T22:00:00.000Z",
  } });
  assert.deepEqual(sent, [{ userId: "user-1", text: "🌦️ 今晚可能下雨，睡前记得关窗。", contextToken: "ctx" }]);
  assert.equal(recorded[0].kind, "phone:weather_risk");
  assert.deepEqual(JSON.parse(recorded[0].payloadJson).notifiedRisks, ["overnight_rain"]);
  assert.ok(recorded[0].deliveredAt);
});

test("habit completion bypasses the agent and sends the fixed streak acknowledgement", async () => {
  const sent = [];
  const recorded = [];
  await CyberbossApp.prototype.handleHabitEventAccepted.call({
    activeAccountId: "account",
    config: { allowedUserIds: ["user-1"], workspaceId: "default", workspaceRoot: "/workspace" },
    projectServices: { timeManager: createRecordedEventService(recorded) },
    runtimeAdapter: { getSessionStore() { return {}; } },
    channelAdapter: {
      getKnownContextTokens() { return { "user-1": "ctx" }; },
      async sendText(payload) { sent.push(payload); },
    },
  }, { event: {
    notificationText: "✅ 读书已打卡 · 🔥 3 天",
    acceptedEvent: "reading_done",
    habit: "读书",
    date: "2026-04-18",
    streak: 3,
    acceptedAt: "2026-04-18T20:00:00.000Z",
  } });
  assert.deepEqual(sent, [{ userId: "user-1", text: "✅ 读书已打卡 · 🔥 3 天", contextToken: "ctx" }]);
  assert.equal(recorded[0].kind, "phone:habit_completion");
  assert.equal(JSON.parse(recorded[0].payloadJson).streak, 3);
  assert.ok(recorded[0].deliveredAt);
});
