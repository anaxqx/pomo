const fs = require("fs");
const path = require("path");

// Detects a wedged runtime that pid/readyz checks cannot see (e.g. the shared
// codex app-server keeps serving /readyz after a ChatGPT.app auto-update
// replaced its binary, while every turn fails with "invalid cwd: Operation not
// permitted"). After enough consecutive turn dispatch failures it kills the
// app-server and exits, so launchd KeepAlive relaunches the whole chain with
// the current binary. A persisted cooldown prevents restart loops when the
// failure has a cause a restart cannot fix.
//
// Failures that name a permission-denied workspace are not transient: that
// app-server instance will reject every later turn the same way, so waiting for
// the threshold only costs more unanswered messages. Those restart on the first
// occurrence; the cooldown still guards against restart loops.
const FATAL_REASON_PATTERNS = [
  /invalid cwd/i,
  /operation not permitted/i,
];

class RuntimeWatchdog {
  constructor({
    enabled = true,
    threshold = 5,
    cooldownMinutes = 30,
    stateFile = "",
    appServerPidFile = "",
    fatalReasonPatterns = FATAL_REASON_PATTERNS,
    logger = console,
    exit = (code) => process.exit(code),
    kill = (pid, signal) => process.kill(pid, signal),
    now = () => Date.now(),
  } = {}) {
    this.enabled = enabled !== false;
    this.threshold = Number.isInteger(threshold) && threshold > 0 ? threshold : 5;
    this.cooldownMs = (Number.isFinite(cooldownMinutes) && cooldownMinutes >= 0 ? cooldownMinutes : 30) * 60_000;
    this.stateFile = stateFile;
    this.appServerPidFile = appServerPidFile;
    this.fatalReasonPatterns = Array.isArray(fatalReasonPatterns) ? fatalReasonPatterns : [];
    this.logger = logger;
    this.exit = exit;
    this.kill = kill;
    this.now = now;
    this.consecutiveFailures = 0;
  }

  recordDispatchSuccess() {
    this.consecutiveFailures = 0;
  }

  recordDispatchFailure(reason = "") {
    if (!this.enabled) {
      return false;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures < this.threshold && !this.isFatalReason(reason)) {
      return false;
    }
    return this.restartRuntime(reason);
  }

  isFatalReason(reason = "") {
    const text = typeof reason === "string" ? reason : String(reason || "");
    return text ? this.fatalReasonPatterns.some((pattern) => pattern.test(text)) : false;
  }

  restartRuntime(reason = "") {
    const trigger = this.isFatalReason(reason)
      ? "unrecoverable turn dispatch failure"
      : `${this.consecutiveFailures} consecutive turn dispatch failures`;
    const lastRestartAt = this.readLastRestartAt();
    const elapsed = this.now() - lastRestartAt;
    if (lastRestartAt && elapsed < this.cooldownMs) {
      this.logger.error(
        `[cyberboss] runtime watchdog: ${trigger}, `
        + `but last self-restart was ${Math.round(elapsed / 60_000)}m ago (< ${Math.round(this.cooldownMs / 60_000)}m cooldown); not restarting`
      );
      return false;
    }
    this.writeLastRestartAt();
    this.killAppServer();
    this.logger.error(
      `[cyberboss] runtime watchdog: ${trigger} `
      + `(last: ${reason || "unknown"}); exiting so launchd relaunches the runtime`
    );
    this.exit(1);
    return true;
  }

  killAppServer() {
    if (!this.appServerPidFile) {
      return;
    }
    let pid = 0;
    try {
      pid = Number.parseInt(fs.readFileSync(this.appServerPidFile, "utf8").trim(), 10);
    } catch {
      return;
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      return;
    }
    try {
      this.kill(pid, "SIGTERM");
      this.logger.error(`[cyberboss] runtime watchdog: sent SIGTERM to shared app-server pid=${pid}`);
    } catch {
      // already gone
    }
    try {
      fs.rmSync(this.appServerPidFile, { force: true });
    } catch {
      // ignore
    }
  }

  readLastRestartAt() {
    if (!this.stateFile) {
      return 0;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      const value = Number(parsed?.lastRestartAt);
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  writeLastRestartAt() {
    if (!this.stateFile) {
      return;
    }
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, `${JSON.stringify({ lastRestartAt: this.now() })}\n`, "utf8");
    } catch {
      // ignore — cooldown persistence is best-effort
    }
  }
}

module.exports = { RuntimeWatchdog };
