// LAN ingest endpoint for macOS observers (docs/DESIGN-desktop-presence.md).
//
// Kept separate from the Time Manager UI server on :4426 because that server is
// deliberately unauthenticated loopback-only, while this one may need to accept
// snapshots from a second machine (lab iMac -> MacBook). Same shape as the
// whereabouts location ingest server: bearer token, tiny JSON body, no cookies,
// no CORS, nothing served back except an ack.

const http = require("http");
const { URL } = require("url");

const MAX_BODY_BYTES = 16 * 1024;

function createObserverIngestServer({ service, token, onAccepted = null }) {
  const normalizedToken = String(token || "").trim();
  const acceptedCallback = typeof onAccepted === "function" ? onAccepted : null;

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");

      if (req.method === "GET" && url.pathname === "/observer/healthz") {
        writeJson(res, 200, { ok: true, devices: service.listDevices().length });
        return;
      }

      if (req.method === "POST" && url.pathname === "/observer/ingest") {
        if (!isAuthorized(req.headers.authorization, normalizedToken)) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }
        let bodyText = "";
        try {
          bodyText = await readRawBody(req);
        } catch (error) {
          writeJson(res, 413, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(bodyText || "");
        } catch {
          writeJson(res, 400, { error: "request body must be valid JSON" });
          return;
        }
        let result = null;
        try {
          result = service.ingest(parsed);
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        if (acceptedCallback) {
          Promise.resolve(acceptedCallback(result)).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[cyberboss] observer accept callback failed: ${message}`);
          });
        }
        writeJson(res, 202, result);
        return;
      }

      writeJson(res, 404, { error: "not_found" });
    } catch (error) {
      writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

async function startObserverIngestServer({ service, token, host, port, onAccepted = null }) {
  if (!String(token || "").trim()) {
    throw new Error("observer ingest requires CYBERBOSS_OBSERVER_TOKEN");
  }
  const server = createObserverIngestServer({ service, token, onAccepted });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return server;
}

function parseObserverHosts(value) {
  const hosts = String(value || "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
  return hosts.length ? [...new Set(hosts)] : ["127.0.0.1"];
}

/**
 * Bind one listener per configured host, independently.
 *
 * Loopback serves this machine's own observer; a tailnet address serves the
 * other Mac from any network without exposing the port on whatever wifi is
 * nearby. They are separate listeners on purpose: a tailnet address that does
 * not exist yet (Tailscale still starting after a reboot) must not stop
 * loopback from working, so failures are reported per host and retried.
 */
async function startObserverIngestServers({ service, token, hosts, port, onAccepted = null, log = console }) {
  const wanted = parseObserverHosts(hosts);
  const bound = new Map();
  const pending = new Set(wanted);

  const attempt = async () => {
    for (const host of [...pending]) {
      try {
        const server = await startObserverIngestServer({ service, token, host, port, onAccepted });
        bound.set(host, server);
        pending.delete(host);
        log.log?.(`[cyberboss] observerServer=http://${host}:${port}`);
      } catch (error) {
        log.error?.(`[cyberboss] observer ingest could not bind ${host}:${port}: ${error.message}`);
      }
    }
  };

  await attempt();

  // Retry the stragglers rather than losing the second machine for the whole
  // uptime of the process.
  let retry = null;
  if (pending.size) {
    retry = setInterval(() => {
      if (!pending.size) {
        clearInterval(retry);
        retry = null;
        return;
      }
      void attempt();
    }, 60_000);
    retry.unref?.();
  }

  return {
    hosts: () => [...bound.keys()],
    async close() {
      if (retry) {
        clearInterval(retry);
        retry = null;
      }
      pending.clear();
      await Promise.all([...bound.values()].map((server) => new Promise((resolve) => server.close(resolve))));
      bound.clear();
    },
  };
}

function isAuthorized(authorization, token) {
  if (!token) {
    return false;
  }
  const header = String(authorization || "").trim();
  const prefix = "bearer ";
  if (!header.toLowerCase().startsWith(prefix)) {
    return false;
  }
  return timingSafeEqual(header.slice(prefix.length).trim(), token);
}

function timingSafeEqual(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res, statusCode, body) {
  const payload = JSON.stringify(body ?? {});
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

module.exports = {
  createObserverIngestServer,
  startObserverIngestServer,
  startObserverIngestServers,
  parseObserverHosts,
};
