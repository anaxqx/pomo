const fs = require("fs");

const GEOCODING_ENDPOINT = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const DEFAULT_HORIZON_HOURS = 8;
const DEFAULT_TIMEOUT_MS = 8_000;
const RAIN_THRESHOLD_PERCENT = 30;
const UV_THRESHOLD = 3;

class WeatherOutlookService {
  constructor({ config = {}, fetchImpl = globalThis.fetch } = {}) {
    const privateConfig = readPrivateWeatherConfig(config.weatherConfigFile);
    this.city = normalizeText(config.weatherCity || privateConfig.city);
    this.region = normalizeText(config.weatherRegion || privateConfig.region);
    this.countryCode = normalizeCountryCode(config.weatherCountryCode || privateConfig.countryCode || "US");
    this.timeoutMs = positiveInteger(config.weatherTimeoutMs) || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = fetchImpl;
    this.resolvedPlace = null;
  }

  // horizonHours narrows the look-ahead. The agent-facing path keeps the
  // 8-hour default; the scheduled evening check (D56) uses a short horizon so
  // "rain on the way home" is not answered with rain after midnight.
  async getOutlook({ mode, horizonHours = DEFAULT_HORIZON_HOURS }) {
    const normalizedMode = normalizeMode(mode);
    const normalizedHorizon = normalizeHorizonHours(horizonHours);
    if (!this.city) {
      throw new Error("weather_coarse_city_not_configured");
    }
    if (typeof this.fetchImpl !== "function") {
      throw new Error("weather_provider_unavailable");
    }

    const place = await this.resolvePlace();
    const forecast = await this.fetchForecast(place, normalizedHorizon);
    return buildPrivacyFilteredOutlook({
      city: this.city,
      mode: normalizedMode,
      forecast,
      horizonHours: normalizedHorizon,
    });
  }

  async resolvePlace() {
    if (this.resolvedPlace) {
      return this.resolvedPlace;
    }
    const params = new URLSearchParams({
      name: this.city,
      count: "10",
      language: "en",
      format: "json",
      countryCode: this.countryCode,
    });
    const payload = await fetchJson({
      fetchImpl: this.fetchImpl,
      url: `${GEOCODING_ENDPOINT}?${params}`,
      timeoutMs: this.timeoutMs,
    });
    const results = Array.isArray(payload?.results) ? payload.results : [];
    const cityKey = normalizeForMatch(this.city);
    const regionKey = normalizeForMatch(this.region);
    const match = results.find((item) => {
      if (normalizeForMatch(item?.name) !== cityKey) return false;
      if (normalizeCountryCode(item?.country_code) !== this.countryCode) return false;
      return !regionKey || normalizeForMatch(item?.admin1) === regionKey;
    });
    const latitude = Number(match?.latitude);
    const longitude = Number(match?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error("weather_coarse_city_not_found");
    }
    // Coordinates are transient process memory only. They are never persisted or
    // returned across the Agent tool boundary.
    this.resolvedPlace = { latitude, longitude };
    return this.resolvedPlace;
  }

  async fetchForecast(place, horizonHours = DEFAULT_HORIZON_HOURS) {
    const params = new URLSearchParams({
      latitude: String(place.latitude),
      longitude: String(place.longitude),
      current: "temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m",
      hourly: "temperature_2m,apparent_temperature,precipitation_probability,weather_code,uv_index",
      forecast_hours: String(normalizeHorizonHours(horizonHours)),
      temperature_unit: "fahrenheit",
      wind_speed_unit: "mph",
      precipitation_unit: "inch",
      timezone: "auto",
    });
    return await fetchJson({
      fetchImpl: this.fetchImpl,
      url: `${FORECAST_ENDPOINT}?${params}`,
      timeoutMs: this.timeoutMs,
    });
  }
}

async function fetchJson({ fetchImpl, url, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response?.ok) {
      throw new Error("weather_provider_unavailable");
    }
    return await response.json();
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("weather_provider_timeout");
    }
    if (String(error?.message || "").startsWith("weather_")) {
      throw error;
    }
    throw new Error("weather_provider_unavailable");
  } finally {
    clearTimeout(timer);
  }
}

function buildPrivacyFilteredOutlook({ city, mode, forecast, horizonHours = DEFAULT_HORIZON_HOURS }) {
  const horizon = normalizeHorizonHours(horizonHours);
  const current = forecast?.current && typeof forecast.current === "object"
    ? forecast.current
    : {};
  const hourly = forecast?.hourly && typeof forecast.hourly === "object"
    ? forecast.hourly
    : {};
  const times = Array.isArray(hourly.time) ? hourly.time.slice(0, horizon) : [];
  const rain = numericSeries(hourly.precipitation_probability, times.length);
  const uv = numericSeries(hourly.uv_index, times.length);
  const temperatures = numericSeries(hourly.temperature_2m, times.length);
  const apparentTemperatures = numericSeries(hourly.apparent_temperature, times.length);
  if (!times.length || !rain.length) {
    throw new Error("weather_provider_invalid_response");
  }

  const maxRain = maxEntry(rain, times);
  const firstLikelyRain = firstEntryAtLeast(rain, times, RAIN_THRESHOLD_PERCENT);
  const likelyRainDurationHours = contiguousDurationAtLeast(rain, RAIN_THRESHOLD_PERCENT);
  const maxUv = maxEntry(uv, times);
  const temperatureRange = minMax(temperatures);
  const apparentRange = minMax(apparentTemperatures);
  const rainLikely = maxRain.value >= RAIN_THRESHOLD_PERCENT;
  const uvProtection = mode === "departure" && maxUv.value >= UV_THRESHOLD;

  return {
    privacy: "coarse_city_only",
    city,
    mode,
    horizonHours: horizon,
    timezone: normalizeText(forecast?.timezone),
    generatedAt: new Date().toISOString(),
    current: {
      condition: weatherCodeLabel(current.weather_code),
      temperatureF: rounded(current.temperature_2m),
      feelsLikeF: rounded(current.apparent_temperature),
      precipitationIn: rounded(current.precipitation, 2),
      windMph: rounded(current.wind_speed_10m),
    },
    nextEightHours: {
      maxRainChancePercent: rounded(maxRain.value, 0),
      firstLikelyRainAtLocal: firstLikelyRain.time,
      likelyRainDurationHours,
      peakRainAtLocal: maxRain.time,
      maxUvIndex: rounded(maxUv.value),
      peakUvAtLocal: maxUv.time,
      temperatureRangeF: temperatureRange,
      feelsLikeRangeF: apparentRange,
    },
    advice: {
      closeWindows: rainLikely,
      bringUmbrella: mode === "departure" && rainLikely,
      useSunProtection: uvProtection,
    },
  };
}

function numericSeries(value, limit) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).map((item) => {
    const number = Number(item);
    return Number.isFinite(number) ? number : 0;
  });
}

function maxEntry(values, times) {
  let best = { value: 0, time: "" };
  values.forEach((value, index) => {
    if (index === 0 || value > best.value) {
      best = { value, time: normalizeText(times[index]) };
    }
  });
  return best;
}

function firstEntryAtLeast(values, times, threshold) {
  const index = values.findIndex((value) => value >= threshold);
  return index >= 0 ? { value: values[index], time: normalizeText(times[index]) } : { value: 0, time: "" };
}

function contiguousDurationAtLeast(values, threshold) {
  const start = values.findIndex((value) => value >= threshold);
  if (start < 0) return 0;
  let end = start;
  while (end < values.length && values[end] >= threshold) end += 1;
  return end - start;
}

function minMax(values) {
  if (!values.length) return { min: null, max: null };
  return {
    min: rounded(Math.min(...values)),
    max: rounded(Math.max(...values)),
  };
}

function weatherCodeLabel(value) {
  const code = Number(value);
  if (code === 0) return "clear";
  if (code === 1) return "mostly_clear";
  if (code === 2) return "partly_cloudy";
  if (code === 3) return "overcast";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 57) return "drizzle";
  if (code >= 61 && code <= 67) return "rain";
  if (code >= 71 && code <= 77) return "snow";
  if (code >= 80 && code <= 82) return "rain_showers";
  if (code === 85 || code === 86) return "snow_showers";
  if (code >= 95 && code <= 99) return "thunderstorm";
  return "unknown";
}

function normalizeMode(value) {
  const mode = normalizeText(value).toLowerCase();
  if (mode !== "departure" && mode !== "sleep") {
    throw new Error("weather_mode_must_be_departure_or_sleep");
  }
  return mode;
}

function normalizeHorizonHours(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return DEFAULT_HORIZON_HOURS;
  }
  return Math.min(24, Math.max(1, Math.round(number)));
}

function normalizeCountryCode(value) {
  const normalized = normalizeText(value).toUpperCase();
  return /^[A-Z]{2}$/.test(normalized) ? normalized : "";
}

function normalizeForMatch(value) {
  return normalizeText(value).toLocaleLowerCase("en-US").replace(/[^\p{L}]+/gu, " ").trim();
}

function rounded(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function readPrivateWeatherConfig(filePath) {
  const resolved = normalizeText(filePath);
  if (!resolved) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return {
      city: normalizeText(parsed.city),
      region: normalizeText(parsed.region),
      countryCode: normalizeCountryCode(parsed.countryCode),
    };
  } catch {
    return {};
  }
}

module.exports = {
  DEFAULT_HORIZON_HOURS,
  RAIN_THRESHOLD_PERCENT,
  UV_THRESHOLD,
  WeatherOutlookService,
  buildPrivacyFilteredOutlook,
  normalizeHorizonHours,
  readPrivateWeatherConfig,
};
