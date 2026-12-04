const fs = require("fs");
const path = require("path");

const DEFAULT_LOG_NAMES = [
  "cyberboss.log",
  "cyberboss.err.log",
  "shared-app-server.log",
  "observer.log",
  "observer.err.log",
];

function maintainRuntimeLogs({ logDir, maxBytes, keepBytes, logNames = DEFAULT_LOG_NAMES, logger = console }) {
  const results = [];
  for (const name of logNames) {
    const filePath = path.join(logDir, name);
    const result = trimFileInPlace(filePath, { maxBytes, keepBytes });
    if (!result.trimmed) {
      continue;
    }
    results.push({ name, ...result });
    logger.log(
      `[cyberboss] log maintenance trimmed ${name} from ${result.beforeBytes}B to ${result.afterBytes}B`
    );
  }
  return results;
}

function trimFileInPlace(filePath, { maxBytes, keepBytes }) {
  const maximum = normalizePositiveInteger(maxBytes, 10 * 1024 * 1024);
  const retained = Math.min(maximum, normalizePositiveInteger(keepBytes, 2 * 1024 * 1024));
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { trimmed: false, beforeBytes: 0, afterBytes: 0 };
  }
  if (!stat.isFile() || stat.size <= maximum) {
    return { trimmed: false, beforeBytes: stat.size, afterBytes: stat.size };
  }

  const handle = fs.openSync(filePath, "r+");
  try {
    const buffer = Buffer.alloc(retained);
    const position = Math.max(0, stat.size - retained);
    const bytesRead = fs.readSync(handle, buffer, 0, retained, position);
    let start = 0;
    const firstNewline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (position > 0 && firstNewline >= 0) {
      start = firstNewline + 1;
    }
    const tail = buffer.subarray(start, bytesRead);
    fs.ftruncateSync(handle, 0);
    fs.writeSync(handle, tail, 0, tail.length, 0);
    fs.fsyncSync(handle);
    return { trimmed: true, beforeBytes: stat.size, afterBytes: tail.length };
  } finally {
    fs.closeSync(handle);
  }
}

function startRuntimeLogMaintenance(config, logger = console) {
  const options = {
    logDir: config.runtimeLogDir,
    maxBytes: config.runtimeLogMaxBytes,
    keepBytes: config.runtimeLogKeepBytes,
    logger,
  };
  maintainRuntimeLogs(options);
  const intervalMs = normalizePositiveInteger(config.runtimeLogMaintenanceMinutes, 360) * 60_000;
  const timer = setInterval(() => {
    try {
      maintainRuntimeLogs(options);
    } catch (error) {
      logger.error(`[cyberboss] log maintenance failed: ${error.message}`);
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function normalizePositiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
}

module.exports = {
  maintainRuntimeLogs,
  startRuntimeLogMaintenance,
  trimFileInPlace,
};
