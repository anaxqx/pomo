// Scheduled Mac-side weather checks (D56). At configured local times the Mac
// fetches the coarse-city outlook itself and pushes any risk labels through the
// same WeatherRiskService cooldown + direct-message path the phone uses, so
// rain/UV warnings no longer depend on the iPhone, Shortcuts, or Tailscale.
// No model or Agent turn is involved.

const { normalizeHorizonHours } = require("../services/weather-outlook-service");

const GRACE_MINUTES = 45;
const RETRY_SPACING_MS = 5 * 60 * 1000;
const DEFAULT_SLOT_HORIZON_HOURS = 8;

function createWeatherCheckState() {
  return { lastRunDateBySlot: {}, lastAttemptMsBySlot: {} };
}

/**
 * Run at most one due weather-check slot. A slot is due when local time is
 * inside [slot, slot + 45min) and the slot has not succeeded today. Provider
 * failures leave the slot unmarked so the next tick retries (spaced 5 min)
 * until the grace window closes; a stale check after that is worse than none.
 */
async function maybeRunScheduledWeatherCheck(config, {
  outlookService,
  riskService,
  state,
  now = () => new Date(),
  onNotification = null,
} = {}) {
  const slots = normalizeCheckTimes(config.weatherCheckTimes);
  if (!slots.length || !outlookService || !riskService || !state) {
    return { ran: false, reason: "disabled" };
  }

  const timeZone = config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  const current = now();
  const local = localDateAndMinutes(timeZone, current);
  const dueSlot = slots.find((slot) => {
    const slotMinutes = parseSlotMinutes(slot.time);
    return local.minutes >= slotMinutes
      && local.minutes < slotMinutes + GRACE_MINUTES
      && state.lastRunDateBySlot[slot.time] !== local.date;
  });
  if (!dueSlot) {
    return { ran: false, reason: "no_due_slot" };
  }

  const lastAttemptMs = state.lastAttemptMsBySlot[dueSlot.time] || 0;
  if (current.getTime() - lastAttemptMs < RETRY_SPACING_MS) {
    return { ran: false, reason: "retry_spacing" };
  }
  state.lastAttemptMsBySlot[dueSlot.time] = current.getTime();

  const outlook = await outlookService.getOutlook({
    mode: "departure",
    horizonHours: dueSlot.horizonHours,
  });
  state.lastRunDateBySlot[dueSlot.time] = local.date;

  const risks = [];
  if (outlook?.advice?.closeWindows || outlook?.advice?.bringUmbrella) {
    risks.push("rain_soon");
  } else if (outlook?.advice?.useSunProtection) {
    risks.push("uv_protection");
  }
  if (!risks.length) {
    return { ran: true, slot: dueSlot.time, horizonHours: dueSlot.horizonHours, risks: [] };
  }

  const notification = riskService.accept({
    risks,
    details: {
      rainAtLocal: outlook?.nextEightHours?.firstLikelyRainAtLocal || "",
      rainDurationHours: outlook?.nextEightHours?.likelyRainDurationHours || 0,
    },
  });
  if (notification.notificationText && typeof onNotification === "function") {
    await onNotification({ notification });
  }
  return {
    ran: true,
    slot: dueSlot.time,
    horizonHours: dueSlot.horizonHours,
    risks,
    notification,
  };
}

// Slots are "HH:MM" or "HH:MM@hours" — the look-ahead each check should use.
// The evening commute check wants a couple of hours, not the whole night.
function normalizeCheckTimes(value) {
  const list = Array.isArray(value) ? value : [];
  const slots = [];
  for (const item of list) {
    const match = /^([01]?\d|2[0-3]):([0-5]\d)(?:@(\d{1,2}))?$/.exec(String(item || "").trim());
    if (!match) continue;
    const time = `${match[1].padStart(2, "0")}:${match[2]}`;
    if (slots.some((slot) => slot.time === time)) continue;
    slots.push({
      time,
      horizonHours: normalizeHorizonHours(match[3] === undefined ? DEFAULT_SLOT_HORIZON_HOURS : Number(match[3])),
    });
  }
  return slots;
}

function parseSlotMinutes(slot) {
  const [hours, minutes] = slot.split(":").map(Number);
  return hours * 60 + minutes;
}

function localDateAndMinutes(timeZone, date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const byType = {};
  for (const part of parts) {
    byType[part.type] = part.value;
  }
  return {
    date: `${byType.year}-${byType.month}-${byType.day}`,
    minutes: Number(byType.hour) * 60 + Number(byType.minute),
  };
}

module.exports = {
  DEFAULT_SLOT_HORIZON_HOURS,
  GRACE_MINUTES,
  createWeatherCheckState,
  maybeRunScheduledWeatherCheck,
  normalizeCheckTimes,
};
