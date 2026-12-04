const http = require("http");
const { URL } = require("url");

const MAX_BODY_BYTES = 4096;
const ALLOWED_FIELDS = new Set(["placeTag", "action", "timestamp", "capturedAt"]);
const ALLOWED_WEATHER_FIELDS = new Set(["risks", "timestamp", "capturedAt"]);
const ALLOWED_HABIT_FIELDS = new Set(["event", "timestamp", "capturedAt"]);
const PRECISE_LOCATION_FIELDS = new Set([
  "latitude",
  "longitude",
  "lat",
  "lng",
  "lon",
  "address",
  "centerLat",
  "centerLng",
  "horizontalAccuracy",
  "horizontalAccuracyMeters",
  "coordinates",
  "location",
  "postalAddress",
  "accuracy",
  "altitude",
  "speed",
  "course",
  "floor",
  "region",
  "geohash",
]);

function createSemanticLocationIngestServer({
  service,
  weatherRiskService = null,
  habitEventService = null,
  token,
  onAccepted = null,
  onWeatherRiskAccepted = null,
  onHabitEventAccepted = null,
}) {
  const normalizedToken = normalizeText(token);
  const acceptedCallback = typeof onAccepted === "function" ? onAccepted : null;
  const weatherAcceptedCallback = typeof onWeatherRiskAccepted === "function" ? onWeatherRiskAccepted : null;
  const habitAcceptedCallback = typeof onHabitEventAccepted === "function" ? onHabitEventAccepted : null;
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/healthz") {
        writeJson(res, 200, { ok: true, privacyMode: "semantic_places_only" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/weather/risk") {
        const result = ingestWeatherRiskPayload({
          service: weatherRiskService,
          token: normalizedToken,
          authorization: req.headers.authorization,
          bodyText: await readRawBody(req),
        });
        if (result.statusCode === 202 && result.notification?.notificationText && weatherAcceptedCallback) {
          Promise.resolve(weatherAcceptedCallback(result)).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[cyberboss] weather risk callback failed: ${message}`);
          });
        }
        writeJson(res, result.statusCode, result.body);
        return;
      }
      if (req.method === "POST" && url.pathname === "/habit/event") {
        const result = ingestHabitEventPayload({
          service: habitEventService,
          token: normalizedToken,
          authorization: req.headers.authorization,
          bodyText: await readRawBody(req),
        });
        if (result.statusCode === 202 && result.event?.notificationText && habitAcceptedCallback) {
          Promise.resolve(habitAcceptedCallback(result)).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[cyberboss] habit event callback failed: ${message}`);
          });
        }
        writeJson(res, result.statusCode, result.body);
        return;
      }
      if (req.method !== "POST" || url.pathname !== "/location/semantic") {
        writeJson(res, 404, { error: "not_found" });
        return;
      }

      const result = ingestSemanticLocationPayload({
        service,
        token: normalizedToken,
        authorization: req.headers.authorization,
        bodyText: await readRawBody(req),
      });
      if (result.statusCode === 202 && acceptedCallback) {
        Promise.resolve(acceptedCallback(result)).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[cyberboss] semantic location callback failed: ${message}`);
        });
      }
      writeJson(res, result.statusCode, result.body);
    } catch (error) {
      writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

async function startSemanticLocationIngestServer({
  service,
  weatherRiskService,
  habitEventService,
  token,
  host,
  port,
  onAccepted,
  onWeatherRiskAccepted,
  onHabitEventAccepted,
}) {
  const server = createSemanticLocationIngestServer({
    service,
    weatherRiskService,
    habitEventService,
    token,
    onAccepted,
    onWeatherRiskAccepted,
    onHabitEventAccepted,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return server;
}

function ingestHabitEventPayload({ service, token, authorization, bodyText }) {
  if (!isAuthorizedHeader(authorization, token)) {
    return { statusCode: 401, body: { error: "unauthorized" } };
  }
  if (!service || typeof service.accept !== "function") {
    return { statusCode: 503, body: { error: "habit_event_service_unavailable" } };
  }
  if (!normalizeText(bodyText)) {
    return { statusCode: 400, body: { error: "missing_request_body" } };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(bodyText));
  } catch {
    return { statusCode: 400, body: { error: "request_body_must_be_json" } };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { statusCode: 400, body: { error: "request_body_must_be_object" } };
  }
  const fields = Object.keys(parsed);
  if (fields.some((field) => PRECISE_LOCATION_FIELDS.has(field))) {
    return { statusCode: 400, body: { error: "precise_location_not_accepted" } };
  }
  if (fields.some((field) => !ALLOWED_HABIT_FIELDS.has(field))) {
    return { statusCode: 400, body: { error: "unsupported_fields" } };
  }
  try {
    const event = service.accept({
      event: parsed.event,
      timestamp: parsed.timestamp || parsed.capturedAt,
    });
    return {
      statusCode: 202,
      body: {
        ok: true,
        privacyMode: "habit_labels_only",
        acceptedEvent: event.acceptedEvent,
        habit: event.habit,
        date: event.date,
        streak: event.streak,
        duplicate: event.duplicate,
        notificationQueued: Boolean(event.notificationText),
      },
      event,
    };
  } catch (error) {
    return { statusCode: 400, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

function ingestWeatherRiskPayload({ service, token, authorization, bodyText }) {
  if (!isAuthorizedHeader(authorization, token)) {
    return { statusCode: 401, body: { error: "unauthorized" } };
  }
  if (!service || typeof service.accept !== "function") {
    return { statusCode: 503, body: { error: "weather_risk_service_unavailable" } };
  }
  if (!normalizeText(bodyText)) {
    return { statusCode: 400, body: { error: "missing_request_body" } };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(bodyText));
  } catch {
    return { statusCode: 400, body: { error: "request_body_must_be_json" } };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { statusCode: 400, body: { error: "request_body_must_be_object" } };
  }
  const fields = Object.keys(parsed);
  if (fields.some((field) => PRECISE_LOCATION_FIELDS.has(field))) {
    return { statusCode: 400, body: { error: "precise_location_not_accepted" } };
  }
  if (fields.some((field) => !ALLOWED_WEATHER_FIELDS.has(field))) {
    return { statusCode: 400, body: { error: "unsupported_fields" } };
  }
  try {
    const notification = service.accept({
      risks: parsed.risks,
      timestamp: parsed.timestamp || parsed.capturedAt,
    });
    return {
      statusCode: 202,
      body: {
        ok: true,
        privacyMode: "risk_labels_only",
        acceptedRisks: notification.acceptedRisks,
        notificationQueued: Boolean(notification.notificationText),
      },
      notification,
    };
  } catch (error) {
    return { statusCode: 400, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

function ingestSemanticLocationPayload({ service, token, authorization, bodyText }) {
  if (!isAuthorizedHeader(authorization, token)) {
    return { statusCode: 401, body: { error: "unauthorized" } };
  }
  if (!normalizeText(bodyText)) {
    return { statusCode: 400, body: { error: "missing_request_body" } };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(bodyText));
  } catch {
    return { statusCode: 400, body: { error: "request_body_must_be_json" } };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { statusCode: 400, body: { error: "request_body_must_be_object" } };
  }

  const fields = Object.keys(parsed);
  if (fields.some((field) => PRECISE_LOCATION_FIELDS.has(field))) {
    return { statusCode: 400, body: { error: "precise_location_not_accepted" } };
  }
  const unsupported = fields.filter((field) => !ALLOWED_FIELDS.has(field));
  if (unsupported.length) {
    return { statusCode: 400, body: { error: "unsupported_fields" } };
  }

  try {
    const appended = service.appendObservation({
      placeTag: parsed.placeTag,
      action: parsed.action,
      timestamp: parsed.timestamp || parsed.capturedAt,
      receivedAt: new Date().toISOString(),
    });
    return {
      statusCode: 202,
      body: {
        ok: true,
        privacyMode: "semantic_places_only",
        placeTag: appended.point.placeTag,
        action: appended.point.action,
        timestamp: appended.point.timestamp,
      },
      appended,
    };
  } catch (error) {
    return {
      statusCode: 400,
      body: { error: error instanceof Error ? error.message : String(error) },
    };
  }
}

function isAuthorizedHeader(authorization, token) {
  const header = normalizeText(authorization);
  return Boolean(token) && header.startsWith("Bearer ") && header.slice(7).trim() === token;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request_body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    req.on("error", reject);
  });
}

function writeJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  createSemanticLocationIngestServer,
  ingestHabitEventPayload,
  ingestSemanticLocationPayload,
  ingestWeatherRiskPayload,
  startSemanticLocationIngestServer,
};
