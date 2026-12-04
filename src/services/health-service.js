const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const HEALTH_API_BASE = "https://health.googleapis.com/v4";

const SCOPES = [
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
  "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
].join(" ");

const CALLBACK_PORT = 4428;
const CALLBACK_PATH = "/callback";

class HealthService {
  constructor({ config }) {
    this.tokenFile = config.googleHealthTokenFile;
    this.clientId = config.googleHealthClientId;
    this.clientSecret = config.googleHealthClientSecret;
    this._authServer = null;
  }

  isConfigured() {
    return !!(this.clientId && this.clientSecret);
  }

  loadTokens() {
    try {
      if (fs.existsSync(this.tokenFile)) {
        return JSON.parse(fs.readFileSync(this.tokenFile, "utf8"));
      }
    } catch {}
    return null;
  }

  saveTokens(tokens) {
    fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
    fs.writeFileSync(this.tokenFile, JSON.stringify(tokens, null, 2), "utf8");
  }

  isAuthorized() {
    const tokens = this.loadTokens();
    return !!(tokens && tokens.refresh_token);
  }

  buildAuthUrl() {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`,
      response_type: "code",
      scope: SCOPES,
      access_type: "offline",
      prompt: "consent",
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  // Returns { authUrl, waitForCallback } where waitForCallback is a Promise
  // that resolves when the user completes auth in browser.
  startAuthFlow() {
    if (!this.isConfigured()) {
      throw new Error(
        "Google Health API not configured. Set CYBERBOSS_GOOGLE_HEALTH_CLIENT_ID and CYBERBOSS_GOOGLE_HEALTH_CLIENT_SECRET."
      );
    }
    if (this._authServer) {
      this._authServer.close();
      this._authServer = null;
    }

    const waitForCallback = new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        try {
          const url = new URL(req.url, `http://localhost:${CALLBACK_PORT}`);
          if (url.pathname !== CALLBACK_PATH) {
            res.writeHead(404);
            res.end("Not found");
            return;
          }

          const code = url.searchParams.get("code");
          const error = url.searchParams.get("error");

          if (error) {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end("<html><body><h2>Authorization failed</h2><p>You can close this tab.</p></body></html>");
            server.close();
            this._authServer = null;
            reject(new Error(`OAuth error: ${error}`));
            return;
          }

          if (!code) {
            res.writeHead(400);
            res.end("Missing code");
            return;
          }

          const tokens = await this.exchangeCode(code);
          this.saveTokens(tokens);
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html><body><h2>Authorization successful!</h2><p>You can close this tab and return to Cyberboss.</p></body></html>");
          server.close();
          this._authServer = null;
          resolve({ authorized: true });
        } catch (err) {
          res.writeHead(500, { "Content-Type": "text/html" });
          res.end(`<html><body><h2>Error</h2><p>${err.message}</p></body></html>`);
          server.close();
          this._authServer = null;
          reject(err);
        }
      });

      server.on("error", (err) => {
        this._authServer = null;
        reject(new Error(`Could not start callback server on port ${CALLBACK_PORT}: ${err.message}`));
      });

      server.listen(CALLBACK_PORT, "127.0.0.1");
      this._authServer = server;
    });

    return { authUrl: this.buildAuthUrl(), waitForCallback };
  }

  async exchangeCode(code) {
    const body = new URLSearchParams({
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`,
      grant_type: "authorization_code",
    }).toString();

    const tokens = await this.postForm(GOOGLE_TOKEN_URL, body);
    tokens.expires_at = Date.now() + (tokens.expires_in || 3600) * 1000;
    return tokens;
  }

  async refreshAccessToken() {
    const tokens = this.loadTokens();
    if (!tokens?.refresh_token) {
      throw new Error("No refresh token stored. Please re-authorize via cyberboss_health_auth_start.");
    }

    const body = new URLSearchParams({
      refresh_token: tokens.refresh_token,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      grant_type: "refresh_token",
    }).toString();

    const fresh = await this.postForm(GOOGLE_TOKEN_URL, body);
    const merged = {
      ...tokens,
      access_token: fresh.access_token,
      expires_at: Date.now() + (fresh.expires_in || 3600) * 1000,
    };
    this.saveTokens(merged);
    return merged.access_token;
  }

  async getAccessToken() {
    const tokens = this.loadTokens();
    if (!tokens?.refresh_token) {
      throw new Error("Not authorized. Call cyberboss_health_auth_start first.");
    }
    const isExpired = !tokens.expires_at || Date.now() > tokens.expires_at - 60_000;
    if (isExpired || !tokens.access_token) {
      return await this.refreshAccessToken();
    }
    return tokens.access_token;
  }

  // Fetch a daily rollup for any data type.
  // CivilDateTime format: { date: { year, month, day } }
  async fetchDailyRollup(dataType, date) {
    const accessToken = await this.getAccessToken();
    const [y, m, d] = date.split("-").map(Number);
    const nextDay = new Date(y, m - 1, d + 1);

    const body = JSON.stringify({
      range: {
        start: {
          date: { year: y, month: m, day: d },
          time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 },
        },
        end: {
          date: { year: nextDay.getFullYear(), month: nextDay.getMonth() + 1, day: nextDay.getDate() },
          time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 },
        },
      },
      windowSizeDays: 1,
    });

    const url = `${HEALTH_API_BASE}/users/me/dataTypes/${dataType}/dataPoints:dailyRollUp`;
    return await this.apiPost(url, body, accessToken);
  }

  // Fetch daily summary types that only support list (no filter) — returns recent entries
  async fetchDailyList(dataType, date, pageSize = 14) {
    // Daily-* types reject dataPoints filters (INVALID_DATA_POINT_FILTER_
    // DATA_TYPE_RESTRICTION) — list unfiltered and let parseHealthData's
    // findDailyEntry pick the requested date (session 6 API quirk; a filter
    // added later broke HRV/RHR/SpO2 sync for weeks).
    const accessToken = await this.getAccessToken();
    const params = new URLSearchParams({ pageSize: String(pageSize) });
    const url = `${HEALTH_API_BASE}/users/me/dataTypes/${dataType}/dataPoints?${params.toString()}`;
    return await this.apiGet(url, accessToken);
  }

  // Fetch minute-level steps for a date, returns raw points + hourly aggregation in local time
  async fetchIntradaySteps(date) {
    const accessToken = await this.getAccessToken();
    const nextDate = addDays(date, 1);
    const filter = `steps.interval.start_time >= "${date}T00:00:00Z" AND steps.interval.start_time < "${nextDate}T00:00:00Z"`;
    const params = new URLSearchParams({ filter, pageSize: "1500" });
    const url = `${HEALTH_API_BASE}/users/me/dataTypes/steps/dataPoints?${params.toString()}`;
    const raw = await this.apiGet(url, accessToken);

    const points = raw.dataPoints || [];
    const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, steps: 0 }));
    let utcOffsetSec = 0;

    for (const pt of points) {
      const s = pt.steps;
      if (!s) continue;
      const localHour = s.interval?.civilStartTime?.time?.hours ?? null;
      if (localHour === null) continue;
      if (utcOffsetSec === 0 && s.interval?.startUtcOffset) {
        utcOffsetSec = parseInt(s.interval.startUtcOffset, 10);
      }
      hourly[localHour].steps += parseInt(s.count || "0", 10);
    }

    const utcOffsetHours = utcOffsetSec / 3600;
    return { date, utcOffsetHours, totalPoints: points.length, hourly };
  }

  // Fetch sleep sessions for a date using civil end time
  async fetchSleepPoints(date) {
    const accessToken = await this.getAccessToken();
    const nextDate = addDays(date, 1);
    const params = new URLSearchParams({
      filter: `sleep.interval.civil_end_time >= "${date}" AND sleep.interval.civil_end_time < "${nextDate}"`,
      pageSize: "25",
    });
    const url = `${HEALTH_API_BASE}/users/me/dataTypes/sleep/dataPoints?${params.toString()}`;
    return await this.apiGet(url, accessToken);
  }

  // Fetch raw data for a date and return parsed summary (does NOT write to DB)
  async fetchDaySummary(date) {
    const results = { date, raw: {}, synced: [], errors: [] };

    const rollupTypes = [
      "steps", "distance", "active-zone-minutes", "active-energy-burned",
    ];
    for (const type of rollupTypes) {
      try {
        results.raw[type] = await this.fetchDailyRollup(type, date);
        results.synced.push(type);
      } catch (err) {
        results.errors.push(`${type}: ${err.message}`);
      }
    }

    const dailyListTypes = ["daily-resting-heart-rate", "daily-heart-rate-variability", "daily-oxygen-saturation"];
    for (const type of dailyListTypes) {
      try {
        results.raw[type] = await this.fetchDailyList(type, date);
        results.synced.push(type);
      } catch (err) {
        results.errors.push(`${type}: ${err.message}`);
      }
    }

    try {
      results.raw.sleep = await this.fetchSleepPoints(date);
      results.synced.push("sleep");
    } catch (err) {
      results.errors.push(`sleep: ${err.message}`);
    }

    results.parsed = parseHealthData(results.raw, date);
    return results;
  }

  // HTTP helpers
  postForm(url, body) {
    return this.request({ url, method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  }

  apiPost(url, body, accessToken) {
    return this.request({ url, method: "POST", body, headers: { "Content-Type": "application/json", "Authorization": `Bearer ${accessToken}` } });
  }

  apiGet(url, accessToken) {
    return this.request({ url, method: "GET", headers: { "Authorization": `Bearer ${accessToken}` } });
  }

  request({ url, method, body, headers = {} }) {
    return new Promise((resolve, reject) => {
      const urlObj = new URL(url);
      const bodyBuf = body ? Buffer.from(body, "utf8") : null;
      const options = {
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method,
        headers: {
          ...headers,
          ...(bodyBuf ? { "Content-Length": bodyBuf.length } : {}),
        },
      };

      const req = https.request(options, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const data = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode >= 400) {
              const details = Array.isArray(parsed.error?.details)
                ? parsed.error.details.flatMap((detail) => detail.fieldViolations || detail.violations || [])
                  .map((violation) => violation.description || violation.reason || violation.field)
                  .filter(Boolean)
                  .join("; ")
                : "";
              const reasons = Array.isArray(parsed.error?.errors)
                ? parsed.error.errors
                  .map((item) => item.reason || item.message)
                  .filter(Boolean)
                  .join("; ")
                : "";
              const base = parsed.error_description || parsed.error?.message || parsed.error || data;
              const qualifiers = [parsed.error?.status, reasons, details].filter(Boolean).join(": ");
              const msg = qualifiers ? `${base}: ${qualifiers}` : base;
              reject(new Error(`HTTP ${res.statusCode}: ${msg}`));
            } else {
              resolve(parsed);
            }
          } catch {
            reject(new Error(`Non-JSON response (HTTP ${res.statusCode}): ${data.slice(0, 200)}`));
          }
        });
      });

      req.on("error", reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }
}

function addDays(date, days) {
  const [year, month, day] = String(date || "").split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return next.toISOString().slice(0, 10);
}

// Parse raw API responses into a flat health log row.
function parseHealthData(raw, date) {
  const out = { date };
  const [y, m, d] = date.split("-").map(Number);

  // Steps: rollupDataPoints[0].steps.countSum (string)
  const stepsRollup = raw["steps"]?.rollupDataPoints?.[0];
  if (stepsRollup?.steps?.countSum != null) {
    out.steps = parseInt(stepsRollup.steps.countSum, 10);
  }

  // Active zone minutes: rollupDataPoints[0].activeZoneMinutes.*
  const azmRollup = raw["active-zone-minutes"]?.rollupDataPoints?.[0];
  if (azmRollup?.activeZoneMinutes) {
    const azm = azmRollup.activeZoneMinutes;
    const total = azm.totalMinutes ?? azm.total ?? azm.fatBurnMinutes ?? null;
    if (total != null) out.active_zone_minutes = Math.round(Number(total));
  }

  // Active energy burned: rollupDataPoints[0].activeEnergyBurned.kcalSum
  const aebRollup = raw["active-energy-burned"]?.rollupDataPoints?.[0];
  if (aebRollup?.activeEnergyBurned?.kcalSum != null) {
    out.active_energy_kcal = Number(aebRollup.activeEnergyBurned.kcalSum);
  }

  // RHR: find dataPoints entry for this date, .dailyRestingHeartRate.beatsPerMinute
  const rhrEntry = findDailyEntry(raw["daily-resting-heart-rate"]?.dataPoints, "dailyRestingHeartRate", y, m, d);
  if (rhrEntry?.dailyRestingHeartRate?.beatsPerMinute != null) {
    out.rhr = parseInt(rhrEntry.dailyRestingHeartRate.beatsPerMinute, 10);
  }

  // HRV: .dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds
  const hrvEntry = findDailyEntry(raw["daily-heart-rate-variability"]?.dataPoints, "dailyHeartRateVariability", y, m, d);
  if (hrvEntry?.dailyHeartRateVariability?.averageHeartRateVariabilityMilliseconds != null) {
    out.hrv = Number(hrvEntry.dailyHeartRateVariability.averageHeartRateVariabilityMilliseconds);
  }

  // SpO2: .dailyOxygenSaturation.averagePercentage
  const spo2Entry = findDailyEntry(raw["daily-oxygen-saturation"]?.dataPoints, "dailyOxygenSaturation", y, m, d);
  if (spo2Entry?.dailyOxygenSaturation?.averagePercentage != null) {
    out.spo2 = Number(spo2Entry.dailyOxygenSaturation.averagePercentage);
  }

  // Sleep: dataPoints[0].sleep — interval times + stages[]
  const sleepSession = raw.sleep?.dataPoints?.[0]?.sleep;
  if (sleepSession) {
    if (sleepSession.interval?.startTime) out.sleep_start = sleepSession.interval.startTime;
    if (sleepSession.interval?.endTime) out.sleep_end = sleepSession.interval.endTime;

    let deepMs = 0, remMs = 0, lightMs = 0;
    for (const stage of (sleepSession.stages || [])) {
      if (!stage.startTime || !stage.endTime) continue;
      const durationMs = new Date(stage.endTime) - new Date(stage.startTime);
      if (stage.type === "DEEP") deepMs += durationMs;
      else if (stage.type === "REM") remMs += durationMs;
      else if (stage.type === "LIGHT") lightMs += durationMs;
    }
    if (deepMs > 0) out.deep_sleep_min = Math.round(deepMs / 60000);
    if (remMs > 0) out.rem_sleep_min = Math.round(remMs / 60000);
    if (lightMs > 0) out.light_sleep_min = Math.round(lightMs / 60000);
  }

  return out;
}

function findDailyEntry(points, fieldName, year, month, day) {
  if (!Array.isArray(points)) return null;
  return points.find((pt) => {
    const d = pt[fieldName]?.date;
    return d?.year === year && d?.month === month && d?.day === day;
  }) || null;
}

function extractRollupValue(point, typeName) {
  if (!point) return null;
  // Try several common shapes
  const v = point.value;
  if (!v) return null;

  // Shape 1: value.intervalDataPoint.<typeName>.value
  const byName = v.intervalDataPoint?.[typeName];
  if (byName != null) {
    return typeof byName === "object" ? byName.value ?? byName.total ?? null : byName;
  }

  // Shape 2: value.intervalDataPoint.value
  const direct = v.intervalDataPoint?.value;
  if (direct != null) return direct;

  // Shape 3: numeric scalar
  if (typeof v === "number") return v;

  return null;
}

function extractSampleValue(point, metricName, fieldName) {
  if (!point) return null;
  const v = point.value?.sampleDataPoint?.[metricName];
  if (!v) return null;
  if (typeof v[fieldName] === "number") return v[fieldName];
  if (typeof v === "number") return v;
  return null;
}

module.exports = { CALLBACK_PORT, HealthService, parseHealthData };
