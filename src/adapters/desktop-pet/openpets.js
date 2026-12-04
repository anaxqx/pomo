// OpenPets desktop-pet adapter (protocol confirmed from alvinunreal/openpets,
// MIT, packages/client/src/{protocol,index}.ts and docs/ipc.md @ main).
//
// Transport facts this file depends on:
// - the desktop app writes a discovery file with an endpoint plus a token;
//   on macOS at ~/Library/Application Support/OpenPets/runtime/ipc.json;
// - the endpoint is a unix socket path, or "tcp://host:port";
// - a request is one JSON object terminated by \n, max 16KB, protocol v1,
//   shaped { id, version, token, method, params };
// - a response is { ok: true, ... } or { ok: false, error, code }.
//
// We speak the protocol directly instead of depending on @open-pets/client
// because that package is ESM-only and this codebase is CommonJS. The wire
// contract above is the only coupling; nothing else about OpenPets leaks past
// this file.

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const PROTOCOL = "openpets-ipc";
const PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 16 * 1024;
const CONNECT_TIMEOUT_MS = 2000;
const RESPONSE_TIMEOUT_MS = 3000;

// Closed set from packages/client/src/protocol.ts. Sending anything else is
// rejected client-side by OpenPets, so the semantic layer must map into it.
const OPENPETS_REACTIONS = new Set([
  "idle",
  "thinking",
  "working",
  "editing",
  "running",
  "testing",
  "waiting",
  "waving",
  "success",
  "error",
  "celebrating",
]);

const SESSION_NONCE = crypto.randomUUID();

function resolveDiscoveryFilePath(env = process.env) {
  if (env.OPENPETS_DISCOVERY_FILE) {
    return env.OPENPETS_DISCOVERY_FILE;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "OpenPets", "runtime", "ipc.json");
  }
  if (process.platform === "win32") {
    return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "OpenPets", "runtime", "ipc.json");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "OpenPets", "runtime", "ipc.json");
}

function readDiscovery(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  if (raw.length > 8 * 1024) {
    throw new Error("openpets discovery file is implausibly large");
  }
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.protocol !== PROTOCOL || Number(parsed.protocolVersion) !== PROTOCOL_VERSION) {
    throw new Error("openpets discovery file has an unexpected protocol");
  }
  const endpoint = typeof parsed.endpoint === "string" ? parsed.endpoint.trim() : "";
  const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
  if (!endpoint || !token) {
    throw new Error("openpets discovery file is missing endpoint or token");
  }
  return { endpoint, token, appVersion: parsed.appVersion || "", pid: parsed.pid || 0 };
}

function connectionTarget(endpoint) {
  if (endpoint.startsWith("tcp://")) {
    const url = new URL(endpoint);
    // Only loopback: a desktop pet command must never cross the network.
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      throw new Error("openpets tcp endpoint is not loopback");
    }
    return { host: url.hostname, port: Number(url.port) };
  }
  return { path: endpoint };
}

function sendRequest(discovery, method, params) {
  return new Promise((resolve, reject) => {
    const payload = `${JSON.stringify({
      id: crypto.randomUUID(),
      version: PROTOCOL_VERSION,
      token: discovery.token,
      method,
      params,
    })}\n`;
    if (Buffer.byteLength(payload) > MAX_MESSAGE_BYTES) {
      reject(new Error("openpets request exceeds the 16KB protocol limit"));
      return;
    }

    let socket = null;
    try {
      socket = net.connect(connectionTarget(discovery.endpoint));
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    let buffer = "";
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      if (error) {
        reject(error);
        return;
      }
      resolve(value);
    };

    socket.setTimeout(CONNECT_TIMEOUT_MS, () => finish(new Error("openpets connection timed out")));
    const responseTimer = setTimeout(() => finish(new Error("openpets response timed out")), RESPONSE_TIMEOUT_MS);
    responseTimer.unref?.();

    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.write(payload);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        if (buffer.length > MAX_MESSAGE_BYTES) {
          finish(new Error("openpets response exceeds the protocol limit"));
        }
        return;
      }
      clearTimeout(responseTimer);
      let parsed = null;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch (error) {
        finish(new Error("openpets response was not valid JSON"));
        return;
      }
      if (!parsed || parsed.ok !== true) {
        const error = new Error(String(parsed?.error || "openpets request failed"));
        error.code = String(parsed?.code || "unknown");
        finish(error);
        return;
      }
      finish(null, parsed);
    });
    socket.once("error", (error) => {
      clearTimeout(responseTimer);
      finish(error);
    });
  });
}

/**
 * Adapter surface used by the semantic layer. Every method resolves to a plain
 * result or throws; callers are expected to degrade rather than retry hard,
 * because a missing desktop app is a normal state, not an error condition.
 */
function createOpenPetsAdapter({ petId = "", discoveryFile = "" } = {}) {
  const filePath = discoveryFile || resolveDiscoveryFilePath();
  let lease = null;

  function discovery() {
    return readDiscovery(filePath);
  }

  async function ensureLease(current) {
    // Leases exist so multiple agents do not fight over one window. Commands
    // without a lease target the default pet; we only take one when a specific
    // pet is configured or the app asked for it.
    if (!petId) {
      return null;
    }
    const nowMs = Date.now();
    if (lease && lease.expiresAtMs - nowMs > 3000) {
      return lease.leaseId;
    }
    if (lease) {
      try {
        const beat = await sendRequest(current, "lease.heartbeat", { leaseId: lease.leaseId });
        lease = { leaseId: beat.leaseId || lease.leaseId, expiresAtMs: Number(beat.expiresAt) || nowMs + 15000 };
        return lease.leaseId;
      } catch {
        lease = null;
      }
    }
    const acquired = await sendRequest(current, "lease.acquire", {
      requestedPetId: petId,
      clientPid: process.pid,
      sessionNonce: SESSION_NONCE,
    });
    if (!acquired?.leaseId) {
      return null;
    }
    lease = { leaseId: acquired.leaseId, expiresAtMs: Number(acquired.expiresAt) || nowMs + 15000 };
    return lease.leaseId;
  }

  return {
    id: "openpets",
    describe() {
      return { id: "openpets", discoveryFile: filePath, petId: petId || null };
    },
    isAvailable() {
      try {
        return fs.existsSync(filePath);
      } catch {
        return false;
      }
    },
    supportsReaction(reaction) {
      return OPENPETS_REACTIONS.has(String(reaction || ""));
    },
    async status() {
      const current = discovery();
      const leaseId = await ensureLease(current);
      return sendRequest(current, "status", { leaseId: leaseId || undefined });
    },
    async react(reaction) {
      if (!OPENPETS_REACTIONS.has(reaction)) {
        throw new Error(`unsupported openpets reaction: ${reaction}`);
      }
      const current = discovery();
      const leaseId = await ensureLease(current);
      return sendRequest(current, "pet.react", { reaction, leaseId: leaseId || undefined });
    },
    async say(message, reaction = "") {
      const current = discovery();
      const leaseId = await ensureLease(current);
      return sendRequest(current, "pet.say", {
        message,
        reaction: reaction && OPENPETS_REACTIONS.has(reaction) ? reaction : undefined,
        leaseId: leaseId || undefined,
      });
    },
    async release() {
      if (!lease) {
        return;
      }
      const held = lease.leaseId;
      lease = null;
      try {
        await sendRequest(discovery(), "lease.release", { leaseId: held });
      } catch {
        // Releasing is best effort; the app expires leases after 15s anyway.
      }
    },
  };
}

module.exports = {
  OPENPETS_REACTIONS,
  createOpenPetsAdapter,
  resolveDiscoveryFilePath,
};
