const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { WeatherOutlookService } = require("../src/services/weather-outlook-service");

test("weather outlook returns an eight-hour city summary without coordinates or raw payloads", async () => {
  const calls = [];
  const service = new WeatherOutlookService({
    config: {
      weatherCity: "Example City",
      weatherRegion: "Example Region",
      weatherCountryCode: "US",
    },
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).startsWith("https://geocoding-api.open-meteo.com/")) {
        return response({
          results: [{
            name: "Example City",
            admin1: "Example Region",
            country_code: "US",
            latitude: 11.125,
            longitude: 22.375,
          }],
        });
      }
      return response(forecastFixture());
    },
  });

  const result = await service.getOutlook({ mode: "departure" });
  const serialized = JSON.stringify(result);

  assert.equal(result.city, "Example City");
  assert.equal(result.privacy, "coarse_city_only");
  assert.equal(result.horizonHours, 8);
  assert.equal(result.nextEightHours.maxRainChancePercent, 70);
  assert.equal(result.nextEightHours.firstLikelyRainAtLocal, "2026-08-06T19:00");
  assert.equal(result.nextEightHours.likelyRainDurationHours, 3);
  assert.equal(result.advice.closeWindows, true);
  assert.equal(result.advice.bringUmbrella, true);
  assert.equal(result.advice.useSunProtection, true);
  assert.doesNotMatch(serialized, /latitude|longitude|11\.125|22\.375|api\.open-meteo|hourly/i);
  assert.equal(calls.length, 2);

  await service.getOutlook({ mode: "sleep" });
  assert.equal(calls.filter((url) => url.includes("geocoding-api")).length, 1);
});

test("sleep outlook omits departure-only umbrella and UV advice", async () => {
  const service = fixtureService();
  const result = await service.getOutlook({ mode: "sleep" });

  assert.equal(result.advice.closeWindows, true);
  assert.equal(result.advice.bringUmbrella, false);
  assert.equal(result.advice.useSunProtection, false);
});

test("weather outlook requires a configured coarse city and a bounded mode", async () => {
  const unconfigured = new WeatherOutlookService({ config: {}, fetchImpl: async () => response({}) });
  await assert.rejects(() => unconfigured.getOutlook({ mode: "departure" }), /coarse_city_not_configured/);

  const configured = fixtureService();
  await assert.rejects(() => configured.getOutlook({ mode: "other" }), /departure_or_sleep/);
});

test("weather outlook can load an isolated city-only private config", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "weather-city-"));
  const filePath = path.join(dir, "weather-config.json");
  fs.writeFileSync(filePath, JSON.stringify({
    city: "Example City",
    region: "Example Region",
    countryCode: "US",
    ignored: "never returned",
  }));
  const base = fixtureService();
  const service = new WeatherOutlookService({
    config: { weatherConfigFile: filePath },
    fetchImpl: base.fetchImpl,
  });

  const result = await service.getOutlook({ mode: "departure" });
  assert.equal(result.city, "Example City");
  assert.doesNotMatch(JSON.stringify(result), /ignored/);
});

function fixtureService() {
  return new WeatherOutlookService({
    config: {
      weatherCity: "Example City",
      weatherRegion: "Example Region",
      weatherCountryCode: "US",
    },
    fetchImpl: async (url) => String(url).includes("geocoding-api")
      ? response({
        results: [{
          name: "Example City",
          admin1: "Example Region",
          country_code: "US",
          latitude: 11.125,
          longitude: 22.375,
        }],
      })
      : response(forecastFixture()),
  });
}

function forecastFixture() {
  return {
    timezone: "America/New_York",
    current: {
      temperature_2m: 84.2,
      apparent_temperature: 88.1,
      precipitation: 0,
      weather_code: 2,
      wind_speed_10m: 5.5,
    },
    hourly: {
      time: [
        "2026-08-06T16:00",
        "2026-08-06T17:00",
        "2026-08-06T18:00",
        "2026-08-06T19:00",
        "2026-08-06T20:00",
        "2026-08-06T21:00",
        "2026-08-06T22:00",
        "2026-08-06T23:00",
      ],
      temperature_2m: [84, 83, 82, 80, 78, 76, 75, 74],
      apparent_temperature: [88, 87, 86, 84, 81, 78, 77, 76],
      precipitation_probability: [5, 10, 20, 35, 70, 45, 20, 10],
      weather_code: [2, 2, 3, 61, 61, 80, 3, 2],
      uv_index: [5, 4, 2, 1, 0, 0, 0, 0],
    },
  };
}

function response(payload) {
  return {
    ok: true,
    async json() {
      return payload;
    },
  };
}
