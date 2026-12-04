// Deterministic device/user state estimation (docs/DESIGN-desktop-presence.md).
//
// Raw device signals never reach the model. This module is the only place that
// turns low-sensitivity signals (idle seconds, lock, display, audio, power,
// coarse network label) into named states carrying value/confidence/evidence/
// updated_at. Rules:
//
// - `unknown` is a real answer. A missing or stale signal never becomes a guess.
// - A single device can never conclude `away`; only user-level aggregation can,
//   and only when every fresh device agrees (multi-device rule).
// - A lost heartbeat is not absence: it caps confidence instead of raising it.
// - Simultaneous activity on two devices is a union of intervals, never a sum.
//
// Everything here is a pure function of (snapshots, timer status, now).

const DEFAULTS = {
  // idle seconds below this counts as "at the keyboard"
  activeIdleSeconds: 120,
  // idle seconds below this is still "idle at the machine", above is drifting away
  idleSeconds: 600,
  // idle seconds that make away plausible once every device agrees
  awayIdleSeconds: 1800,
  // a snapshot older than this stops being current evidence
  snapshotStaleSeconds: 180,
  // no snapshot for this long means the observer is gone, not the user
  snapshotHeartbeatLostSeconds: 900,
  // an active sample vouches for at most this much wall time behind it
  activeSampleReachSeconds: 300,
  // continuous activity tolerates gaps shorter than this
  continuousActivityGapSeconds: 300,
  // a running focus timer plus this much user-level absence is suspicious
  abandonedTimerAwayMinutes: 15,
  // sustained work during a planned break needs this many samples to matter
  breakMinSamples: 3,
  // continuous work beyond this is weak fatigue evidence
  fatigueContinuousMinutes: 90,
  // consecutive samples an audio context must persist before it counts
  audioSustainedSamples: 3,
  // window over which audio *density* is measured, for content-switching
  audioDensityWindowMinutes: 30,
  // lookback for "how much of the recent past was she actually at the machine"
  recentPresenceWindowMinutes: 60,
};

const PRESENCE_VALUES = ["active", "idle", "possibly_away", "away", "unknown"];

const FOCUS_MODES = new Set(["pomo", "stopwatch"]);
const BREAK_MODES = new Set(["short_break", "long_break", "meal"]);
const OTHER_TRACKED_MODES = new Set(["drift", "admin"]);

// ---------------------------------------------------------------------------
// Device level
// ---------------------------------------------------------------------------

/**
 * Classify one device from its most recent snapshot.
 * Returns `presence.value` in active | idle | possibly_away | unknown.
 * `away` is intentionally unreachable here: one machine cannot see the user.
 */
function estimateDeviceState(snapshot, { now = new Date(), options = {}, recentSnapshots = [] } = {}) {
  const settings = resolveOptions(options);
  const nowMs = toMs(now);
  const deviceId = normalizeText(snapshot?.deviceId) || "unknown-device";
  const capturedMs = toMs(snapshot?.capturedAt);
  const ageSeconds = Number.isFinite(capturedMs) ? Math.max(0, Math.round((nowMs - capturedMs) / 1000)) : null;
  const freshness = resolveFreshness(ageSeconds, settings);
  const updatedAt = Number.isFinite(capturedMs) ? new Date(capturedMs).toISOString() : null;

  if (!snapshot || !Number.isFinite(capturedMs) || freshness.state === "lost") {
    const blocker = freshness.state === "lost"
      ? `heartbeat_lost_${formatMinutes(ageSeconds)}`
      : "no_snapshot";
    return {
      deviceId,
      capturedAt: updatedAt,
      ageSeconds,
      screenState: "unknown",
      displayState: "unknown",
      locationContext: normalizeText(snapshot?.signals?.networkContext) || "unknown",
      audioActive: null,
      presence: state("unknown", 0.3, [blocker], updatedAt, [blocker]),
      dataFreshness: freshness,
    };
  }

  const signals = snapshot.signals && typeof snapshot.signals === "object" ? snapshot.signals : {};
  const idleSeconds = normalizeNonNegative(signals.idleSeconds);
  const locked = signals.screenLocked === true;
  const displayState = normalizeEnum(signals.displayState, ["on", "off"], "unknown");
  const audioActive = typeof signals.audioActive === "boolean" ? signals.audioActive : null;
  const remoteSession = signals.remoteSession === true;
  const locationContext = normalizeEnum(
    signals.networkContext,
    ["home", "campus", "mobile", "unknown"],
    "unknown"
  );

  const evidence = [];
  const limiting = [];
  let value = "unknown";
  let confidence = 0.3;

  if (idleSeconds === null) {
    evidence.push("idle_unavailable");
    limiting.push("idle_unavailable");
  } else {
    evidence.push(`idle_${formatMinutes(idleSeconds)}`);
  }

  if (locked) {
    // Locking is an intentional "I am stepping away" signal, but people also
    // lock and stay seated, so this never reaches certainty on its own.
    evidence.push("screen_locked");
    value = "possibly_away";
    confidence = 0.7;
    if (idleSeconds !== null && idleSeconds >= settings.idleSeconds) {
      confidence = 0.85;
    }
    if (idleSeconds !== null && idleSeconds >= settings.awayIdleSeconds) {
      confidence = 0.92;
    }
  } else if (displayState === "off") {
    evidence.push("display_off");
    value = "possibly_away";
    confidence = idleSeconds !== null && idleSeconds >= settings.idleSeconds ? 0.82 : 0.7;
  } else if (idleSeconds === null) {
    value = "unknown";
    confidence = 0.3;
  } else if (idleSeconds < settings.activeIdleSeconds) {
    value = "active";
    confidence = idleSeconds < 30 ? 0.95 : 0.88;
    // `display_on` used to add +0.02 here. It was removed on 2026-07-29: the
    // signal read "on" in all 1740 snapshots of a night that included eleven
    // hours of display sleep, so the bonus was confidence manufactured from a
    // constant — the exact failure this module exists to prevent.
  } else if (idleSeconds < settings.idleSeconds) {
    value = "idle";
    confidence = 0.8;
  } else {
    value = "possibly_away";
    confidence = idleSeconds >= settings.awayIdleSeconds ? 0.85 : 0.68;
  }

  // Audio playing is real evidence of a human nearby (a lecture, a call, music),
  // so it lowers confidence in absence rather than proving presence.
  // Only a *sustained* audio context counts. Real playback runs 2-18 minutes;
  // notification chimes and transient browser audio contexts produce one- or
  // two-sample blips. Measured on a full day of snapshots (2026-07-29): ten
  // runs of one or two samples were all noise, ten runs of four or more were
  // all real, and no run was exactly three samples long — so three consecutive
  // samples separates them cleanly.
  if (isAudioSustained(recentSnapshots, settings) && (value === "idle" || value === "possibly_away")) {
    evidence.push(`audio_sustained_${settings.audioSustainedSamples}x`);
    limiting.push(`audio_sustained_${settings.audioSustainedSamples}x`);
    confidence = Math.max(0.35, confidence - 0.15);
  }

  // Remote input resets HIDIdleTime just like a real keystroke, so an active
  // reading here means "this machine is being used", not "she is sitting at it".
  if (remoteSession && value === "active") {
    evidence.push("remote_session");
    limiting.push("remote_session");
    confidence = Math.min(confidence, 0.6);
  }

  if (freshness.state === "stale") {
    evidence.push(`snapshot_stale_${ageSeconds}s`);
    limiting.push(`snapshot_stale_${ageSeconds}s`);
    confidence = Math.min(confidence, 0.4);
  }

  return {
    deviceId,
    capturedAt: updatedAt,
    ageSeconds,
    screenState: locked ? "locked" : "unlocked",
    displayState,
    locationContext,
    audioActive,
    remoteSession,
    presence: state(value, confidence, evidence, updatedAt, limiting),
    dataFreshness: freshness,
  };
}

// ---------------------------------------------------------------------------
// User level
// ---------------------------------------------------------------------------

/**
 * Fold every device plus the current timer into one user-level state.
 *
 * @param {object} input
 * @param {Array} input.snapshots recent snapshots across all devices, any order
 * @param {object|null} input.timerStatus TimeManagerService.getStatus() result
 * @param {Date} input.now
 * @param {object} input.options threshold overrides
 */
function aggregateUserState({ snapshots = [], timerStatus = null, now = new Date(), options = {} } = {}) {
  const settings = resolveOptions(options);
  const nowMs = toMs(now);
  const nowIso = new Date(nowMs).toISOString();
  const normalized = normalizeSnapshots(snapshots);
  const byDevice = groupLatestByDevice(normalized);
  const devices = byDevice.map((entry) => estimateDeviceState(entry.latest, {
    now,
    options: settings,
    recentSnapshots: entry.recent,
  }));

  const presence = resolvePresence(devices, settings, nowIso);
  const primaryActiveDevice = resolvePrimaryActiveDevice(devices);
  const activityIntervals = buildActiveIntervalUnion(normalized, { nowMs, settings });
  const continuousActivity = resolveContinuousActivity(activityIntervals, { nowMs, settings });
  const recentPresence = resolveRecentPresence(activityIntervals, { nowMs, settings, nowIso });
  const focus = resolveFocusState(timerStatus, nowIso);
  const breakState = resolveBreakState({
    focus,
    timerStatus,
    snapshots: normalized,
    nowMs,
    settings,
    nowIso,
  });
  const interruptibility = resolveInterruptibility({
    presence,
    focus,
    continuousActivity,
    devices,
    nowIso,
  });
  const possibleFatigue = resolveFatigue({ continuousActivity, settings, nowIso });
  const sustainedAudio = resolveSustainedAudio(byDevice, { settings, nowIso });
  const audioDensity = resolveAudioDensity(byDevice, { settings, nowIso, nowMs });
  const locationContext = resolveLocationContext(devices, nowIso, settings);
  const dataFreshness = resolveUserFreshness(devices, nowIso);
  const suspectedAbandonedTimer = resolveAbandonedTimer({
    focus,
    presence,
    timerStatus,
    intervals: activityIntervals,
    nowMs,
    settings,
  });

  return {
    asOf: nowIso,
    presence,
    focusState: focus.state,
    breakState,
    activityCategory: state("unknown", 0.0, ["category_collection_disabled"], nowIso),
    continuousActivity,
    recentPresence,
    sustainedAudio,
    audioDensity,
    interruptibility,
    possibleFatigue,
    locationContext,
    dataFreshness,
    primaryActiveDevice,
    suspectedAbandonedTimer,
    devices,
  };
}

function resolvePresence(devices, settings, nowIso) {
  if (!devices.length) {
    return state("unknown", 0.2, ["no_devices_registered"], nowIso, ["no_devices_registered"]);
  }

  const usable = devices.filter((device) => device.dataFreshness.state !== "lost" && device.presence.value !== "unknown");
  const lost = devices.filter((device) => device.dataFreshness.state === "lost");
  const lostEvidence = lost.map((device) => `heartbeat_lost:${device.deviceId}`);
  const staleEvidence = usable
    .filter((device) => device.dataFreshness.state === "stale")
    .map((device) => `snapshot_stale:${device.deviceId}`);

  if (!usable.length) {
    return state("unknown", 0.3, [
      ...lostEvidence,
      "no_fresh_device",
    ], nowIso, [...lostEvidence, "no_fresh_device"]);
  }

  // Any trusted device that is currently active settles it: the user is here.
  const active = usable.filter((device) => device.presence.value === "active");
  if (active.length) {
    const best = active.reduce((top, device) => (device.presence.confidence > top.presence.confidence ? device : top));
    return state("active", best.presence.confidence, [
      `active_device:${best.deviceId}`,
      ...active.filter((device) => device !== best).map((device) => `also_active:${device.deviceId}`),
    ], nowIso, [...best.presence.limitedBy, ...staleEvidence]);
  }

  const idle = usable.filter((device) => device.presence.value === "idle");
  if (idle.length) {
    const best = idle.reduce((top, device) => (device.presence.confidence > top.presence.confidence ? device : top));
    return state("idle", best.presence.confidence, [
      `idle_device:${best.deviceId}`,
      ...lostEvidence,
    ], nowIso, [...best.presence.limitedBy, ...lostEvidence, ...staleEvidence]);
  }

  // Everything usable says possibly_away. Escalating to `away` requires that no
  // device disagrees; a device we simply cannot hear from caps the confidence.
  const evidence = usable.map((device) => `${device.presence.value}:${device.deviceId}`);
  const meanConfidence = usable.reduce((total, device) => total + device.presence.confidence, 0) / usable.length;
  const strongAway = usable.every((device) => device.presence.confidence >= 0.8);
  const deviceLimiters = usable.flatMap((device) => device.presence.limitedBy);
  if (strongAway) {
    const capped = lost.length ? Math.min(0.7, meanConfidence) : Math.min(0.95, meanConfidence);
    return state("away", round2(capped), [
      ...evidence,
      ...lostEvidence,
    ], nowIso, [
      ...lostEvidence,
      ...staleEvidence,
      ...deviceLimiters,
      ...(lost.length ? ["away_capped_by_silent_device"] : []),
    ]);
  }
  return state("possibly_away", round2(Math.min(meanConfidence, lost.length ? 0.6 : 0.8)), [
    ...evidence,
    ...lostEvidence,
  ], nowIso, [
    ...lostEvidence,
    ...staleEvidence,
    ...deviceLimiters,
    "device_confidence_below_away_threshold",
  ]);
}

function resolvePrimaryActiveDevice(devices) {
  const active = devices
    .filter((device) => device.presence.value === "active" && device.dataFreshness.state === "fresh")
    .sort((left, right) => (left.ageSeconds ?? Infinity) - (right.ageSeconds ?? Infinity));
  // A screen-shared machine is being driven from somewhere else, so it is never
  // where the user physically is. Prefer a local device; fall back to the remote
  // one only when nothing else is active.
  const local = active.filter((device) => !device.remoteSession);
  const chosen = local.length ? local : active;
  return chosen.length ? chosen[0].deviceId : null;
}

function resolveFocusState(timerStatus, nowIso) {
  const active = timerStatus && typeof timerStatus === "object" ? timerStatus.active : null;
  if (!active) {
    return { state: state("none", 0.99, ["no_active_timer"], nowIso), mode: "", startedAt: null, paused: false };
  }
  const mode = normalizeText(active.mode);
  const paused = timerStatus.state === "paused";
  let value = "tracking_other";
  if (FOCUS_MODES.has(mode)) {
    value = paused ? "pomodoro_paused" : "pomodoro_active";
  } else if (BREAK_MODES.has(mode)) {
    value = paused ? "break_paused" : "break_active";
  }
  return {
    state: state(value, 0.99, [`timer_mode:${mode || "unknown"}`], nowIso),
    mode,
    startedAt: normalizeText(active.startAt) || null,
    paused,
  };
}

function resolveBreakState({ focus, timerStatus, snapshots, nowMs, settings, nowIso }) {
  const value = focus.state.value;
  if (value !== "break_active" && value !== "break_paused") {
    return state("none", 0.9, ["no_break_running"], nowIso);
  }
  const startMs = toMs(focus.startedAt);
  if (!Number.isFinite(startMs)) {
    return state("break_uncertain", 0.3, ["break_start_unknown"], nowIso);
  }
  const window = snapshots.filter((snapshot) => {
    const capturedMs = toMs(snapshot.capturedAt);
    return Number.isFinite(capturedMs) && capturedMs >= startMs && capturedMs <= nowMs;
  });
  if (window.length < settings.breakMinSamples) {
    // One mouse twitch is not proof of a skipped break.
    return state(
      "break_uncertain",
      0.35,
      [`samples_${window.length}`, "insufficient_samples"],
      nowIso,
      ["insufficient_samples"]
    );
  }
  const activeSamples = window.filter((snapshot) => isActiveSample(snapshot, settings)).length;
  const ratio = activeSamples / window.length;
  const evidence = [`samples_${window.length}`, `active_ratio_${Math.round(ratio * 100)}pct`];
  if (ratio >= 0.5) {
    return state("break_not_taken", round2(Math.min(0.85, 0.5 + ratio / 2)), evidence, nowIso);
  }
  if (ratio <= 0.2) {
    return state("break_taken", 0.75, evidence, nowIso);
  }
  return state("break_uncertain", 0.5, evidence, nowIso);
}

function resolveInterruptibility({ presence, focus, continuousActivity, devices, nowIso }) {
  const evidence = [`presence:${presence.value}`, `focus:${focus.state.value}`];
  if (presence.value === "unknown") {
    return state("unknown", 0.3, [...evidence, "presence_unknown"], nowIso, ["presence_unknown"]);
  }
  if (presence.value === "possibly_away" || presence.value === "away") {
    return state("high", round2(Math.min(0.9, presence.confidence)), evidence, nowIso);
  }
  if (focus.state.value === "pomodoro_active" && presence.value === "active") {
    const deep = continuousActivity.value >= 25;
    if (deep) {
      evidence.push(`continuous_${continuousActivity.value}m`);
    }
    return state("low", deep ? 0.85 : 0.75, evidence, nowIso);
  }
  if (presence.value === "idle") {
    return state("high", 0.7, evidence, nowIso);
  }
  const audioBusy = devices.some((device) => device.audioActive === true);
  if (audioBusy) {
    evidence.push("audio_active");
    return state("medium", 0.6, evidence, nowIso);
  }
  return state("medium", 0.6, evidence, nowIso);
}

/**
 * How long audio has been playing without interruption, right now.
 *
 * Length is measured from timestamps rather than sample counts so a changed
 * poll interval cannot silently rescale it. A run shorter than the debounce
 * floor reports 0 minutes: notification chimes are not media.
 */
function resolveSustainedAudio(byDevice, { settings, nowIso }) {
  let best = { minutes: 0, samples: 0, deviceId: null };
  for (const entry of byDevice) {
    const history = Array.isArray(entry.recent) ? entry.recent : [];
    let index = history.length - 1;
    while (index >= 0 && history[index]?.signals?.audioActive === true) {
      index -= 1;
    }
    const run = history.slice(index + 1);
    if (run.length < settings.audioSustainedSamples) {
      continue;
    }
    const startMs = toMs(run[0].capturedAt);
    const endMs = toMs(run[run.length - 1].capturedAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      continue;
    }
    const minutes = Math.round((endMs - startMs) / 60000);
    if (minutes > best.minutes) {
      best = { minutes, samples: run.length, deviceId: entry.deviceId };
    }
  }
  if (!best.samples) {
    return { value: 0, confidence: 0.7, evidence: ["no_sustained_audio"], limitedBy: [], updatedAt: nowIso };
  }
  return {
    value: best.minutes,
    confidence: 0.75,
    evidence: [`audio_run_${best.samples}_samples`, `device:${best.deviceId}`],
    // It cannot tell playback from a microphone, or a lecture from a show.
    limitedBy: ["audio_content_unknown"],
    updatedAt: nowIso,
  };
}

/**
 * Share of recent samples with audio playing, plus how busy input was.
 *
 * A single long run is only one shape of media use. Real measurement
 * (2026-07-29) showed hours at 78-83% audio made of many 1.5-8 minute runs with
 * median idle of 3-5 seconds — scrolling comments, pausing, hunting the next
 * video. A sustained-run threshold misses that entirely, which is the whole
 * pattern worth noticing, so density is tracked alongside run length.
 *
 * `inputBusy` separates it from passive watching: low idle during audio means
 * hands on the keyboard, high idle means one long thing playing.
 */
function resolveAudioDensity(byDevice, { settings, nowIso, nowMs }) {
  const windowMs = settings.audioDensityWindowMinutes * 60000;
  let samples = 0;
  let withAudio = 0;
  const idleDuringAudio = [];
  for (const entry of byDevice) {
    for (const snapshot of Array.isArray(entry.recent) ? entry.recent : []) {
      const capturedMs = toMs(snapshot.capturedAt);
      if (!Number.isFinite(capturedMs) || nowMs - capturedMs > windowMs) {
        continue;
      }
      if (snapshot.signals?.screenLocked === true) {
        continue;
      }
      samples += 1;
      if (snapshot.signals?.audioActive === true) {
        withAudio += 1;
        const idle = normalizeNonNegative(snapshot.signals?.idleSeconds);
        if (idle !== null) {
          idleDuringAudio.push(idle);
        }
      }
    }
  }
  if (samples < settings.audioSustainedSamples) {
    return {
      value: 0,
      confidence: 0.3,
      evidence: [`samples_${samples}`, "insufficient_samples"],
      limitedBy: ["insufficient_samples"],
      inputBusy: null,
      updatedAt: nowIso,
    };
  }
  const percent = Math.round((withAudio / samples) * 100);
  const sorted = idleDuringAudio.slice().sort((left, right) => left - right);
  const medianIdle = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  return {
    value: percent,
    confidence: 0.75,
    evidence: [`audio_${percent}pct_of_${settings.audioDensityWindowMinutes}m`, `samples_${samples}`],
    limitedBy: ["audio_content_unknown"],
    // Null when audio never played in the window, so "not busy" is never faked.
    inputBusy: medianIdle === null ? null : medianIdle < settings.activeIdleSeconds / 2,
    medianIdleDuringAudio: medianIdle,
    updatedAt: nowIso,
  };
}

function resolveFatigue({ continuousActivity, settings, nowIso }) {
  if (continuousActivity.value >= settings.fatigueContinuousMinutes) {
    return state("likely", 0.5, [`continuous_activity_${continuousActivity.value}m`], nowIso);
  }
  // Phase 1 has no other admissible evidence. Health data is deliberately not
  // consulted here; it enters as a low-frequency band elsewhere.
  return state("unknown", 0.2, ["insufficient_evidence"], nowIso, ["insufficient_evidence"]);
}

function resolveLocationContext(devices, nowIso, settings = {}) {
  // A machine that never moves cannot say where its owner is. When one device is
  // named the location authority (the laptop that travels), a stationary desktop
  // reporting "campus" forever must not dilute or contradict it.
  const authority = normalizeText(settings.locationAuthorityDevice);
  if (authority) {
    const owner = devices.find((device) => device.deviceId === authority);
    if (owner && owner.dataFreshness.state !== "lost" && owner.locationContext !== "unknown") {
      return state(owner.locationContext, 0.85, [
        `${owner.deviceId}:${owner.locationContext}`,
        "location_authority",
      ], nowIso);
    }
    if (owner) {
      return state("unknown", 0.25, [
        `location_authority_unavailable:${authority}`,
      ], nowIso, [`location_authority_unavailable:${authority}`]);
    }
  }

  const known = devices
    .filter((device) => device.dataFreshness.state !== "lost" && device.locationContext !== "unknown")
    .sort((left, right) => (left.ageSeconds ?? Infinity) - (right.ageSeconds ?? Infinity));
  if (!known.length) {
    return state("unknown", 0.2, ["no_network_context"], nowIso, ["no_network_context"]);
  }
  const values = new Set(known.map((device) => device.locationContext));
  if (values.size > 1) {
    return state(known[0].locationContext, 0.5, [
      ...known.map((device) => `${device.deviceId}:${device.locationContext}`),
      "devices_disagree",
    ], nowIso, ["devices_disagree"]);
  }
  return state(known[0].locationContext, 0.8, known.map((device) => `${device.deviceId}:${device.locationContext}`), nowIso);
}

function resolveUserFreshness(devices, nowIso) {
  const ages = devices.map((device) => device.ageSeconds).filter((age) => Number.isFinite(age));
  return {
    asOf: nowIso,
    newestSnapshotAgeSeconds: ages.length ? Math.min(...ages) : null,
    oldestSnapshotAgeSeconds: ages.length ? Math.max(...ages) : null,
    devices: devices.map((device) => ({
      deviceId: device.deviceId,
      ageSeconds: device.ageSeconds,
      state: device.dataFreshness.state,
    })),
  };
}

function resolveAbandonedTimer({ focus, presence, timerStatus, intervals, nowMs, settings }) {
  if (focus.state.value !== "pomodoro_active" && focus.state.value !== "tracking_other") {
    return null;
  }
  if (presence.value !== "possibly_away" && presence.value !== "away") {
    return null;
  }
  const lastActivityMs = intervals.length ? intervals[intervals.length - 1].end : null;
  if (!Number.isFinite(lastActivityMs)) {
    return null;
  }
  const awayMinutes = Math.floor((nowMs - lastActivityMs) / 60000);
  if (awayMinutes < settings.abandonedTimerAwayMinutes) {
    return null;
  }
  const active = timerStatus?.active || {};
  return {
    // A candidate, never an edit: history is only rewritten after the user picks.
    sessionId: normalizeText(active.id) || null,
    status: "suspected_abandoned",
    confidence: round2(Math.min(0.9, presence.confidence)),
    awayMinutes,
    lastCredibleActivityAt: new Date(lastActivityMs).toISOString(),
    evidence: [`presence:${presence.value}`, `no_activity_${awayMinutes}m`, ...presence.evidence],
    options: ["end_at_last_activity", "keep_as_is", "manual_end_time"],
  };
}

// ---------------------------------------------------------------------------
// Explanation (for threshold tuning, not for the model)
// ---------------------------------------------------------------------------

const EVIDENCE_PHRASES = [
  [/^active_device:(.+)$/, (id) => `${id} had input just now`],
  [/^also_active:(.+)$/, (id) => `${id} was also active`],
  [/^idle_device:(.+)$/, (id) => `${id} is the freshest idle device`],
  [/^heartbeat_lost:(.+)$/, (id) => `${id} has not reported at all`],
  [/^snapshot_stale:(.+)$/, (id) => `${id}'s last snapshot is stale`],
  [/^possibly_away:(.+)$/, (id) => `${id} looks unattended`],
  [/^away:(.+)$/, (id) => `${id} looks unattended`],
  [/^idle:(.+)$/, (id) => `${id} is idle`],
  [/^heartbeat_lost_(.+)$/, (age) => `no snapshot for ${age}`],
  [/^snapshot_stale_(.+)$/, (age) => `snapshot is ${age} old`],
  [/^audio_sustained_(\d+)x$/, (count) => `audio has been playing for ${count} straight samples, so absence is less certain`],
  [/^idle_(.+)$/, (age) => `idle for ${age}`],
  [/^last_activity_(.+)_ago$/, (age) => `last input ${age} ago`],
  [/^continuous_activity_(\d+)m$/, (minutes) => `${minutes} minutes of unbroken work`],
  [/^merged_interval_(\d+)m$/, (minutes) => `${minutes} minutes of merged activity`],
  [/^audio_run_(\d+)_samples$/, (count) => `audio has run for ${count} consecutive samples`],
  [/^audio_(\d+)pct_of_(\d+)m$/, (percent) => `audio played for ${percent}% of the recent window`],
  [/^present_(\d+)m_of_(\d+)m$/, (minutes) => `at the machine for ${minutes} of the last 60 minutes`],
  [/^device:(.+)$/, (id) => `on ${id}`],
  [/^location_authority_unavailable:(.+)$/, (id) => `${id} is the location authority but has no usable reading`],
  [/^active_ratio_(\d+)pct$/, (percent) => `${percent}% of break samples showed input`],
  [/^samples_(\d+)$/, (count) => `${count} samples in the window`],
  [/^timer_mode:(.+)$/, (mode) => `a ${mode} timer is running`],
  [/^presence:(.+)$/, (value) => `presence reads ${value}`],
  [/^focus:(.+)$/, (value) => `focus reads ${value}`],
];

const STATIC_PHRASES = {
  screen_locked: "the screen is locked",
  display_off: "the display is asleep",
  display_on: "the display is awake",
  audio_active: "audio is playing, so absence is less certain",
  idle_unavailable: "the idle reading is missing",
  no_snapshot: "no snapshot has arrived",
  no_fresh_device: "no device reported recently",
  no_devices_registered: "no observer device is registered",
  no_network_context: "no network label is available",
  devices_disagree: "devices report different network contexts",
  insufficient_samples: "too few samples to judge the break",
  insufficient_evidence: "there is not enough admissible evidence",
  no_recent_activity: "no recent activity was recorded",
  no_sustained_audio: "no audio has been playing long enough to count",
  remote_session: "this machine is being screen-shared, so activity here is not physical presence",
  location_authority: "reported by the device designated as the location authority",
  audio_content_unknown: "audio cannot reveal whether this is a lecture or a show",
  no_active_timer: "no timer is running",
  no_break_running: "no break is running",
  break_start_unknown: "the break start time is unknown",
  presence_unknown: "presence itself is unknown",
  category_collection_disabled: "app-category collection is off by design",
  away_capped_by_silent_device: "a silent device cannot confirm absence, so confidence is capped",
  device_confidence_below_away_threshold: "no device is confident enough for away",
};

function phraseFor(code) {
  if (STATIC_PHRASES[code]) {
    return STATIC_PHRASES[code];
  }
  for (const [pattern, render] of EVIDENCE_PHRASES) {
    const match = pattern.exec(code);
    if (match) {
      return render(match[1]);
    }
  }
  return code;
}

function explainEntry(name, entry) {
  const supporting = (entry?.evidence || []).filter((code) => !(entry.limitedBy || []).includes(code));
  const limiting = entry?.limitedBy || [];
  const reason = limiting.length
    ? `${sentence(supporting.map(phraseFor)) || "no positive evidence"}; confidence is held back because ${sentence(limiting.map(phraseFor))}.`
    : `${sentence(supporting.map(phraseFor)) || "no positive evidence"}.`;
  return {
    state: name,
    value: entry?.value ?? "unknown",
    confidence: entry?.confidence ?? 0,
    reason: capitalize(reason),
    supporting_evidence: supporting.map(phraseFor),
    limiting_evidence: limiting.map(phraseFor),
    raw_evidence: entry?.evidence || [],
  };
}

/**
 * Human-readable trace of one aggregate. This is a debugging and calibration
 * surface — it is deliberately NOT part of what the agent sees, because prose
 * explanations in model context cost tokens and invite the model to argue with
 * a deterministic result instead of using it.
 */
function buildExplanation(summary) {
  if (!summary || typeof summary !== "object") {
    return { as_of: null, states: [], devices: [] };
  }
  return {
    as_of: summary.asOf,
    states: [
      explainEntry("presence", summary.presence),
      explainEntry("focus_state", summary.focusState),
      explainEntry("break_state", summary.breakState),
      explainEntry("interruptibility", summary.interruptibility),
      explainEntry("continuous_activity", {
        ...summary.continuousActivity,
        value: `${summary.continuousActivity?.value ?? 0}m`,
      }),
      explainEntry("sustained_audio", {
        ...summary.sustainedAudio,
        value: `${summary.sustainedAudio?.value ?? 0}m`,
      }),
      explainEntry("recent_presence", {
        ...summary.recentPresence,
        value: `${summary.recentPresence?.value ?? 0}m`,
      }),
      explainEntry("audio_density", {
        ...summary.audioDensity,
        value: `${summary.audioDensity?.value ?? 0}%`,
      }),
      explainEntry("possible_fatigue", summary.possibleFatigue),
      explainEntry("location_context", summary.locationContext),
    ],
    primary_active_device: summary.primaryActiveDevice,
    devices: (summary.devices || []).map((device) => ({
      device_id: device.deviceId,
      presence: device.presence.value,
      confidence: device.presence.confidence,
      age_seconds: device.ageSeconds,
      freshness: device.dataFreshness.state,
      reason: capitalize(`${sentence(device.presence.evidence.map(phraseFor)) || "no evidence"}.`),
    })),
    suspected_abandoned_timer: summary.suspectedAbandonedTimer,
  };
}

function sentence(parts) {
  const items = (Array.isArray(parts) ? parts : []).filter(Boolean);
  if (!items.length) {
    return "";
  }
  if (items.length === 1) {
    return items[0];
  }
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function capitalize(text) {
  const value = String(text || "");
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

// ---------------------------------------------------------------------------
// Interval math (union, never sum)
// ---------------------------------------------------------------------------

/**
 * Turn active samples from every device into one merged set of intervals.
 * Two devices active in the same minute produce one minute, not two.
 */
function buildActiveIntervalUnion(snapshots, { nowMs, settings }) {
  const raw = [];
  for (const snapshot of snapshots) {
    if (!isActiveSample(snapshot, settings)) {
      continue;
    }
    const capturedMs = toMs(snapshot.capturedAt);
    if (!Number.isFinite(capturedMs) || capturedMs > nowMs + 60000) {
      continue;
    }
    const idleSeconds = normalizeNonNegative(snapshot.signals?.idleSeconds) ?? 0;
    // The sample vouches for the stretch it directly observed: from the last
    // input it saw up to its own capture time, bounded so one sample after a
    // long silence cannot claim hours of activity.
    const reach = Math.min(settings.activeSampleReachSeconds, Math.max(idleSeconds, 60)) * 1000;
    raw.push({ start: capturedMs - reach, end: capturedMs });
  }
  raw.sort((left, right) => left.start - right.start);

  const merged = [];
  for (const interval of raw) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end + settings.continuousActivityGapSeconds * 1000) {
      last.end = Math.max(last.end, interval.end);
      continue;
    }
    merged.push({ ...interval });
  }
  return merged;
}

function resolveContinuousActivity(intervals, { nowMs, settings }) {
  if (!intervals.length) {
    return { value: 0, confidence: 0.6, evidence: ["no_recent_activity"], updatedAt: new Date(nowMs).toISOString() };
  }
  const last = intervals[intervals.length - 1];
  const sinceEndSeconds = Math.max(0, (nowMs - last.end) / 1000);
  if (sinceEndSeconds > settings.continuousActivityGapSeconds) {
    return {
      value: 0,
      confidence: 0.7,
      evidence: [`last_activity_${formatMinutes(Math.round(sinceEndSeconds))}_ago`],
      updatedAt: new Date(last.end).toISOString(),
    };
  }
  const minutes = Math.round((last.end - last.start) / 60000);
  return {
    value: minutes,
    confidence: 0.75,
    evidence: [`merged_interval_${minutes}m`, `intervals_${intervals.length}`],
    updatedAt: new Date(last.end).toISOString(),
  };
}

/**
 * True only when the most recent `audioSustainedSamples` snapshots all report
 * audio. Too few samples is not "sustained" — missing stays missing.
 */
function isAudioSustained(recentSnapshots, settings) {
  const samples = Array.isArray(recentSnapshots) ? recentSnapshots : [];
  const needed = settings.audioSustainedSamples;
  if (samples.length < needed) {
    return false;
  }
  return samples
    .slice(-needed)
    .every((snapshot) => snapshot?.signals?.audioActive === true);
}

/**
 * How many of the last `recentPresenceWindowMinutes` she was actually at the
 * machine, summed over the merged activity intervals.
 *
 * This is deliberately not `continuousActivity`: that resets after a five
 * minute gap, so reading a long document without touching anything would drop
 * it to zero. "Has she been around for a while" must survive normal pauses.
 */
function resolveRecentPresence(intervals, { nowMs, settings, nowIso }) {
  const windowStart = nowMs - settings.recentPresenceWindowMinutes * 60000;
  let coveredMs = 0;
  for (const interval of intervals) {
    const start = Math.max(interval.start, windowStart);
    const end = Math.min(interval.end, nowMs);
    if (end > start) {
      coveredMs += end - start;
    }
  }
  const minutes = Math.round(coveredMs / 60000);
  return {
    value: minutes,
    confidence: 0.8,
    evidence: [`present_${minutes}m_of_${settings.recentPresenceWindowMinutes}m`],
    limitedBy: [],
    windowMinutes: settings.recentPresenceWindowMinutes,
    updatedAt: nowIso,
  };
}

function isActiveSample(snapshot, settings) {
  const signals = snapshot?.signals && typeof snapshot.signals === "object" ? snapshot.signals : {};
  if (signals.screenLocked === true) {
    return false;
  }
  const idleSeconds = normalizeNonNegative(signals.idleSeconds);
  return idleSeconds !== null && idleSeconds < settings.activeIdleSeconds;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeSnapshots(snapshots) {
  return (Array.isArray(snapshots) ? snapshots : [])
    .filter((snapshot) => snapshot && typeof snapshot === "object")
    .map((snapshot) => ({
      deviceId: normalizeText(snapshot.deviceId) || "unknown-device",
      capturedAt: normalizeText(snapshot.capturedAt),
      signals: snapshot.signals && typeof snapshot.signals === "object" ? snapshot.signals : {},
    }))
    .filter((snapshot) => Number.isFinite(toMs(snapshot.capturedAt)))
    .sort((left, right) => toMs(left.capturedAt) - toMs(right.capturedAt));
}

function groupLatestByDevice(snapshots) {
  // Snapshots arrive sorted by capture time, so per-device history keeps that
  // order and the last entry is the current one.
  const byDevice = new Map();
  for (const snapshot of snapshots) {
    const history = byDevice.get(snapshot.deviceId);
    if (history) {
      history.push(snapshot);
      continue;
    }
    byDevice.set(snapshot.deviceId, [snapshot]);
  }
  return [...byDevice.entries()].map(([deviceId, history]) => ({
    deviceId,
    latest: history[history.length - 1],
    recent: history,
  }));
}

function resolveFreshness(ageSeconds, settings) {
  if (!Number.isFinite(ageSeconds)) {
    return { state: "lost", ageSeconds: null };
  }
  if (ageSeconds >= settings.snapshotHeartbeatLostSeconds) {
    return { state: "lost", ageSeconds };
  }
  if (ageSeconds >= settings.snapshotStaleSeconds) {
    return { state: "stale", ageSeconds };
  }
  return { state: "fresh", ageSeconds };
}

function resolveOptions(options = {}) {
  const resolved = { ...DEFAULTS, locationAuthorityDevice: "" };
  if (typeof options?.locationAuthorityDevice === "string") {
    resolved.locationAuthorityDevice = options.locationAuthorityDevice.trim();
  }
  for (const key of Object.keys(DEFAULTS)) {
    const value = Number(options?.[key]);
    if (Number.isFinite(value) && value > 0) {
      resolved[key] = value;
    }
  }
  return resolved;
}

/**
 * `limiting` holds the evidence that kept confidence *down* rather than the
 * evidence that produced the value. Threshold tuning needs both: "why this
 * state" and "why not more sure" are different questions, and only the second
 * one tells you whether a rule or a missing signal is the bottleneck.
 * Limiting codes also stay in `evidence` so existing consumers see everything.
 */
function state(value, confidence, evidence, updatedAt, limiting = []) {
  const limitedBy = Array.isArray(limiting) ? limiting.filter(Boolean) : [];
  return {
    value,
    confidence: round2(confidence),
    evidence: Array.isArray(evidence) ? evidence.filter(Boolean) : [],
    limitedBy,
    updatedAt: updatedAt || null,
  };
}

function formatMinutes(seconds) {
  if (!Number.isFinite(seconds)) {
    return "unknown";
  }
  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }
  return `${Math.floor(seconds / 60)}m`;
}

function round2(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  return Math.round(Math.max(0, Math.min(1, numeric)) * 100) / 100;
}

function toMs(value) {
  if (value instanceof Date) {
    return value.getTime();
  }
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeNonNegative(value) {
  // Number(null) and Number("") are 0, which would silently turn "we have no
  // idle reading" into "the user just typed". Missing must stay missing.
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null;
  }
  return numeric;
}

function normalizeEnum(value, allowed, fallback) {
  const text = normalizeText(value).toLowerCase();
  return allowed.includes(text) ? text : fallback;
}

module.exports = {
  DEFAULTS,
  PRESENCE_VALUES,
  estimateDeviceState,
  aggregateUserState,
  buildActiveIntervalUnion,
  buildExplanation,
};
