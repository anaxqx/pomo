// ---------------------------------------------------------------------------
// useFocusEngine — the single source of truth for a journey + its Pomodoro
// overlay.
//
// The journey advances on *accumulated focus seconds*: while a focus interval
// runs we add real elapsed time (train moves); while paused or on a break we
// add nothing (train rests). A Pomodoro cycle is layered on top — focus →
// short break, with a long break every Nth focus — but it does NOT change the
// real timetable: breaks simply pause the train wherever it is.
//
// A "session" runs from Start (out of idle/paused) until End or arrival;
// Pause/Resume and break transitions inside it do not split it.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  JourneyState,
  PomodoroConfig,
  PomodoroPhase,
  RouteModel,
  SessionRecord,
  TmDrive,
} from "../types";
import { buildRouteModel, positionAt, stationsPassed } from "../lib/progress";
import { getRoute } from "../data/routes";
import {
  addSession,
  clearProgress,
  loadProgress,
  newId,
  saveProgress,
} from "../lib/storage";

const TICK_MS = 200;

interface SessionAnchor {
  startSeconds: number;
  stationsAtStart: number;
}

/** Scheduled arrival (minutes) of the next station strictly after focusMin. */
function nextStationArrivalMin(model: RouteModel, focusMin: number): number | null {
  const s = model.stations.find((st) => st.arrivalMin > focusMin + 1e-6);
  return s ? s.arrivalMin : null;
}

export interface FocusEngine {
  model: RouteModel;
  state: JourneyState;
  focusedSeconds: number;
  position: ReturnType<typeof positionAt>;
  sessionActive: boolean;
  // Pomodoro overlay:
  pomodoroPhase: PomodoroPhase;
  /** Length of the current interval (focus or break), in seconds. */
  intervalLengthSec: number;
  /** Seconds remaining in the current interval. */
  intervalRemainingSec: number;
  /** Focus intervals completed in the current session. */
  completedPomodoros: number;
  /** Focus interval is over but we're coasting to the next station before resting. */
  coasting: boolean;
  /** True when the clock is being driven by the Time Manager (no local timer). */
  linked: boolean;
  /** Task being focused on in the Time Manager, when linked. */
  tmTaskTitle: string | null;
  start: () => void;
  pause: () => void;
  endSession: () => void;
  skipBreak: () => void;
  reset: () => void;
}

export function useFocusEngine(
  routeId: string,
  config: PomodoroConfig,
  onSessionRecorded?: (rec: SessionRecord) => void,
  external: TmDrive | null = null,
): FocusEngine {
  const model = useMemo(
    () => buildRouteModel(getRoute(routeId)!, config.stationDwellSec),
    [routeId, config.stationDwellSec],
  );
  const totalSeconds = model.totalMin * 60;
  const linked = external !== null;

  const focusSec = Math.max(1, config.focusMin) * 60;
  const shortSec = Math.max(1, config.shortBreakMin) * 60;
  const longSec = Math.max(1, config.longBreakMin) * 60;
  const longEvery = Math.max(1, config.longEvery);
  const coastMin = Math.max(0, config.coastToStationMin);

  const [focusedSeconds, setFocusedSeconds] = useState(0);
  const [state, setState] = useState<JourneyState>("idle");
  const [phase, setPhase] = useState<PomodoroPhase>("focus");
  const [intervalElapsed, setIntervalElapsed] = useState(0);
  const [completed, setCompleted] = useState(0);
  const [coasting, setCoasting] = useState(false);

  // Mutable mirrors so the clock tick reads current values without stale closures.
  const fsRef = useRef(0);
  const ieRef = useRef(0);
  const phaseRef = useRef<PomodoroPhase>("focus");
  const compRef = useRef(0);
  const anchorRef = useRef<SessionAnchor | null>(null);
  const lastTickRef = useRef(0);
  const lastSavedSecRef = useRef(-1);
  // Time Manager drive bookkeeping (linked mode).
  const tmSessionRef = useRef<string | null>(null);
  const tmLastElapsedRef = useRef(0);
  // Coast-to-station break bookkeeping (standalone mode).
  const breakPendingRef = useRef(false);
  const coastTargetSecRef = useRef(0);

  const breakLenFor = useCallback(
    (p: PomodoroPhase) => (p === "longBreak" ? longSec : shortSec),
    [longSec, shortSec],
  );

  // Load saved progress whenever the route changes.
  useEffect(() => {
    const saved = loadProgress(routeId);
    anchorRef.current = null;
    ieRef.current = 0;
    phaseRef.current = "focus";
    compRef.current = 0;
    breakPendingRef.current = false;
    coastTargetSecRef.current = 0;
    setIntervalElapsed(0);
    setPhase("focus");
    setCompleted(0);
    setCoasting(false);
    if (saved && saved.focusedSeconds > 0) {
      const secs = Math.min(saved.focusedSeconds, totalSeconds);
      fsRef.current = secs;
      setFocusedSeconds(secs);
      setState(secs >= totalSeconds ? "arrived" : "paused");
    } else {
      fsRef.current = 0;
      setFocusedSeconds(0);
      setState("idle");
    }
  }, [routeId, totalSeconds]);

  const persist = useCallback(
    (secs: number) => {
      saveProgress({ routeId, focusedSeconds: secs, updatedAt: Date.now() });
    },
    [routeId],
  );

  const finalise = useCallback(
    (endSeconds: number, isComplete: boolean) => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const startKm = positionAt(model, anchor.startSeconds).distanceKm;
      const endPos = positionAt(model, endSeconds);
      const passedNow = stationsPassed(model, endSeconds);
      const rec: SessionRecord = {
        id: newId(),
        endedAt: new Date().toISOString(),
        routeId,
        routeName: model.route.name,
        startProgress: model.totalKm > 0 ? startKm / model.totalKm : 0,
        endProgress: endPos.progress,
        focusedMinutes: Math.round(((endSeconds - anchor.startSeconds) / 60) * 10) / 10,
        distanceKm: Math.round((endPos.distanceKm - startKm) * 10) / 10,
        stationsPassed: passedNow.slice(anchor.stationsAtStart),
        completed: isComplete,
        pomodoros: compRef.current,
      };
      anchorRef.current = null;
      addSession(rec);
      onSessionRecorded?.(rec);
    },
    [model, routeId, onSessionRecorded],
  );

  // The running clock: focus advances the train; breaks count down in place.
  // Disabled while linked — the Time Manager drives instead (effect below).
  useEffect(() => {
    if (state !== "running" || linked) return;
    lastTickRef.current = performance.now();
    const handle = window.setInterval(() => {
      const now = performance.now();
      const dt = (now - lastTickRef.current) / 1000;
      lastTickRef.current = now;

      if (phaseRef.current === "focus") {
        const next = Math.min(fsRef.current + dt, totalSeconds);
        fsRef.current = next;
        setFocusedSeconds(next);

        const whole = Math.floor(next);
        if (whole !== lastSavedSecRef.current) {
          lastSavedSecRef.current = whole;
          persist(next);
        }

        ieRef.current += dt;
        const beginBreak = () => {
          compRef.current += 1;
          setCompleted(compRef.current);
          const nextPhase: PomodoroPhase =
            compRef.current % longEvery === 0 ? "longBreak" : "shortBreak";
          phaseRef.current = nextPhase;
          setPhase(nextPhase);
          ieRef.current = 0;
          breakPendingRef.current = false;
          setCoasting(false);
        };
        if (!breakPendingRef.current && ieRef.current >= focusSec) {
          // Focus interval done: if the next station is close, coast to it and
          // rest there; otherwise stop where we are.
          const focusMin = next / 60;
          const nsArr = nextStationArrivalMin(model, focusMin);
          if (nsArr !== null && nsArr - focusMin <= coastMin) {
            breakPendingRef.current = true;
            coastTargetSecRef.current = nsArr * 60;
            setCoasting(true);
          } else {
            beginBreak();
          }
        } else if (breakPendingRef.current && next >= coastTargetSecRef.current) {
          beginBreak();
        }
        setIntervalElapsed(ieRef.current);

        if (next >= totalSeconds) {
          finalise(totalSeconds, true);
          persist(totalSeconds);
          setState("arrived");
        }
      } else {
        // On a break: train rests, interval counts down.
        ieRef.current += dt;
        if (ieRef.current >= breakLenFor(phaseRef.current)) {
          phaseRef.current = "focus";
          setPhase("focus");
          ieRef.current = 0;
        }
        setIntervalElapsed(ieRef.current);
      }
    }, TICK_MS);
    return () => window.clearInterval(handle);
  }, [state, linked, model, coastMin, totalSeconds, focusSec, longEvery, breakLenFor, persist, finalise]);

  // Linked clock: the Time Manager's session drives the train. On focus modes
  // (pomo/stopwatch) we add the increments of its elapsed seconds to the journey
  // (so the train accumulates across TM sessions). On the TM's break modes
  // (short_break/long_break) the train rests — and, like the standalone coast,
  // it first rolls to the next station if one is within reach, parking there for
  // the break. Other modes (meal/admin/drift) simply hold the train.
  useEffect(() => {
    if (!external) return;

    const mode = external.mode;
    const isFocusMode = mode === "pomo" || mode === "stopwatch" || mode === null;
    const isBreakMode = mode === "short_break" || mode === "long_break";

    // New TM session, or its clock reset: re-baseline without jumping the train.
    if (external.sessionId !== tmSessionRef.current || external.elapsedSeconds < tmLastElapsedRef.current) {
      tmSessionRef.current = external.sessionId;
      tmLastElapsedRef.current = external.elapsedSeconds;
    }

    // idle: the TM session ended — close out the rail session.
    if (external.state === "idle") {
      if (anchorRef.current) {
        finalise(fsRef.current, fsRef.current >= totalSeconds);
        persist(fsRef.current);
      }
      tmSessionRef.current = null;
      if (phaseRef.current !== "focus") {
        phaseRef.current = "focus";
        setPhase("focus");
      }
      setCoasting(false);
      setState((s) => (s === "arrived" ? s : "paused"));
      return;
    }

    if (isBreakMode) {
      const targetPhase: PomodoroPhase = mode === "long_break" ? "longBreak" : "shortBreak";
      // Entering the break: count the pomodoro and coast to the next station if
      // it's close, so the rest happens at a platform rather than mid-track.
      if (phaseRef.current === "focus") {
        compRef.current += 1;
        setCompleted(compRef.current);
        const focusMin = fsRef.current / 60;
        const nsArr = nextStationArrivalMin(model, focusMin);
        if (nsArr !== null && nsArr - focusMin <= coastMin) {
          const coasted = Math.min(nsArr * 60, totalSeconds);
          fsRef.current = coasted;
          setFocusedSeconds(coasted);
          persist(coasted);
        }
      }
      // Consume the break's elapsed so resuming focus doesn't jump the train.
      tmLastElapsedRef.current = external.elapsedSeconds;
      if (phaseRef.current !== targetPhase) {
        phaseRef.current = targetPhase;
        setPhase(targetPhase);
      }
      setCoasting(false);
      setState((s) => (s === "arrived" ? s : external.state === "paused" ? "paused" : "running"));
      return;
    }

    // Focus modes (and unknown/legacy modes) move the train.
    if (phaseRef.current !== "focus") {
      phaseRef.current = "focus";
      setPhase("focus");
    }

    if (external.state === "paused" || !isFocusMode) {
      // Paused, or a non-focus activity (meal/admin/drift): hold the train.
      tmLastElapsedRef.current = external.elapsedSeconds;
      setState((s) => (s === "arrived" ? s : "paused"));
      return;
    }

    // Running focus: advance the journey by the TM's elapsed increments.
    if (fsRef.current >= totalSeconds) {
      setState((s) => (s === "arrived" ? s : "arrived"));
      return;
    }
    if (!anchorRef.current) {
      anchorRef.current = {
        startSeconds: fsRef.current,
        stationsAtStart: stationsPassed(model, fsRef.current).length,
      };
      compRef.current = 0;
      setCompleted(0);
    }
    const delta = external.elapsedSeconds - tmLastElapsedRef.current;
    if (delta > 0) {
      tmLastElapsedRef.current = external.elapsedSeconds;
      const next = Math.min(fsRef.current + delta, totalSeconds);
      fsRef.current = next;
      setFocusedSeconds(next);
      const whole = Math.floor(next);
      if (whole !== lastSavedSecRef.current) {
        lastSavedSecRef.current = whole;
        persist(next);
      }
      if (next >= totalSeconds) {
        finalise(totalSeconds, true);
        persist(totalSeconds);
        setState("arrived");
        return;
      }
    }
    setState((s) => (s === "arrived" ? s : "running"));
  }, [external, model, totalSeconds, coastMin, persist, finalise]);

  const start = useCallback(() => {
    setState((s) => {
      if (s === "arrived") return s;
      if (!anchorRef.current) {
        anchorRef.current = {
          startSeconds: fsRef.current,
          stationsAtStart: stationsPassed(model, fsRef.current).length,
        };
        // New session: reset the Pomodoro counter for cadence + history.
        compRef.current = 0;
        ieRef.current = 0;
        phaseRef.current = "focus";
        setCompleted(0);
        setIntervalElapsed(0);
        setPhase("focus");
      }
      lastTickRef.current = performance.now();
      return "running";
    });
  }, [model]);

  const pause = useCallback(() => {
    setState((s) => (s === "running" ? "paused" : s));
    persist(fsRef.current);
  }, [persist]);

  const endSession = useCallback(() => {
    if (anchorRef.current) finalise(fsRef.current, fsRef.current >= totalSeconds);
    persist(fsRef.current);
    setState((s) => (s === "running" ? "paused" : s));
  }, [finalise, totalSeconds, persist]);

  const skipBreak = useCallback(() => {
    if (phaseRef.current === "focus") return;
    phaseRef.current = "focus";
    ieRef.current = 0;
    setPhase("focus");
    setIntervalElapsed(0);
  }, []);

  const reset = useCallback(() => {
    anchorRef.current = null;
    lastSavedSecRef.current = -1;
    fsRef.current = 0;
    ieRef.current = 0;
    phaseRef.current = "focus";
    compRef.current = 0;
    breakPendingRef.current = false;
    coastTargetSecRef.current = 0;
    clearProgress(routeId);
    setFocusedSeconds(0);
    setIntervalElapsed(0);
    setPhase("focus");
    setCompleted(0);
    setCoasting(false);
    setState("idle");
  }, [routeId]);

  const position = useMemo(() => positionAt(model, focusedSeconds), [model, focusedSeconds]);

  const intervalLengthSec = phase === "focus" ? focusSec : breakLenFor(phase);
  const intervalRemainingSec = Math.max(0, intervalLengthSec - intervalElapsed);

  return {
    model,
    state,
    focusedSeconds,
    position,
    sessionActive: anchorRef.current !== null,
    pomodoroPhase: phase,
    intervalLengthSec,
    intervalRemainingSec,
    completedPomodoros: completed,
    coasting,
    linked,
    tmTaskTitle: external?.taskTitle ?? null,
    start,
    pause,
    endSession,
    skipBreak,
    reset,
  };
}
