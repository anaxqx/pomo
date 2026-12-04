const test = require("node:test");
const assert = require("node:assert/strict");

const { CyberbossApp } = require("../src/core/app");
const { mapCodexMessageToRuntimeEvent } = require("../src/adapters/runtime/codex/events");
const { buildCodexMcpConfigArgs } = require("../src/adapters/runtime/codex/mcp-config");

test("codex MCP config auto-approves cyberboss tools", () => {
  const args = buildCodexMcpConfigArgs({
    name: "cyberboss_tools",
    command: "/usr/bin/node",
    args: ["/workspace/bin/cyberboss.js", "tool-mcp-server"],
  });

  assert.deepEqual(args.slice(0, 4), [
    "-c",
    "mcp_servers.cyberboss_tools.command=\"/usr/bin/node\"",
    "-c",
    "mcp_servers.cyberboss_tools.args=[\"/workspace/bin/cyberboss.js\",\"tool-mcp-server\"]",
  ]);
  assert.match(
    args.join("\n"),
    /mcp_servers\.cyberboss_tools\.tools\.cyberboss_channel_send_file\.approval_mode="auto"/
  );
  assert.match(
    args.join("\n"),
    /mcp_servers\.cyberboss_tools\.tools\.cyberboss_reminder_create\.approval_mode="auto"/
  );
  assert.match(
    args.join("\n"),
    /mcp_servers\.cyberboss_tools\.tools\.cyberboss_planning_snapshot\.approval_mode="auto"/
  );
  assert.match(
    args.join("\n"),
    /mcp_servers\.cyberboss_tools\.tools\.cyberboss_planning_apply\.approval_mode="auto"/
  );
  assert.match(
    args.join("\n"),
    /mcp_servers\.cyberboss_tools\.tools\.cyberboss_timeline_screenshot\.approval_mode="auto"/
  );
  assert.match(
    args.join("\n"),
    /mcp_servers\.cyberboss_tools\.tools\.whereabouts_snapshot\.approval_mode="auto"/
  );
});

test("codex MCP elicitation approvals map to runtime approval events", () => {
  const event = mapCodexMessageToRuntimeEvent({
    id: "req-mcp-1",
    method: "mcpServer/elicitation/request",
    params: {
      serverName: "cyberboss_tools",
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "form",
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        persist: ["session", "always"],
        tool_description: "Create a reminder in Cyberboss. Input: { text: string, delayMinutes?: integer }",
        tool_params_display: [
          { name: "delayMinutes", display_name: "delayMinutes", value: 5 },
          { name: "text", display_name: "text", value: "hello" },
        ],
      },
      message: "Allow the cyberboss_tools MCP server to run tool \"cyberboss_reminder_create\"?",
      requestedSchema: {
        type: "object",
        properties: {},
      },
    },
  });

  assert.equal(event.type, "runtime.approval.requested");
  assert.equal(event.payload.kind, "mcp_tool_call");
  assert.equal(event.payload.threadId, "thread-1");
  assert.deepEqual(event.payload.commandTokens, ["mcp_tool", "cyberboss_tools", "cyberboss_reminder_create"]);
  assert.equal(event.payload.command, "cyberboss_reminder_create\ndelayMinutes: 5\ntext: hello");
  assert.deepEqual(event.payload.responseTemplate.supportedCommands, ["yes", "no"]);
  assert.deepEqual(event.payload.responseTemplate.responseByCommand.yes, {
    action: "accept",
  });
  assert.equal(event.payload.elicitation.approvalKind, "mcp_tool_call");
  assert.deepEqual(event.payload.elicitation.persistScopes, ["session", "always"]);
  assert.deepEqual(event.payload.elicitation.toolParamsDisplay, [
    { name: "delayMinutes", displayName: "delayMinutes", value: 5 },
    { name: "text", displayName: "text", value: "hello" },
  ]);
  assert.deepEqual(event.payload.responseTemplate.responseByCommand.no, {
    action: "cancel",
  });
});

test("codex account reconnect elicitations carry an automatic decline response", () => {
  const event = mapCodexMessageToRuntimeEvent({
    id: "req-reconnect-calendar",
    method: "mcpServer/elicitation/request",
    params: {
      serverName: "codex_apps",
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "url",
      message: "Reconnect Google Calendar on ChatGPT to restore access for this request.",
    },
  });

  assert.equal(event.type, "runtime.approval.requested");
  assert.equal(event.payload.kind, "mcp_elicitation");
  assert.equal(event.payload.responseTemplate.autoDecline, true);
  assert.deepEqual(event.payload.responseTemplate.supportedCommands, ["no"]);
  assert.deepEqual(event.payload.responseTemplate.responseByCommand.no, {
    action: "decline",
  });
});

test("codex token count uses the current prompt footprint instead of cumulative usage", () => {
  const event = mapCodexMessageToRuntimeEvent({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { total_tokens: 410000, input_tokens: 400000, output_tokens: 10000 },
        last_token_usage: { total_tokens: 92000, input_tokens: 90000, output_tokens: 2000 },
        model_context_window: 258400,
      },
    },
  });

  assert.equal(event.type, "runtime.context.updated");
  assert.equal(event.payload.currentTokens, 92000);
  assert.equal(event.payload.contextWindow, 258400);
  assert.equal(event.payload.inputTokens, 400000);
});

test("codex token count associates an unscoped update with the sole active thread", () => {
  const event = mapCodexMessageToRuntimeEvent({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { total_tokens: 104000 },
        model_context_window: 258400,
      },
    },
  }, { fallbackThreadId: "thread-1" });

  assert.equal(event.type, "runtime.context.updated");
  assert.equal(event.payload.threadId, "thread-1");
  assert.equal(event.payload.currentTokens, 104000);
});

test("codex maps the current app-server thread token usage notification", () => {
  const event = mapCodexMessageToRuntimeEvent({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      tokenUsage: {
        total: {
          inputTokens: 900000,
          cachedInputTokens: 700000,
          outputTokens: 12000,
          reasoningOutputTokens: 5000,
          totalTokens: 917000,
        },
        last: {
          inputTokens: 108000,
          cachedInputTokens: 100000,
          outputTokens: 700,
          reasoningOutputTokens: 300,
          totalTokens: 109000,
        },
        modelContextWindow: 258400,
      },
    },
  });

  assert.equal(event.type, "runtime.context.updated");
  assert.equal(event.payload.threadId, "thread-1");
  assert.equal(event.payload.turnId, "turn-1");
  assert.equal(event.payload.currentTokens, 109000);
  assert.equal(event.payload.contextWindow, 258400);
  assert.equal(event.payload.inputTokens, 900000);
});

test("automatic compaction starts after the configured context threshold", async () => {
  const attached = [];
  const appLike = {
    config: {
      runtime: "codex",
      autoCompactPercent: 72,
      autoCompactCooldownMinutes: 360,
      autoCompactMemoryFlush: false,
    },
    threadStateStore: {
      getThreadState() {
        return { context: { currentTokens: 190000, contextWindow: 258400 } };
      },
    },
    turnGateStore: {
      isPending() {
        return false;
      },
      begin() {
        return "binding-1::/workspace";
      },
      attachThread(scopeKey, threadId) {
        attached.push({ scopeKey, threadId });
      },
      releaseScope() {},
    },
    runtimeAdapter: {
      getSessionStore() {
        return {
          getRuntimeParamsForWorkspace() {
            return { model: "gpt-5.5" };
          },
        };
      },
      async compactThread(payload) {
        assert.equal(payload.threadId, "thread-1");
        return { turnId: "compact-turn-1" };
      },
    },
    pendingOperationByRunKey: new Map(),
    autoCompactRequestedAtByThreadId: new Map(),
    resolveReplyTargetForBinding() {
      return { userId: "user-1", contextToken: "context-1" };
    },
  };

  const started = await CyberbossApp.prototype.maybeAutoCompactThread.call(appLike, {
    threadId: "thread-1",
    linked: { bindingKey: "binding-1", workspaceRoot: "/workspace" },
  });

  assert.equal(started, true);
  assert.deepEqual(attached, [{ scopeKey: "binding-1::/workspace", threadId: "thread-1" }]);
  assert.deepEqual(
    appLike.pendingOperationByRunKey.get("thread-1:compact-turn-1"),
    { kind: "auto_compact", userId: "user-1", contextToken: "context-1", usedPercent: 74 },
  );
});

test("automatic compaction tracks the turn announced after an empty start response", async () => {
  const attached = [];
  const appLike = {
    config: {
      runtime: "codex",
      autoCompactPercent: 40,
      autoCompactCooldownMinutes: 120,
      autoCompactMemoryFlush: false,
    },
    threadStateStore: {
      getThreadState() {
        return { context: { currentTokens: 112000, contextWindow: 258400 } };
      },
    },
    turnGateStore: {
      isPending() { return false; },
      begin() { return "binding-1::/workspace"; },
      attachThread(scopeKey, threadId) { attached.push({ scopeKey, threadId }); },
      releaseScope() {},
    },
    runtimeAdapter: {
      getSessionStore() {
        return { getRuntimeParamsForWorkspace() { return { model: "gpt-5.6-luna" }; } };
      },
      async compactThread() {
        return {};
      },
    },
    pendingOperationByRunKey: new Map(),
    pendingCompactOperationByThreadId: new Map(),
    autoCompactRequestedAtByThreadId: new Map(),
    resolveReplyTargetForBinding() {
      return { userId: "user-1", contextToken: "context-1" };
    },
  };

  const started = await CyberbossApp.prototype.maybeAutoCompactThread.call(appLike, {
    threadId: "thread-1",
    linked: { bindingKey: "binding-1", workspaceRoot: "/workspace" },
  });

  assert.equal(started, true);
  assert.deepEqual(attached, [{ scopeKey: "binding-1::/workspace", threadId: "thread-1" }]);
  assert.equal(appLike.pendingCompactOperationByThreadId.get("thread-1")?.kind, "auto_compact");
  assert.ok(appLike.autoCompactRequestedAtByThreadId.get("thread-1") > 0);
});

test("turn start binds a deferred compact operation to its announced turn id", async () => {
  const operation = { kind: "auto_compact", userId: "user-1", contextToken: "context-1" };
  const appLike = {
    streamDelivery: { async handleRuntimeEvent() {} },
    pendingCompactOperationByThreadId: new Map([["thread-1", operation]]),
    pendingOperationByRunKey: new Map(),
  };

  await CyberbossApp.prototype.handleRuntimeEvent.call(appLike, {
    type: "runtime.turn.started",
    payload: { threadId: "thread-1", turnId: "compact-turn-1" },
  });

  assert.equal(appLike.pendingCompactOperationByThreadId.size, 0);
  assert.deepEqual(appLike.pendingOperationByRunKey.get("thread-1:compact-turn-1"), operation);
});

test("auto compact flushes memory to files first, then compacts on the next pass", async () => {
  const enqueued = [];
  let compacted = 0;
  const appLike = {
    config: {
      runtime: "codex",
      autoCompactPercent: 72,
      autoCompactCooldownMinutes: 360,
      autoCompactMemoryFlush: true,
    },
    activeAccountId: "account-1",
    threadStateStore: {
      getThreadState() {
        return { context: { currentTokens: 190000, contextWindow: 258400 } };
      },
    },
    turnGateStore: {
      isPending() {
        return false;
      },
      begin() {
        return "binding-1::/workspace";
      },
      attachThread() {},
      releaseScope() {},
    },
    runtimeAdapter: {
      getSessionStore() {
        return {
          getRuntimeParamsForWorkspace() {
            return { model: "gpt-5.5" };
          },
        };
      },
      async compactThread() {
        compacted += 1;
        return { turnId: "compact-turn-1" };
      },
    },
    systemMessageQueue: {
      enqueue(entry) {
        enqueued.push(entry);
        return entry;
      },
    },
    async flushPendingSystemMessages() {},
    pendingOperationByRunKey: new Map(),
    autoCompactRequestedAtByThreadId: new Map(),
    resolveReplyTargetForBinding() {
      return { userId: "user-1", contextToken: "context-1" };
    },
  };

  const linked = { bindingKey: "binding-1", workspaceRoot: "/workspace" };

  // First pass: requests the memory-flush turn, does not compact yet.
  const first = await CyberbossApp.prototype.maybeAutoCompactThread.call(appLike, { threadId: "thread-1", linked });
  assert.equal(first, true);
  assert.equal(compacted, 0);
  assert.equal(enqueued.length, 1);
  assert.match(enqueued[0].text, /assistant-handoff\.md/);
  assert.equal(enqueued[0].workspaceRoot, "/workspace");

  // Second pass (after the flush turn completed): compacts, no second flush.
  const second = await CyberbossApp.prototype.maybeAutoCompactThread.call(appLike, { threadId: "thread-1", linked });
  assert.equal(second, true);
  assert.equal(compacted, 1);
  assert.equal(enqueued.length, 1);
});

test("handleRuntimeEvent auto-approves project-native Codex MCP elicitation approvals", async () => {
  const responses = [];
  const appLike = {
    config: { stateDir: "/tmp/cyberboss-test-state" },
    streamDelivery: {
      async handleRuntimeEvent() {},
    },
    runtimeAdapter: {
      getSessionStore() {
        return {
          clearApprovalPrompt() {},
          findBindingForThreadId() {
            return { bindingKey: "binding-1", workspaceRoot: "/workspace" };
          },
          getApprovalPromptState() {
            return null;
          },
          rememberApprovalPrompt() {},
          getApprovalCommandAllowlistForWorkspace() {
            return [];
          },
        };
      },
      async respondApproval(payload) {
        responses.push(payload);
      },
    },
    threadStateStore: {
      resolveApproval() {},
    },
    async sendApprovalPrompt() {
      throw new Error("should not prompt for project-native Codex MCP tools");
    },
  };

  await CyberbossApp.prototype.handleRuntimeEvent.call(appLike, {
    type: "runtime.approval.requested",
    payload: {
      kind: "mcp_elicitation",
      elicitation: {
        approvalKind: "mcp_tool_call",
      },
      threadId: "thread-1",
      requestId: "req-project-tool",
      commandTokens: ["mcp_tool", "cyberboss_tools", "cyberboss_reminder_create"],
      responseTemplate: {
        responseByCommand: {
          yes: {
            action: "accept",
          },
        },
      },
    },
  });

  assert.deepEqual(responses, [{
    requestId: "req-project-tool",
    result: {
      action: "accept",
    },
  }]);
});

test("handleRuntimeEvent auto-declines account reconnect elicitations instead of blocking the turn", async () => {
  const responses = [];
  const cleared = [];
  const resolved = [];
  const appLike = {
    streamDelivery: {
      async handleRuntimeEvent() {},
    },
    runtimeAdapter: {
      getSessionStore() {
        return {
          findBindingForThreadId() {
            return { bindingKey: "binding-1", workspaceRoot: "/workspace" };
          },
          clearApprovalPrompt(threadId) {
            cleared.push(threadId);
          },
        };
      },
      async respondApproval(payload) {
        responses.push(payload);
      },
    },
    threadStateStore: {
      resolveApproval(threadId, status) {
        resolved.push({ threadId, status });
      },
    },
  };

  await CyberbossApp.prototype.handleRuntimeEvent.call(appLike, {
    type: "runtime.approval.requested",
    payload: {
      kind: "mcp_elicitation",
      threadId: "thread-1",
      turnId: "turn-1",
      requestId: "req-reconnect-calendar",
      responseTemplate: {
        autoDecline: true,
        supportedCommands: ["no"],
        responseByCommand: {
          no: { action: "decline" },
        },
      },
    },
  });

  assert.deepEqual(responses, [{
    requestId: "req-reconnect-calendar",
    result: { action: "decline" },
  }]);
  assert.deepEqual(cleared, ["thread-1"]);
  assert.deepEqual(resolved, [{ threadId: "thread-1", status: "running" }]);
});

test("handleApprovalCommand sends MCP elicitation responses back through the runtime", async () => {
  const responses = [];
  const sent = [];
  const approval = {
    kind: "mcp_tool_call",
    requestId: "req-ext-mcp",
    commandTokens: ["mcp_tool", "notes_server", "note_create"],
    responseTemplate: {
      supportedCommands: ["yes", "no"],
      responseByCommand: {
        yes: {
          action: "accept",
        },
        no: {
          action: "cancel",
        },
      },
    },
  };

  const appLike = {
    resolveWorkspaceRoot() {
      return "/workspace";
    },
    runtimeAdapter: {
      async respondApproval(payload) {
        responses.push(payload);
      },
      getSessionStore() {
        return {
          buildBindingKey() {
            return "binding-1";
          },
          getThreadIdForWorkspace() {
            return "thread-1";
          },
          clearApprovalPrompt() {},
          rememberApprovalPrefixForWorkspace() {
            throw new Error("should not remember allowlists for MCP elicitation responses");
          },
        };
      },
    },
    threadStateStore: {
      getThreadState() {
        return { pendingApproval: approval };
      },
      resolveApproval() {},
    },
    channelAdapter: {
      async sendText(payload) {
        sent.push(payload.text);
      },
    },
  };

  await CyberbossApp.prototype.handleApprovalCommand.call(
    appLike,
    { workspaceId: "workspace-id", accountId: "account-id", senderId: "user-1", contextToken: "ctx-1" },
    { name: "yes" },
  );

  assert.deepEqual(responses, [{
    requestId: "req-ext-mcp",
    result: {
      action: "accept",
    },
  }]);
  assert.deepEqual(sent, ["✅ This request has been approved."]);
});

test("handleApprovalCommand does not pretend to support persistent Codex MCP tool approval from WeChat", async () => {
  const responses = [];
  const sent = [];
  const approval = {
    kind: "mcp_tool_call",
    requestId: "req-ext-mcp",
    commandTokens: ["mcp_tool", "notes_server", "note_create"],
    responseTemplate: {
      supportedCommands: ["yes", "no"],
      responseByCommand: {
        yes: {
          action: "accept",
        },
        no: {
          action: "cancel",
        },
      },
    },
  };

  const appLike = {
    resolveWorkspaceRoot() {
      return "/workspace";
    },
    runtimeAdapter: {
      async respondApproval(payload) {
        responses.push(payload);
      },
      getSessionStore() {
        return {
          buildBindingKey() {
            return "binding-1";
          },
          getThreadIdForWorkspace() {
            return "thread-1";
          },
          clearApprovalPrompt() {},
        };
      },
    },
    threadStateStore: {
      getThreadState() {
        return { pendingApproval: approval };
      },
      resolveApproval() {},
    },
    channelAdapter: {
      async sendText(payload) {
        sent.push(payload.text);
      },
    },
  };

  await CyberbossApp.prototype.handleApprovalCommand.call(
    appLike,
    { workspaceId: "workspace-id", accountId: "account-id", senderId: "user-1", contextToken: "ctx-1" },
    { name: "always" },
  );

  assert.deepEqual(responses, []);
  assert.deepEqual(sent, ["⚠️ Persistent approval for this Codex MCP tool request is not available from the current chat."]);
});
