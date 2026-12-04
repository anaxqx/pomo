const fs = require("fs");
const path = require("path");
const { initializeCandidateEnvironment } = require("./core/candidate-environment");

const { readConfig } = require("./core/config");
const { renderInstructionTemplate } = require("./core/instructions-template");
const { runSystemCheckinPoller } = require("./app/system-checkin-poller");
const { buildTerminalHelpText } = require("./core/command-registry");
const { ensureStickerCatalogFilesSync } = require("./services/sticker-service");
const { createProjectTooling } = require("./tools/create-project-tooling");
const { runToolMcpServer } = require("./tools/mcp-stdio-server");
const { runTimeManagerServer } = require("./app/time-manager-server");
const { runTimeManagerPoller } = require("./app/time-manager-poller");
const { startObserverIngestServers } = require("./app/observer-ingest-server");
const { TimeManagerService } = require("./services/time-manager-service");

function loadEnv({ live = false } = {}) {
  return initializeCandidateEnvironment({ live });
}

function ensureBootstrapFiles(config) {
  ensureInstructionsTemplate(config);
  ensureStickerCatalogFilesSync(config);
}

function ensureInstructionsTemplate(config) {
  const filePath = typeof config?.weixinInstructionsFile === "string"
    ? config.weixinInstructionsFile.trim()
    : "";
  if (!filePath || fs.existsSync(filePath)) {
    return;
  }

  const templatePath = path.resolve(__dirname, "..", "templates", "weixin-instructions.md");
  let template = "";
  try {
    template = fs.readFileSync(templatePath, "utf8");
  } catch {
    return;
  }

  const userName = String(config?.userName || "").trim() || "User";
  const content = renderInstructionTemplate(template, {
    ...config,
    userName,
  }).trimEnd() + "\n";
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function printHelp() {
  console.log(buildTerminalHelpText());
}

let runtimeErrorHooksInstalled = false;

function installRuntimeErrorHooks() {
  if (runtimeErrorHooksInstalled) {
    return;
  }
  runtimeErrorHooksInstalled = true;

  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error(`[cyberboss] unhandled rejection ${message}`);
  });

  process.on("uncaughtException", (error) => {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    console.error(`[cyberboss] uncaught exception ${message}`);
    process.exitCode = 1;
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = argv.slice(1);
  const live = flags.includes("--live");
  const demo = flags.includes("--demo");
  if (live && demo) throw new Error("Choose either demo or live mode.");
  const entry = argv[0] || "help";
  const liveCommands = new Set(["start", "login", "accounts", "observer-server", "time-manager-poller", "presence-summary"]);
  if (liveCommands.has(entry) && !live) throw new Error("Use --live to enable that command. Run npm start for the local demo.");
  const candidate = loadEnv({ live });
  installRuntimeErrorHooks();
  const config = readConfig();
  config.candidateLive = candidate.live;
  config.candidateMode = candidate.live ? "live" : "demo";
  if (entry === "tool-mcp-server" && flags.includes("--planning-catalog")) config.toolPlanningCatalog = true;
  const command = config.mode || "help";
  if (command !== "help" && command !== "--help" && command !== "-h") ensureBootstrapFiles(config);
  let app = null;
  const getApp = () => {
    if (!app) {
      const { CyberbossApp } = require("./core/app");
      app = new CyberbossApp(config);
    }
    return app;
  };

  if (command === "help" || command === "--help" || command === "-h") {
    console.log(buildTerminalHelpText());
    return;
  }

  if (command === "doctor") {
    console.log(`Pomo ${config.candidateMode} · http://127.0.0.1:${config.timeManagerPort}`);
    console.log(`Channel: ${config.channel}; runtime: ${live ? config.runtime : "offline"}`);
    return;
  }

  if (command === "login") {
    await getApp().login();
    return;
  }

  if (command === "accounts") {
    getApp().printAccounts();
    return;
  }

  if (command === "start") {
    if (config.channel === "telegram" && (!config.telegramBotToken || !config.allowedUserIds.length)) {
      throw new Error("Set POMO_TELEGRAM_BOT_TOKEN and POMO_ALLOWED_USER_IDS for the dedicated bot.");
    }
    if (config.runtime === "claudecode" && !process.env.CYBERBOSS_CLAUDE_API_KEY) {
      throw new Error("Set POMO_CLAUDE_API_KEY for the dedicated Claude Code profile.");
    }
    await getApp().start();
    return;
  }

  if (command === "tool-mcp-server") {
    const runtimeId = readFlagValue(argv.slice(1), "--runtime-id") || "";
    const workspaceRoot = config.workspaceRoot;
    const { toolHost } = createProjectTooling(config);
    runToolMcpServer({ toolHost, runtimeId, workspaceRoot });
    return;
  }

  if (command === "time-manager-ui") {
    const host = config.timeManagerHost;
    const port = readFlagValue(argv.slice(1), "--port") || config.timeManagerPort;
    if (!Number.isInteger(Number(port)) || Number(port) < 1024 || Number(port) > 65535) {
      throw new Error("Use a port from 1024 to 65535.");
    }
    const result = await runTimeManagerServer({ config, host, port });
    startDashboardTimer(config, result.server);
    console.log(`[pomo] ${config.candidateMode} dashboard: ${result.url}`);
    return;
  }

  if (command === "time-manager-poller") {
    await runTimeManagerPoller(config);
    return;
  }

  if (command === "observer-server") {
    const { services } = createProjectTooling(config);
    const hosts = readFlagValue(argv.slice(1), "--host") || config.deviceObserverHost;
    const port = Number(readFlagValue(argv.slice(1), "--port")) || config.deviceObserverPort;
    const servers = await startObserverIngestServers({
      service: services.deviceObserver,
      token: config.deviceObserverToken,
      hosts,
      port,
    });
    console.log(`[cyberboss] observer ingest on ${servers.hosts().join(", ")} port ${port}`);
    return;
  }

  if (command === "presence-summary") {
    const { services } = createProjectTooling(config);
    const timerStatus = services.timeManager.getStatus();
    const windowMinutes = Number(readFlagValue(argv.slice(1), "--window")) || 0;
    if (argv.includes("--explain")) {
      console.log(JSON.stringify(services.deviceObserver.explain({ timerStatus, windowMinutes }), null, 2));
      return;
    }
    console.log(JSON.stringify({
      summary: services.deviceObserver.buildAgentSummary({ timerStatus }),
      devices: services.deviceObserver.listDevices(),
    }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

function startDashboardTimer(config, server) {
  const service = new TimeManagerService({ config });
  const tick = () => {
    try {
      service.advanceElapsedSession();
    } catch (error) {
      console.error("[pomo] Failed to advance the timer:", error.code || error.name);
    }
  };
  tick();
  const interval = setInterval(tick, 1_000);
  interval.unref();
  server.once("close", () => {
    clearInterval(interval);
    service.store.db.close();
  });
}

module.exports = { loadEnv, main };

function readFlagValue(args, flag) {
  if (!Array.isArray(args)) {
    return "";
  }
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) {
      return String(args[index + 1] || "").trim();
    }
  }
  return "";
}
