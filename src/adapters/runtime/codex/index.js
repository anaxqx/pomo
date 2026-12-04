const fs = require("fs");
const path = require("path");
const { CodexRpcClient } = require("./rpc-client");
const {
  appendNewThreadHandoff,
  buildInstructionRefreshText,
  loadWechatInstructions,
  resolveTurnInstructions,
  resolveTurnEffort,
} = require("../shared-instructions");
const { mapCodexMessageToRuntimeEvent } = require("./events");
const {
  extractAssistantText,
  extractFailureText,
  extractThreadId,
  extractTurnId,
  extractThreadIdFromParams,
  extractTurnIdFromParams,
  isAssistantItemCompleted,
} = require("./message-utils");
const { findModelByQuery } = require("./model-catalog");
const { SessionStore } = require("./session-store");
const { resolveCodexProjectToolMcpServerConfig, buildCodexProjectDocConfigArgs } = require("./mcp-config");
const { candidateRuntimeEnvironment } = require("../../../core/candidate-environment");

const DAILY_DISCOVERY_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["send_message"] },
    message: { type: "string" },
  },
  required: ["action", "message"],
  additionalProperties: false,
};

function createCodexRuntimeAdapter(config) {
  const sessionStore = new SessionStore({ filePath: config.sessionsFile, runtimeId: "codex" });
  let client = null;
  let readyState = null;
  const configuredModel = normalizeText(config.codexModel);
  const configuredModelProvider = normalizeText(config.codexModelProvider);
  const configuredEffort = normalizeText(config.codexEffort);

  function resolveModel(model = "", storedParams = null) {
    if (configuredModel) {
      return configuredModel;
    }
    if (storedParams && normalizeText(storedParams.modelProvider) !== configuredModelProvider) {
      return "";
    }
    return normalizeText(model);
  }

  function ensureClient() {
    if (!client) {
      const dedicated = config.candidateLive;
      const profileArgs = dedicated ? [
        "--no-daemon",
        "-c", 'cli_auth_credentials_store="file"',
        "-c", 'web_search="disabled"',
        "--enable", "skip_host_skill_discovery",
        "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "shell_snapshot",
        "--disable", "apps", "--disable", "plugins", "--disable", "hooks", "--disable", "multi_agent",
        "--disable", "browser_use", "--disable", "computer_use", "--disable", "image_generation",
        "--disable", "view_image",
      ] : [];
      client = new CodexRpcClient({
        endpoint: config.codexEndpoint,
        codexCommand: config.codexCommand,
        env: candidateRuntimeEnvironment(config, "codex"),
        cwd: dedicated ? config.workspaceRoot : undefined,
        extraWritableRoots: [...new Set([
          config.stateDir,
          path.dirname(config.activeContextFile || ""),
          path.dirname(config.assistantHandoffFile || ""),
        ].filter((value) => value && value !== "."))],
        mcpServerConfig: resolveCodexProjectToolMcpServerConfig({ candidateLive: dedicated }),
        extraConfigArgs: [...profileArgs, ...buildCodexProjectDocConfigArgs(dedicated ? 0 : config.codexProjectDocMaxBytes)],
      });
    }
    return client;
  }

  return {
    describe() {
      return {
        id: "codex",
        kind: "runtime",
        endpoint: config.codexEndpoint || "(spawn)",
        sessionsFile: config.sessionsFile,
        model: configuredModel,
        modelProvider: configuredModelProvider,
        effort: configuredEffort,
      };
    },
    createClient() {
      return ensureClient();
    },
    onEvent(listener) {
      if (typeof listener !== "function") {
        return () => {};
      }
      const runtimeClient = ensureClient();
      const activeThreadIds = new Set();
      return runtimeClient.onMessage((message) => {
        const fallbackThreadId = activeThreadIds.size === 1
          ? activeThreadIds.values().next().value
          : "";
        const event = mapCodexMessageToRuntimeEvent(message, { fallbackThreadId });
        if (event) {
          if (event.type === "runtime.turn.started" && event.payload.threadId) {
            activeThreadIds.add(event.payload.threadId);
          }
          listener(event, message);
          if (
            (event.type === "runtime.turn.completed" || event.type === "runtime.turn.failed")
            && event.payload.threadId
          ) {
            activeThreadIds.delete(event.payload.threadId);
          }
        }
      });
    },
    getSessionStore() {
      return sessionStore;
    },
    getTurnCapabilities({ model = "" } = {}) {
      const forcedNativeImageInput = config.codexNativeImageInput;
      if (typeof forcedNativeImageInput === "boolean") {
        return {
          nativeImageInput: forcedNativeImageInput,
          toolImageRead: false,
        };
      }
      const effectiveModel = normalizeText(configuredModel) || normalizeText(model);
      const catalog = sessionStore.getAvailableModelCatalog();
      const catalogModel = findModelByQuery(catalog?.models, effectiveModel);
      return {
        nativeImageInput: hasImageInputModality(catalogModel),
        toolImageRead: false,
      };
    },
    async initialize() {
      const runtimeClient = ensureClient();
      if (readyState && runtimeClient.isReady && runtimeClient.isTransportReady()) {
        return readyState;
      }
      await runtimeClient.connect();
      await runtimeClient.initialize();
      const modelResponse = await runtimeClient.listModels().catch(() => null);
      const models = Array.isArray(modelResponse?.result?.data)
        ? modelResponse.result.data
        : [];
      if (models.length) {
        sessionStore.setAvailableModelCatalog(models);
      }
      readyState = {
        endpoint: config.codexEndpoint || "(spawn)",
        models,
      };
      return readyState;
    },
    async close() {
      if (client) {
        await client.close();
      }
      readyState = null;
      client = null;
    },
    async startFreshThreadDraft() {
      return {};
    },
    async prepareFreshThreadHandoff({ bindingKey, workspaceRoot }) {
      const threadId = sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
      if (!threadId) return { skipped: true };
      const handoffFile = normalizeText(config.assistantHandoffFile);
      if (!handoffFile) throw new Error("assistant handoff file is not configured");
      const before = fs.existsSync(handoffFile) ? fs.readFileSync(handoffFile, "utf8") : "";
      const runtimeClient = ensureClient();
      await this.initialize();
      await runtimeClient.resumeThread({
        threadId,
        model: configuredModel,
        modelProvider: configuredModelProvider,
      });
      const completion = waitForTurnCompletion(runtimeClient, threadId);
      await runtimeClient.sendUserMessage({
        threadId,
        text: buildFreshThreadHandoffText(config),
        model: configuredModel,
        modelProvider: configuredModelProvider,
        effort: configuredEffort,
        accessMode: config.codexAccessMode || "",
        workspaceRoot,
        developerInstructions: loadWechatInstructions(config),
      });
      await completion;
      const after = fs.existsSync(handoffFile) ? fs.readFileSync(handoffFile, "utf8") : "";
      verifyFreshThreadHandoff({ before, after });
      return { skipped: false, threadId, handoffFile };
    },
    async respondApproval({ requestId, decision, result = null }) {
      const runtimeClient = ensureClient();
      await this.initialize();
      if (requestId == null || String(requestId).trim() === "") {
        throw new Error("approval response requires a requestId");
      }
      const responsePayload = result && typeof result === "object"
        ? result
        : { decision: decision === "accept" ? "accept" : "decline" };
      await runtimeClient.sendResponse(requestId, responsePayload);
      return {
        requestId,
        ...(result && typeof result === "object"
          ? { result: responsePayload }
          : { decision: responsePayload.decision }),
      };
    },
    async cancelTurn({ threadId, turnId }) {
      const runtimeClient = ensureClient();
      await this.initialize();
      await runtimeClient.cancelTurn({ threadId, turnId });
      return { threadId, turnId };
    },
    async resumeThread({ threadId }) {
      const runtimeClient = ensureClient();
      await this.initialize();
      return runtimeClient.resumeThread({
        threadId,
        model: configuredModel,
        modelProvider: configuredModelProvider,
      });
    },
    async compactThread({ threadId }) {
      const runtimeClient = ensureClient();
      await this.initialize();
      return runtimeClient.compactThread({ threadId });
    },
    async refreshThreadInstructions({ threadId, workspaceRoot, model = "", modelProvider = "" }) {
      const runtimeClient = ensureClient();
      await this.initialize();
      const refreshText = buildInstructionRefreshText(config);
      const developerInstructions = loadWechatInstructions(config);
      const desiredModel = resolveModel(model, { modelProvider });
      await runtimeClient.resumeThread({
        threadId,
        model: desiredModel,
        modelProvider: configuredModelProvider,
      });
      const completion = waitForTurnCompletion(runtimeClient, threadId);
      await runtimeClient.sendUserMessage({
        threadId,
        text: refreshText,
        model: desiredModel,
        modelProvider: configuredModelProvider,
        effort: configuredEffort,
        accessMode: config.codexAccessMode || "",
        workspaceRoot,
        developerInstructions,
      });
      const result = await completion;
      return { threadId, ...result };
    },
    async sendTextTurn(args) {
      return this.sendTurn(args);
    },
    async sendTurn({ bindingKey, workspaceRoot, text, attachments = [], metadata = {}, model = "", dailyDiscovery = false }) {
      const runtimeClient = ensureClient();
      await this.initialize();

      let threadId = sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
      const storedParams = sessionStore.getRuntimeParamsForWorkspace(bindingKey, workspaceRoot);
      const desiredModel = resolveModel(model, storedParams);
      const desiredModelProvider = configuredModelProvider;
      if (threadId && !runtimeParamsMatch(storedParams, {
        model: desiredModel,
        modelProvider: desiredModelProvider,
      })) {
        sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
        threadId = "";
      }
      sessionStore.setRuntimeParamsForWorkspace(bindingKey, workspaceRoot, {
        model: desiredModel,
        modelProvider: desiredModelProvider,
      });
      let outboundText = text;
      if (!threadId) {
        const response = await runtimeClient.startThread({
          cwd: workspaceRoot,
          model: desiredModel,
          modelProvider: desiredModelProvider,
        });
        threadId = extractThreadId(response);
        if (!threadId) {
          throw new Error("thread/start did not return a thread id");
        }
        sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, threadId, metadata);
        outboundText = appendNewThreadHandoff(config, text);
      } else {
        await runtimeClient.resumeThread({
          threadId,
          model: desiredModel,
          modelProvider: desiredModelProvider,
        }).catch(async () => {
          sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
          const recreated = await runtimeClient.startThread({
            cwd: workspaceRoot,
            model: desiredModel,
            modelProvider: desiredModelProvider,
          });
          threadId = extractThreadId(recreated);
          if (!threadId) {
            throw new Error("thread/start did not return a thread id");
          }
          sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, threadId, metadata);
          sessionStore.setRuntimeParamsForWorkspace(bindingKey, workspaceRoot, {
            model: desiredModel,
            modelProvider: desiredModelProvider,
          });
          outboundText = appendNewThreadHandoff(config, text);
        });
      }

      const response = await runtimeClient.sendUserMessage({
        threadId,
        text: outboundText,
        attachments,
        model: desiredModel,
        modelProvider: desiredModelProvider,
        effort: resolveTurnEffort(config, outboundText, configuredEffort),
        accessMode: config.codexAccessMode || "",
        workspaceRoot,
        developerInstructions: resolveTurnInstructions(config, outboundText),
        ...(dailyDiscovery ? { outputSchema: DAILY_DISCOVERY_OUTPUT_SCHEMA } : {}),
      });
      return {
        threadId,
        turnId: extractTurnId(response),
      };
    },
  };
}

module.exports = {
  createCodexRuntimeAdapter,
  buildFreshThreadHandoffText,
  verifyFreshThreadHandoff,
};

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function buildFreshThreadHandoffText(config = {}) {
  return [
    "INTERNAL /new HANDOFF PREPARATION. Do not start or change the user's tasks or plan.",
    "Before this thread is replaced, summarize only durable unfinished state from this conversation.",
    `Update ${config.assistantHandoffFile} with the current objective, verified project progress, immediate next actions, waiting/blocking items, unresolved decisions, and safety constraints.`,
    `Update ${config.activeContextFile} only for cross-thread state that truly changed; remove items that fresh Goals or Time Manager state proves complete.`,
    "Use tools.mcp__cyberboss_tools__cyberboss_call through functions.exec with op plan.read when current task/project state is needed, and check current Goals files when goal state matters.",
    "Set the handoff Last verified line to the current local date and time. Keep exact addresses and private event details out.",
    "Reply with exactly HANDOFF_READY after both files are accurate.",
  ].join("\n");
}

function verifyFreshThreadHandoff({ before = "", after = "" } = {}) {
  if (!after.trim() || after === before) {
    throw new Error("fresh-thread handoff was not updated");
  }
  for (const heading of ["Current Objective", "Current State", "Next Actions", "Waiting And Unknowns", "Safety And Interaction Constraints"]) {
    if (!after.includes(`## ${heading}`)) {
      throw new Error(`fresh-thread handoff is missing ${heading}`);
    }
  }
  if (!/^Last verified:\s*\d{4}-\d{2}-\d{2}/mu.test(after)) {
    throw new Error("fresh-thread handoff is missing a dated verification line");
  }
}

function runtimeParamsMatch(storedParams, desiredParams) {
  return normalizeText(storedParams?.model) === normalizeText(desiredParams?.model)
    && normalizeText(storedParams?.modelProvider) === normalizeText(desiredParams?.modelProvider);
}

function hasImageInputModality(model) {
  const modalities = Array.isArray(model?.inputModalities) ? model.inputModalities : [];
  return modalities.some((item) => normalizeText(item).toLowerCase() === "image");
}

function waitForTurnCompletion(client, threadId) {
  return new Promise((resolve, reject) => {
    let activeTurnId = "";
    const itemOrder = [];
    const completedTextByItemId = new Map();

    const cleanup = () => {
      unsubscribe();
      clearTimeout(timer);
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("codex turn timed out"));
    }, 10 * 60_000);

    const unsubscribe = client.onMessage((message) => {
      const params = message?.params || {};
      if (extractThreadIdFromParams(params) !== threadId) {
        return;
      }

      if ((message?.method === "turn/started" || message?.method === "turn/start") && !activeTurnId) {
        activeTurnId = extractTurnIdFromParams(params);
        return;
      }

      if (isAssistantItemCompleted(message)) {
        const itemId = typeof params?.item?.id === "string" ? params.item.id.trim() : `item-${itemOrder.length + 1}`;
        if (!completedTextByItemId.has(itemId)) {
          itemOrder.push(itemId);
        }
        completedTextByItemId.set(itemId, extractAssistantText(params));
        return;
      }

      if (message?.method === "turn/failed") {
        cleanup();
        reject(new Error(extractFailureText(params)));
        return;
      }

      if (message?.method === "turn/completed") {
        const completedTurnId = extractTurnIdFromParams(params);
        if (activeTurnId && completedTurnId && completedTurnId !== activeTurnId) {
          return;
        }
        cleanup();
        const text = itemOrder
          .map((itemId) => completedTextByItemId.get(itemId) || "")
          .filter(Boolean)
          .join("\n\n")
          .trim();
        resolve({
          turnId: completedTurnId || activeTurnId,
          text: text || "Completed.",
        });
      }
    });
  });
}
