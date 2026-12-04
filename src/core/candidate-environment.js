const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");

const projectRoot = path.resolve(__dirname, "..", "..");
const reserved = new Set([
  "HOME", "STATE_DIR", "WORKSPACE_ROOT", "CODEX_ENDPOINT", "SESSIONS_FILE",
  "CODEX_ACCESS_MODE", "CLAUDE_EXTRA_ARGS", "CLAUDE_PERMISSION_MODE",
  "ACTIVE_CONTEXT_FILE", "ASSISTANT_HANDOFF_FILE", "IDENTITY_FILE",
  "GOALS_DIR", "HABITS_FILE", "LIFE_SYSTEM_FILE", "TIME_MANAGER_DAILY_NOTES_DIR",
  "CHECKIN_WORKSPACE", "TIME_MANAGER_WORKSPACE",
]);

function initializeCandidateEnvironment({ live = false, env = process.env, root = projectRoot } = {}) {
  const stateBase = ownDirectory(root, ".state");
  const stateDir = ownDirectory(stateBase, live ? "live" : "demo");
  const workspaceRoot = ownDirectory(stateDir, "workspace");
  const userConfig = live ? readCandidateConfig(stateDir) : {};

  // Legacy internal config keys remain usable by the original services. Only
  // this launch's explicit POMO settings can supply values at the CLI boundary.
  for (const key of Object.keys(env)) {
    if (key.startsWith("CYBERBOSS_")) delete env[key];
    if (live && key.startsWith("POMO_")) userConfig[key] = env[key];
  }
  for (const [key, value] of Object.entries(userConfig)) {
    const match = /^POMO_([A-Z0-9_]+)$/.exec(key);
    if (match && !reserved.has(match[1])) env[`CYBERBOSS_${match[1]}`] = value;
  }
  env.CYBERBOSS_STATE_DIR = stateDir;
  env.CYBERBOSS_HOME = root;
  env.CYBERBOSS_WORKSPACE_ROOT = workspaceRoot;
  env.CYBERBOSS_TIME_MANAGER_HOST = "127.0.0.1";
  env.CYBERBOSS_OBSERVER_HOST = "127.0.0.1";
  env.CYBERBOSS_ENABLE_LOCATION_SERVER = "false";
  env.CYBERBOSS_CLAWD_BRIDGE = "false";
  env.CYBERBOSS_DESKTOP_PET = "off";
  env.CYBERBOSS_RUNTIME_WATCHDOG = "false";
  env.CYBERBOSS_IDENTITY_FILE = "";
  env.CYBERBOSS_GOALS_DIR = ownDirectory(stateDir, "goals");
  env.CYBERBOSS_HABITS_FILE = path.join(stateDir, "habits.md");
  env.CYBERBOSS_LIFE_SYSTEM_FILE = path.join(stateDir, "life-system.json");
  env.CYBERBOSS_TIME_MANAGER_DAILY_NOTES_DIR = ownDirectory(stateDir, "daily-notes");
  env.CYBERBOSS_TOOL_COMPACT_CATALOG ??= "true";
  env.CYBERBOSS_ENABLE_TIME_MANAGER_POLLER ??= "false";
  if (!live) env.CYBERBOSS_CHANNEL = "offline";
  if (!live || !/^(true|1|yes|on)$/i.test(env.CYBERBOSS_ENABLE_HEALTH || "")) {
    delete env.CYBERBOSS_GOOGLE_HEALTH_CLIENT_ID;
    delete env.CYBERBOSS_GOOGLE_HEALTH_CLIENT_SECRET;
  }
  return { live, stateDir, workspaceRoot };
}

function readCandidateConfig(stateDir) {
  const file = path.join(stateDir, "config.env");
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error("Candidate configuration must be a regular file.");
    return parseEnv(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function ownDirectory(parent, name) {
  const directory = path.join(parent, name);
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (!fs.lstatSync(directory).isDirectory()) throw new Error("Candidate state needs regular directories.");
  return directory;
}

function candidateRuntimeEnvironment(config, provider) {
  if (!config.candidateLive) return process.env;
  const profile = ownDirectory(config.stateDir, provider);
  const home = ownDirectory(profile, "home");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: ownDirectory(home, ".config"),
    XDG_DATA_HOME: ownDirectory(home, ".local"),
    XDG_CACHE_HOME: ownDirectory(home, ".cache"),
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (provider === "codex") {
    const authPath = path.join(profile, "auth.json");
    try {
      const auth = fs.lstatSync(authPath);
      if (!auth.isFile() || auth.nlink !== 1) throw new Error("Use a fresh credential file in the candidate Codex profile.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    env.CODEX_HOME = profile;
  } else {
    env.CLAUDE_CONFIG_DIR = profile;
    env.DISABLE_AUTOUPDATER = "1";
    env.DISABLE_TELEMETRY = "1";
    if (process.env.CYBERBOSS_CLAUDE_API_KEY) env.ANTHROPIC_API_KEY = process.env.CYBERBOSS_CLAUDE_API_KEY;
  }
  return env;
}

function resolveCandidateFile(config, filePath, ...roots) {
  const absolute = path.resolve(filePath);
  if (!config.candidateMode) return absolute;
  const canonical = fs.realpathSync(absolute);
  const inAllowedRoot = roots.some((root) => {
    if (!root) return false;
    const relative = path.relative(path.resolve(root), canonical);
    return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
  if (!inAllowedRoot || !fs.statSync(canonical).isFile()) {
    throw new Error("Choose a file from the candidate workspace or its published inbox.");
  }
  return canonical;
}

module.exports = { candidateRuntimeEnvironment, initializeCandidateEnvironment, ownDirectory, projectRoot, resolveCandidateFile };
