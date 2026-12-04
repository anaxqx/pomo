#!/usr/bin/env node
// Pomo macOS observer.
//
// Samples a fixed, low-sensitivity signal set and sends one snapshot to the
// observer endpoint when explicitly run.
//
// Privacy contract:
// - never screenshots, never reads screen text, never reads keystrokes,
//   clipboard, URLs, window titles, file names, or project paths;
// - the Wi-Fi SSID is never read or sent: the default gateway's MAC address is
//   salted-hashed locally and matched against a user-supplied map, so what
//   leaves this process is at most the word "home" / "campus" / "mobile";
// - the frontmost application is NOT collected in phase 1.
//
// Every signal below was verified on macOS 25.5 (Darwin 25.5.0):
//   ioreg -c IOHIDSystem            -> HIDIdleTime          (~40ms, no TCC prompt)
//   ioreg -n Root -d1 -k IOConsoleUsers -> lock state       (~40ms, no TCC prompt)
//   pmset -g assertions             -> coreaudiod activity  (~12ms)
//   pmset -g ps                     -> power source/battery (~10ms)
//   route -n get default + arp      -> gateway MAC          (~20ms)
//   pgrep -x screensharingd        -> remote-control session (~10ms)
// `pmset -g log` (display on/off history) was measured at ~4.1s and is
// deliberately NOT polled. Display state comes from a compiled CGDisplayIsAsleep
// helper: the ioreg routes were disproved against a full night of real data.

const { execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const OBSERVER_VERSION = "0.1.0";
const SCHEMA_VERSION = 1;
const DEFAULT_INTERVAL_SECONDS = 30;
const EXEC_TIMEOUT_MS = 3000;
// Undelivered snapshots per machine. The cap is configurable per device.
// 20000 samples is about a week at 30s and a few MB of JSON.
const DEFAULT_MAX_QUEUE = 20000;
const DEFAULT_STATE_DIR = path.resolve(__dirname, "..", "..", ".state", "device-observer");

function loadOptions(argv = process.argv.slice(2), env = process.env) {
  const flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      continue;
    }
    const [name, inline] = arg.slice(2).split("=");
    flags.set(name, inline !== undefined ? inline : argv[index + 1] || "");
  }
  const identityFile = String(flags.get("identity-file") || env.POMO_OBSERVER_IDENTITY_FILE
    || path.join(DEFAULT_STATE_DIR, "device-observer.json")).trim();
  const identity = resolveDeviceIdentity({
    identityFile,
    requestedId: String(flags.get("device-id") || env.POMO_OBSERVER_DEVICE_ID || "").trim(),
  });
  return {
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    identityFile,
    endpoint: String(flags.get("endpoint") || env.POMO_OBSERVER_ENDPOINT || "http://127.0.0.1:4427/observer/ingest").trim(),
    token: String(flags.get("token") || env.POMO_OBSERVER_TOKEN || "").trim(),
    intervalSeconds: normalizePositive(flags.get("interval") || env.POMO_OBSERVER_INTERVAL_SECONDS, DEFAULT_INTERVAL_SECONDS),
    once: flags.has("once"),
    print: flags.has("print"),
    // Map of sha256(salt + gateway MAC) -> "home" | "campus" | "mobile".
    networkMapFile: String(flags.get("network-map") || env.POMO_OBSERVER_NETWORK_MAP_FILE || "").trim(),
    networkSalt: String(env.POMO_OBSERVER_NETWORK_SALT || "pomo-observer").trim(),
    queueFile: String(flags.get("queue-file") || env.POMO_OBSERVER_QUEUE_FILE
      || path.join(DEFAULT_STATE_DIR, "observer-queue.json")).trim(),
    maxQueue: normalizePositive(flags.get("max-queue") || env.POMO_OBSERVER_MAX_QUEUE, DEFAULT_MAX_QUEUE),
  };
}

/**
 * Resolve a stable per-machine identity.
 *
 * Use a generic label or a label chosen by the operator. The random id is
 * stored locally so device timelines can remain separate without sending a
 * hostname, hardware identifier, or account identifier.
 */
function resolveDeviceIdentity({ identityFile, requestedId = "" }) {
  let stored = null;
  try {
    stored = JSON.parse(fs.readFileSync(identityFile, "utf8"));
  } catch {
    stored = null;
  }

  const normalizedRequest = normalizeDeviceId(requestedId);
  if (stored && normalizeDeviceId(stored.device_id)) {
    const identity = {
      deviceId: normalizeDeviceId(stored.device_id),
      displayName: String(stored.display_name || "").trim() || "mac",
    };
    // An explicit --device-id renames the machine without re-minting its id,
    // so history recorded under the old label stays attached to this device.
    if (normalizedRequest && normalizedRequest !== identity.displayName) {
      identity.displayName = normalizedRequest;
      writeIdentity(identityFile, identity);
    }
    return identity;
  }

  const identity = {
    deviceId: `dev_${crypto.randomBytes(8).toString("hex")}`,
    displayName: normalizedRequest || "mac",
  };
  writeIdentity(identityFile, identity);
  return identity;
}

function writeIdentity(identityFile, identity) {
  try {
    fs.mkdirSync(path.dirname(identityFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(identityFile, `${JSON.stringify({
      device_id: identity.deviceId,
      display_name: identity.displayName,
    }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.error(`[observer] failed to persist device identity: ${error.message}`);
  }
}

function normalizeDeviceId(value) {
  const text = String(value || "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(text) ? text : "";
}

// ---------------------------------------------------------------------------
// Signal collection
// ---------------------------------------------------------------------------

function run(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? "" : String(stdout || ""));
    });
  });
}

async function readIdleSeconds() {
  const output = await run("/usr/sbin/ioreg", ["-c", "IOHIDSystem"]);
  const match = output.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  if (!match) {
    return null;
  }
  return Math.round(Number(match[1]) / 1e9);
}

async function readScreenLocked() {
  const output = await run("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-k", "IOConsoleUsers"]);
  if (!output.includes("IOConsoleUsers")) {
    return null;
  }
  // The key is present only while the screen is actually locked; an unlocked
  // console simply omits it, which is why absence means "unlocked" here.
  const match = output.match(/"CGSSessionScreenIsLocked"\s*=\s*(Yes|No)/);
  if (match) {
    return match[1] === "Yes";
  }
  return output.includes("kCGSSessionOnConsoleKey\"=Yes") ? false : null;
}

const DISPLAY_HELPER_PATH = path.join(__dirname, "helper", "display-state");

async function readDisplayState() {
  // The Swift helper uses CGDisplayIsAsleep. Without it display state is unknown.
  if (!fs.existsSync(DISPLAY_HELPER_PATH)) {
    return "unknown";
  }
  const output = (await run(DISPLAY_HELPER_PATH, [])).trim();
  return output === "on" || output === "off" ? output : "unknown";
}

async function readAudioActive() {
  const output = await run("/usr/bin/pmset", ["-g", "assertions"]);
  if (!output) {
    return null;
  }
  // coreaudiod holds a sleep assertion per active audio context; no assertion
  // means nothing is playing or recording. It cannot tell playback from mic,
  // and it never reveals which app or what content.
  return /pid \d+\(coreaudiod\)/.test(output);
}

async function readRemoteSession() {
  // Remote input also resets the idle timer. Check only for the screen sharing
  // process so remote input can be distinguished from physical presence.
  const output = await run("/usr/bin/pgrep", ["-x", "screensharingd"]);
  return output.trim().length > 0;
}

async function readPower() {
  const output = await run("/usr/bin/pmset", ["-g", "ps"]);
  if (!output) {
    return { powerSource: "unknown", batteryPercent: null };
  }
  const powerSource = /AC Power/i.test(output) ? "ac" : (/Battery Power/i.test(output) ? "battery" : "unknown");
  const match = output.match(/(\d{1,3})%/);
  return {
    powerSource,
    batteryPercent: match ? Math.min(100, Number(match[1])) : null,
  };
}

async function readNetworkContext({ networkMapFile, networkSalt }) {
  const route = await run("/sbin/route", ["-n", "get", "default"]);
  const gateway = (route.match(/gateway:\s*([\d.]+)/) || [])[1];
  if (!gateway) {
    return "unknown";
  }
  const arp = await run("/usr/sbin/arp", ["-n", gateway]);
  const mac = (arp.match(/at\s+([0-9a-f:]{11,17})\s/i) || [])[1];
  if (!mac) {
    return "unknown";
  }
  const fingerprint = crypto.createHash("sha256").update(`${networkSalt}:${mac.toLowerCase()}`).digest("hex").slice(0, 16);
  if (!networkMapFile) {
    return "unknown";
  }
  try {
    const map = JSON.parse(fs.readFileSync(networkMapFile, "utf8"));
    const label = String(map?.[fingerprint] || "").toLowerCase();
    return ["home", "campus", "mobile"].includes(label) ? label : "unknown";
  } catch {
    return "unknown";
  }
}

async function collectSnapshot(options) {
  const [idleSeconds, screenLocked, displayState, audioActive, power, networkContext, remoteSession] = await Promise.all([
    readIdleSeconds(),
    readScreenLocked(),
    readDisplayState(),
    readAudioActive(),
    readPower(),
    readNetworkContext(options),
    readRemoteSession(),
  ]);
  return {
    schema_version: SCHEMA_VERSION,
    device_id: options.deviceId,
    display_name: options.displayName,
    device_kind: "mac",
    observer_version: OBSERVER_VERSION,
    captured_at: new Date().toISOString(),
    signals: {
      idle_seconds: idleSeconds,
      screen_locked: screenLocked,
      display_state: displayState,
      audio_active: audioActive,
      power_source: power.powerSource,
      battery_percent: power.batteryPercent,
      network_context: networkContext,
      remote_session: remoteSession,
    },
  };
}

// ---------------------------------------------------------------------------
// Delivery (offline-tolerant)
// ---------------------------------------------------------------------------

function loadQueue(queueFile, maxQueue = DEFAULT_MAX_QUEUE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    return Array.isArray(parsed) ? parsed.slice(-maxQueue) : [];
  } catch {
    return [];
  }
}

function saveQueue(queueFile, queue, maxQueue = DEFAULT_MAX_QUEUE) {
  try {
    fs.mkdirSync(path.dirname(queueFile), { recursive: true, mode: 0o700 });
    if (queue.length > maxQueue) {
      // Say it out loud. A queue that overflows is lost history, and the whole
      // point of the queue is that history is not lost quietly.
      console.error(`[observer] queue overflow: dropping ${queue.length - maxQueue} oldest snapshots (cap ${maxQueue})`);
    }
    fs.writeFileSync(queueFile, JSON.stringify(queue.slice(-maxQueue)), { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.error(`[observer] failed to persist queue: ${error.message}`);
  }
}

async function post(endpoint, token, snapshot) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(snapshot),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error(`bridge responded ${response.status}`);
  }
  return response.json().catch(() => ({}));
}

async function flush(options, queue) {
  // The local timeline must survive a bridge outage, so undelivered snapshots
  // are replayed in order rather than dropped.
  while (queue.length) {
    const next = queue[0];
    await post(options.endpoint, options.token, next);
    queue.shift();
  }
}

async function tick(options, queue) {
  const snapshot = await collectSnapshot(options);
  if (options.print) {
    console.log(JSON.stringify(snapshot, null, 2));
  }
  queue.push(snapshot);
  try {
    await flush(options, queue);
    return { delivered: true, pending: queue.length };
  } catch (error) {
    saveQueue(options.queueFile, queue, options.maxQueue);
    return { delivered: false, pending: queue.length, error: error.message };
  }
}

async function main() {
  const options = loadOptions();
  if (!options.token && !options.print) {
    console.error("[observer] POMO_OBSERVER_TOKEN is required (or use --once --print for a local dry run)");
    process.exitCode = 2;
    return;
  }
  if (options.print && (options.once || !options.token)) {
    console.log(JSON.stringify(await collectSnapshot(options), null, 2));
    return;
  }

  const queue = loadQueue(options.queueFile, options.maxQueue);
  console.log(`[observer] device=${options.displayName} (${options.deviceId}) endpoint=${options.endpoint} interval=${options.intervalSeconds}s pending=${queue.length}`);

  const runOnce = async () => {
    const result = await tick(options, queue);
    if (!result.delivered) {
      console.error(`[observer] delivery failed (pending=${result.pending}): ${result.error}`);
    }
  };

  await runOnce();
  if (options.once) {
    return;
  }
  setInterval(() => {
    runOnce().catch((error) => console.error(`[observer] tick failed: ${error.message}`));
  }, options.intervalSeconds * 1000);
}

function normalizePositive(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : fallback;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[observer] fatal: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  collectSnapshot,
  loadOptions,
  resolveDeviceIdentity,
  readIdleSeconds,
  readScreenLocked,
  readDisplayState,
  readAudioActive,
  readNetworkContext,
  readRemoteSession,
  OBSERVER_VERSION,
  SCHEMA_VERSION,
};
