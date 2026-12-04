// Drives Clawd on Desk (the desktop pet) from cyberboss state (D61).
//
// Every tick this builds the same payload GET /api/pet-state serves — via the
// same buildPetState call and the same service/observer instances, so there is
// no second code path — maps it through clawd-state-map, and POSTs the result
// to Clawd's local state endpoint as a registered custom agent.
//
// It owns nothing and demands nothing:
// - Clawd not installed or not running → ~/.clawd/runtime.json is missing or
//   the POST fails; the bridge stays silently dormant and rechecks each tick.
// - The bridge stopping (crash, restart, laptop shut) → Clawd's own stale
//   decay and mouse-idle sleep take over. No state here needs recovering.
// - Posts happen only on state change plus a keep-alive repost, not per tick.
//
// Registration is stored in
// ~/.clawd/clawd-prefs.json and is read from there rather than re-derived, so
// this file has no copy of Clawd's hashing scheme.

const fs = require("fs");
const os = require("os");
const path = require("path");

const { buildPetState, POLL_SECONDS } = require("./pet-state");
const { mapPetStateToClawd, mapMomentToClawd } = require("../services/clawd-state-map");
const { onProactiveMessage, onDayWrapped } = require("../core/pet-events");

const CLAWD_DIR = path.join(os.homedir(), ".clawd");
const RUNTIME_FILE = path.join(CLAWD_DIR, "runtime.json");
// The packaged app keeps prefs in the Electron userData dir; ~/.clawd/ holds
// only runtime/queue files there. A source checkout uses ~/.clawd/ for both,
// so that stays as the fallback. First existing file wins.
const PREFS_CANDIDATES = [
  path.join(os.homedir(), "Library/Application Support/clawd-on-desk/clawd-prefs.json"),
  path.join(CLAWD_DIR, "clawd-prefs.json"),
];
const SHIM_PROCESS_NAME = "cyberboss-agent";
const SESSION_ID = "cyberboss";
// Reposting the same state is only needed to outlive Clawd's own staleness
// sweep, which decays a silent `working` agent after 5 minutes. It must stay
// comfortably longer than Clawd's 60s mouse-idle sleep, or every repost would
// wake a pet that just nodded off and the two layers would fight (D63).
const KEEPALIVE_MS = 4 * 60 * 1000;
const LOG_SUPPRESS_MS = 10 * 60 * 1000;
// After a 204 (not registered / disabled in Clawd) there is nothing to do but
// wait for a human to change Clawd's settings, so back off instead of posting
// every tick forever. Short enough that registering feels immediate.
const REJECTED_BACKOFF_MS = 60 * 1000;

function startClawdBridge({ service, deviceObserver = null, now = () => new Date() } = {}) {
  if (!service) throw new Error("clawd bridge requires the time manager service");

  let lastPosted = null;
  let lastPostedAt = 0;
  let agentId = null;
  let lastAnnouncedAgentId = null;
  let holdUntil = 0; // a moment blip is on screen
  let backoffUntil = 0; // Clawd rejected us; waiting on a settings change
  let lastTaskLabel = null; // for detecting a task switch
  let lastLogKey = "";
  let lastLoggedAt = 0;

  const log = (key, message) => {
    // One line when a condition appears, silence while it persists (D38).
    const nowMs = Date.now();
    if (key === lastLogKey && nowMs - lastLoggedAt < LOG_SUPPRESS_MS) return;
    lastLogKey = key;
    lastLoggedAt = nowMs;
    console.log(`[clawd-bridge] ${message}`);
  };

  const tick = async () => {
    if (Date.now() < holdUntil || Date.now() < backoffUntil) return;
    const port = readRuntimePort();
    if (!port) {
      lastPosted = null; // Clawd restarts fresh; do not suppress the first post.
      return;
    }
    if (!agentId) {
      agentId = readRegisteredAgentId();
      if (!agentId) {
        log("unregistered", `no ${SHIM_PROCESS_NAME} entry in Clawd prefs; register apps/clawd-bridge/cyberboss-agent in Clawd settings`);
        return;
      }
      // Announce once per distinct id — a 204/re-read loop re-resolves the
      // same id every tick and must not alternate log keys past suppression.
      if (agentId !== lastAnnouncedAgentId) {
        lastAnnouncedAgentId = agentId;
        log("registered", `driving Clawd on port ${port} as ${agentId}`);
      }
    }

    const petState = buildPetState({ service, deviceObserver, now });

    // A task switch is visible in the polled state rather than as an event:
    // the running session's label changed. Only a switch *between* two named
    // tasks counts — starting the first one and stopping the last are already
    // told by the mood mapping, and would otherwise blip on every start.
    const label = petState.timer?.state === "running" ? (petState.timer.label || "") : "";
    const switched = Boolean(label && lastTaskLabel && label !== lastTaskLabel);
    lastTaskLabel = label || null;
    if (switched && await playMoment(port, { type: "task_switched" })) return;

    const mapped = mapPetStateToClawd(petState, Date.now());
    if (!mapped) return;
    if (mapped.state === lastPosted && Date.now() - lastPostedAt < KEEPALIVE_MS) return;
    await postState(port, mapped.state, mapped.event);
  };

  /** Post one moment blip and hold the mood mapping off for its duration. */
  const playMoment = async (port, moment) => {
    const mapped = mapMomentToClawd(moment);
    if (!mapped) return false;
    const posted = await postState(port, mapped.state, mapped.event);
    if (posted) holdUntil = Date.now() + mapped.holdMs;
    return posted;
  };

  const postState = async (port, state, event) => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/state`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_id: agentId, session_id: SESSION_ID, state, event }),
        signal: AbortSignal.timeout(3000),
      });
      if (response.status === 200) {
        lastPosted = state;
        lastPostedAt = Date.now();
        return true;
      }
      if (response.status === 204) {
        // Disabled or unrecognized id: prefs may have changed under us.
        agentId = null;
        backoffUntil = Date.now() + REJECTED_BACKOFF_MS;
        log("rejected", "Clawd answered 204 (agent disabled or unrecognized); re-reading prefs");
      } else {
        log(`status-${response.status}`, `Clawd answered ${response.status} for state=${state}`);
      }
    } catch (error) {
      // Stale runtime.json (Clawd quit uncleanly) lands here; stay quiet and
      // let the next tick re-read the port.
      lastPosted = null;
      log("unreachable", `Clawd unreachable on port ${port}: ${error?.message || error}`);
    }
    return false;
  };

  // Moments that are not visible in the polled state (D62/D63). Each is one
  // bounded blip: it adds no contact and consumes no budget — a mirrored
  // message already spent its own — and the mood mapping resumes after the
  // hold. Nothing is ever queued: with no Clawd running there is no blip, and
  // a missed moment is simply missed rather than replayed later.
  const playIfLive = (moment) => {
    const port = readRuntimePort();
    if (!port || !agentId) return;
    void playMoment(port, moment);
  };

  const unsubscribers = [
    onProactiveMessage((event) => playIfLive({ type: "proactive_message", alert: event?.alert === true })),
    onDayWrapped(() => playIfLive({ type: "day_wrapped" })),
  ];

  const timer = setInterval(() => {
    tick().catch((error) => log("tick-error", `tick failed: ${error?.message || error}`));
  }, POLL_SECONDS * 1000);
  timer.unref?.();
  return {
    stop: () => {
      clearInterval(timer);
      for (const unsubscribe of unsubscribers) unsubscribe();
    },
  };
}

function readRuntimePort() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RUNTIME_FILE, "utf8"));
    const port = Number(parsed?.port);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

function readRegisteredAgentId() {
  for (const prefsFile of PREFS_CANDIDATES) {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
      const applications = Array.isArray(parsed?.customApplications) ? parsed.customApplications : [];
      const entry = applications.find((application) => application?.processName === SHIM_PROCESS_NAME);
      if (typeof entry?.id === "string" && entry.id) return entry.id;
    } catch {
      // fall through to the next candidate
    }
  }
  return null;
}

module.exports = { startClawdBridge };
