import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getRoute, ROUTES } from "./data/routes";
import { useFocusEngine } from "./hooks/useFocusEngine";
import { activeWindowCard } from "./lib/progress";
import { BASEMAPS, DEFAULT_BASEMAP } from "./lib/mapStyle";
import { STATION_CANTON } from "./data/regions";
import {
  loadHistory,
  loadLastRoute,
  saveLastRoute,
  clearHistory,
  loadPomodoroConfig,
  savePomodoroConfig,
  loadLinkEnabled,
  saveLinkEnabled,
  loadSoundEnabled,
  saveSoundEnabled,
  loadTerrain3d,
  saveTerrain3d,
} from "./lib/storage";
import { loadTravel, recordReach, type TravelStore } from "./lib/travel";
import { useTimeManager } from "./lib/timeManager";
import { startAmbience, stopAmbience, playArrivalChime } from "./lib/audio";
import type { PomodoroConfig, SessionRecord } from "./types";

import MapView from "./components/MapView";
import RouteSchematic from "./components/RouteSchematic";
import FocusControls from "./components/FocusControls";
import ElevationProfile from "./components/ElevationProfile";
import WindowCard from "./components/WindowCard";
import HistoryView from "./components/HistoryView";
import PomodoroSettings from "./components/PomodoroSettings";
import PassportView from "./components/PassportView";

type View = "journey" | "passport";

export default function App() {
  const [view, setView] = useState<View>("journey");
  const [routeId, setRouteId] = useState<string>(() => {
    const last = loadLastRoute();
    return (last && getRoute(last)?.id) || ROUTES[0].id;
  });
  const [history, setHistory] = useState<SessionRecord[]>([]);
  const [basemapId, setBasemapId] = useState<string>(DEFAULT_BASEMAP);
  const [pomodoro, setPomodoro] = useState<PomodoroConfig>(() => loadPomodoroConfig());
  const [travel, setTravel] = useState<TravelStore>(() => loadTravel());
  const [linkEnabled, setLinkEnabled] = useState<boolean>(() => loadLinkEnabled());
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => loadSoundEnabled());
  const [terrain3d, setTerrain3d] = useState<boolean>(() => loadTerrain3d());

  useEffect(() => setHistory(loadHistory()), []);

  // When linked, the Time Manager's focus session drives the train (one clock).
  const tm = useTimeManager(linkEnabled);
  const external = linkEnabled && tm.reachable ? tm.drive : null;

  const onRecorded = useCallback(() => setHistory(loadHistory()), []);
  const engine = useFocusEngine(routeId, pomodoro, onRecorded, external);

  const toggleLink = useCallback(() => {
    setLinkEnabled((v) => {
      const next = !v;
      saveLinkEnabled(next);
      return next;
    });
  }, []);

  const toggleTerrain = useCallback(() => {
    setTerrain3d((v) => {
      const next = !v;
      saveTerrain3d(next);
      return next;
    });
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled((v) => {
      const next = !v;
      saveSoundEnabled(next);
      // The click is a user gesture — unlock/resume the AudioContext now.
      if (next) void startAmbience();
      else stopAmbience();
      return next;
    });
  }, []);

  // Accumulate lifetime travel as the train advances (powers the passport).
  const reachedKm = engine.position.distanceKm;
  const focusedSeconds = engine.focusedSeconds;
  useEffect(() => {
    // Only accumulate once the journey is actually underway, so merely opening
    // the app (train parked at the origin) doesn't collect its canton.
    if (focusedSeconds <= 0) return;
    const focusMin = focusedSeconds / 60;
    const cantons = engine.model.stations
      .filter((s) => s.arrivalMin <= focusMin)
      .map((s) => STATION_CANTON[s.id])
      .filter(Boolean);
    setTravel((prev) => recordReach(prev, routeId, reachedKm, engine.model.totalKm, cantons));
  }, [routeId, reachedKm, focusedSeconds, engine.model]);

  const selectRoute = useCallback((id: string) => {
    setRouteId(id);
    saveLastRoute(id);
  }, []);

  const updatePomodoro = useCallback((cfg: PomodoroConfig) => {
    setPomodoro(cfg);
    savePomodoroConfig(cfg);
  }, []);

  const card = useMemo(
    () => activeWindowCard(engine.model, engine.position.progress),
    [engine.model, engine.position.progress],
  );

  // On a break — standalone, or mirrored from the Time Manager's break session.
  const onBreak = engine.pomodoroPhase !== "focus";

  // Train rumble plays only while the train is actually moving.
  const moving = engine.state === "running" && !onBreak;
  useEffect(() => {
    if (soundEnabled && moving) void startAmbience();
    else stopAmbience();
  }, [soundEnabled, moving]);
  useEffect(() => () => stopAmbience(), []); // silence on unmount

  // Sound a station chime each time the train pulls into a new station.
  const atStationId = engine.position.atStation?.id ?? null;
  const lastStationIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (atStationId && atStationId !== lastStationIdRef.current) {
      lastStationIdRef.current = atStationId;
      if (soundEnabled) playArrivalChime();
    }
  }, [atStationId, soundEnabled]);

  const linkLabel = !linkEnabled
    ? "Link Time Manager"
    : tm.reachable
      ? tm.drive?.state === "running"
        ? "Linked · focusing"
        : tm.drive?.state === "paused"
          ? "Linked · paused"
          : "Linked · idle"
      : "Linked · offline";

  return (
    <div className={`app ${onBreak && view === "journey" ? "on-break" : ""}`}>
      <header className="topbar">
        <div className="brand">
          <a className="tm-back" href="/" title="Back to the Time Manager">‹ Time Manager</a>
          <span className="brand-mark">🚆</span>
          <span className="brand-name">Swiss Focus Rail</span>
          <div className="view-tabs">
            <button className={`view-tab ${view === "journey" ? "on" : ""}`} onClick={() => setView("journey")}>Journey</button>
            <button className={`view-tab ${view === "passport" ? "on" : ""}`} onClick={() => setView("passport")}>Passport</button>
          </div>
        </div>
        <div className="topbar-right">
          {view === "journey" && (
            <div className="basemap-pick">
              {BASEMAPS.map((b) => (
                <button
                  key={b.id}
                  className={`chip ${basemapId === b.id ? "on" : ""}`}
                  onClick={() => setBasemapId(b.id)}
                >
                  {b.label}
                </button>
              ))}
              {basemapId !== "schematic" && <button
                className={`chip chip-3d ${terrain3d ? "on" : ""}`}
                onClick={toggleTerrain}
                title="3D terrain — tilt the map over real elevation"
              >
                ⛰ 3D
              </button>}
            </div>
          )}
          <button
            className={`sound-toggle ${soundEnabled ? "on" : ""}`}
            onClick={toggleSound}
            title={soundEnabled ? "Mute train sound" : "Train ambience + station chimes"}
            aria-label={soundEnabled ? "Mute sound" : "Enable sound"}
          >
            {soundEnabled ? "🔊" : "🔇"}
          </button>
          <button
            className={`link-toggle ${linkEnabled ? (tm.reachable ? "on" : "off") : ""}`}
            onClick={toggleLink}
            title="Drive the train from your Time Manager's focus session"
          >
            <span className="link-dot" />
            {linkLabel}
          </button>
        </div>
      </header>

      {view === "passport" ? (
        <main className="layout passport-layout">
          <PassportView travel={travel} routeId={routeId} />
        </main>
      ) : (
        <main className="layout">
          <aside className="panel left">
            <FocusControls
              routes={ROUTES}
              selectedRouteId={routeId}
              onSelectRoute={selectRoute}
              engine={engine}
              longEvery={pomodoro.longEvery}
            />
            <PomodoroSettings config={pomodoro} onChange={updatePomodoro} />
          </aside>

          <section className="stage">
            {basemapId === "schematic"
              ? <RouteSchematic model={engine.model} distanceKm={reachedKm} position={engine.position} />
              : <MapView model={engine.model} position={engine.position} basemapId={basemapId} terrain3d={terrain3d} />}
            {engine.model.points[0]?.elevationM != null && (
              <ElevationProfile model={engine.model} position={engine.position} />
            )}
            {onBreak && (
              <div className="break-banner">
                {engine.pomodoroPhase === "longBreak" ? "Long break" : "Short break"} ·
                the train is resting
              </div>
            )}
            {engine.state === "arrived" && (
              <div className="arrival">
                <div className="arrival-card">
                  <p className="arrival-kicker">Arrived</p>
                  <h2>{engine.model.route.to}</h2>
                  <p>
                    You rode the whole {engine.model.route.name} on{" "}
                    {Math.round(engine.model.totalMin)} focused minutes.
                  </p>
                  <button className="btn primary" onClick={engine.reset}>Ride again</button>
                </div>
              </div>
            )}
          </section>

          <aside className="panel right">
            <WindowCard card={card} routeName={engine.model.route.name} onBreak={onBreak} />
            <HistoryView
              history={history}
              onClear={() => {
                clearHistory();
                setHistory([]);
              }}
            />
          </aside>
        </main>
      )}
    </div>
  );
}
