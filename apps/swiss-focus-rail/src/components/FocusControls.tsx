import type { Route } from "../types";
import type { FocusEngine } from "../hooks/useFocusEngine";
import { clock, km, minutesLabel } from "../lib/format";

interface Props {
  routes: Route[];
  selectedRouteId: string;
  onSelectRoute: (id: string) => void;
  engine: FocusEngine;
  longEvery: number;
}

export default function FocusControls({
  routes,
  selectedRouteId,
  onSelectRoute,
  engine,
  longEvery,
}: Props) {
  const { model, state, focusedSeconds, position, sessionActive } = engine;
  const route = model.route;
  const onBreak = engine.pomodoroPhase !== "focus";

  const pct = Math.round(position.progress * 100);
  const phaseLabel =
    state === "arrived"
      ? "Arrived"
      : engine.pomodoroPhase === "longBreak"
        ? "Long break"
        : engine.pomodoroPhase === "shortBreak"
          ? "Short break"
          : state === "running"
            ? "Focus"
            : state === "paused"
              ? "Paused"
              : "Ready to focus";

  const status = describeStatus(engine);
  // Dots for the current cycle toward the next long break.
  const cyclePos = engine.completedPomodoros % longEvery;

  return (
    <div className="controls">
      <div className="route-pick">
        <label className="field-label" htmlFor="route">Route</label>
        <select
          id="route"
          value={selectedRouteId}
          onChange={(e) => onSelectRoute(e.target.value)}
          disabled={state === "running"}
        >
          {routes.map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </select>
        <p className="tagline">{route.tagline}</p>
      </div>

      <div className="timer-block">
        <div className={`phase-label ${onBreak ? "is-break" : ""}`}>{phaseLabel}</div>
        <div className={`timer ${state} ${onBreak ? "break" : ""}`}>
          {clock(engine.linked || state === "arrived" ? focusedSeconds : engine.intervalRemainingSec)}
        </div>
        {engine.linked ? (
          <div className="tm-indicator" title="Driven by your Time Manager focus session">
            🚆 driven by Time Manager{engine.tmTaskTitle ? ` · ${engine.tmTaskTitle}` : ""}
          </div>
        ) : (
          <div className="pomodoro-dots" title={`${engine.completedPomodoros} pomodoros this session`}>
            {Array.from({ length: longEvery }).map((_, i) => (
              <span key={i} className={`pdot ${i < cyclePos ? "on" : ""}`} />
            ))}
            <span className="pomodoro-count">🍅 {engine.completedPomodoros}</span>
          </div>
        )}
        {engine.coasting && (
          <div className="coasting-hint">⤳ break&apos;s due — coasting to the next station…</div>
        )}
        <div className="timer-sub">
          {minutesLabel(focusedSeconds / 60)} focused · {minutesLabel(model.totalMin)} to arrival
        </div>
      </div>

      <div className="status">
        <div className={`status-phase ${onBreak ? "phase-break" : `phase-${position.phase}`}`}>
          {status.head}
        </div>
        <div className="status-detail">{status.detail}</div>
      </div>

      <div className="progress">
        <div className="progress-bar">
          <div className="progress-fill" style={{ width: `${pct}%` }} />
          {model.stations.map((s) => (
            <span
              key={s.id}
              className="progress-tick"
              style={{ left: `${(s.distanceKm / model.totalKm) * 100}%` }}
              title={s.name}
            />
          ))}
        </div>
        <div className="progress-meta">
          <span>{km(position.distanceKm)}</span>
          <span>{pct}%</span>
          <span>{km(model.totalKm)}</span>
        </div>
      </div>

      <div className="buttons">
        {engine.linked ? (
          <>
            {state === "arrived" ? (
              <button className="btn primary" onClick={engine.reset}>Ride again</button>
            ) : (
              <p className="link-hint">
                {onBreak
                  ? "On a break in your Time Manager — the train is resting at the platform."
                  : state === "running"
                    ? "Focusing in your Time Manager — the train is rolling."
                    : "Start a focus session in your Time Manager to roll the train."}
              </p>
            )}
            {focusedSeconds > 0 && state !== "running" && (
              <button className="btn ghost danger" onClick={engine.reset}>Reset route</button>
            )}
          </>
        ) : (
          <>
            {state === "arrived" ? (
              <button className="btn primary" onClick={engine.reset}>Ride again</button>
            ) : state === "running" ? (
              <button className="btn primary" onClick={engine.pause}>Pause</button>
            ) : (
              <button className="btn primary" onClick={engine.start}>
                {focusedSeconds > 0 ? "Resume" : "Start"}
              </button>
            )}

            {onBreak && state !== "arrived" && (
              <button className="btn ghost" onClick={engine.skipBreak}>Skip break</button>
            )}
            {sessionActive && state !== "arrived" && (
              <button className="btn ghost" onClick={engine.endSession}>End session</button>
            )}
            {focusedSeconds > 0 && state !== "running" && (
              <button className="btn ghost danger" onClick={engine.reset}>Reset route</button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function describeStatus(engine: FocusEngine): { head: string; detail: string } {
  const { state, position, model } = engine;
  const route = model.route;
  const prev = model.stations[position.lastStationIndex];
  const next = position.nextStation;

  // On a break, the train is resting wherever it is.
  if (engine.pomodoroPhase !== "focus") {
    const where =
      position.phase === "dwelling" && position.atStation
        ? `at ${position.atStation.name}`
        : next
          ? `between ${prev.name} and ${next.name}`
          : "on the line";
    return { head: `Resting ${where}`, detail: "Look out the window. Rest your eyes." };
  }

  if (state === "arrived") {
    return { head: `Arrived in ${route.to}`, detail: "Journey complete. Well focused." };
  }
  if (position.phase === "dwelling" && position.atStation) {
    return {
      head: `Stopped at ${position.atStation.name}`,
      detail: next ? `Next: ${next.name}` : "Final stop ahead",
    };
  }
  if (state === "idle" && position.distanceKm === 0) {
    return { head: `Ready to depart ${route.from}`, detail: "Press Start to roll." };
  }
  if (next) {
    const mins = Math.max(0, Math.ceil(position.minutesToNextStation));
    return {
      head: `${prev.name} → ${next.name}`,
      detail:
        state === "paused"
          ? `Paused between ${prev.name} and ${next.name} · next stop in ${mins} min`
          : `Next stop ${next.name} in ${mins} min`,
    };
  }
  return { head: "En route", detail: "" };
}
