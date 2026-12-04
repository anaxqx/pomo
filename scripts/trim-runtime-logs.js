const { readConfig } = require("../src/core/config");
const { maintainRuntimeLogs } = require("../src/core/runtime-log-maintenance");
const { initializeCandidateEnvironment } = require("../src/core/candidate-environment");

initializeCandidateEnvironment({ live: process.argv.includes("--live") });
const config = readConfig();
const results = maintainRuntimeLogs({
  logDir: config.runtimeLogDir,
  maxBytes: config.runtimeLogMaxBytes,
  keepBytes: config.runtimeLogKeepBytes,
});

if (!results.length) {
  console.log("[cyberboss] runtime logs already within limits");
}
