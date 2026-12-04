import { useMemo, useState } from "react";
import type { SessionRecord } from "../types";
import { km, minutesLabel } from "../lib/format";

type Period = "day" | "week" | "month";

interface Props {
  history: SessionRecord[];
  onClear: () => void;
}

function periodStart(period: Period): number {
  const now = new Date();
  if (period === "day") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  }
  if (period === "week") {
    const day = (now.getDay() + 6) % 7; // Monday = 0
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day);
    return monday.getTime();
  }
  return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
}

export default function HistoryView({ history, onClear }: Props) {
  const [period, setPeriod] = useState<Period>("day");

  const { inPeriod, totals } = useMemo(() => {
    const start = periodStart(period);
    const inPeriod = history.filter((h) => new Date(h.endedAt).getTime() >= start);
    const totals = inPeriod.reduce(
      (acc, h) => {
        acc.sessions += 1;
        acc.minutes += h.focusedMinutes;
        acc.distance += h.distanceKm;
        acc.stations += h.stationsPassed.length;
        acc.pomodoros += h.pomodoros ?? 0;
        acc.completed += h.completed ? 1 : 0;
        return acc;
      },
      { sessions: 0, minutes: 0, distance: 0, stations: 0, pomodoros: 0, completed: 0 },
    );
    return { inPeriod, totals };
  }, [history, period]);

  return (
    <div className="history">
      <div className="history-head">
        <h3>Journey log</h3>
        <div className="seg">
          {(["day", "week", "month"] as Period[]).map((p) => (
            <button
              key={p}
              className={`seg-btn ${period === p ? "on" : ""}`}
              onClick={() => setPeriod(p)}
            >
              {p[0].toUpperCase() + p.slice(1)}
            </button>
          ))}
        </div>
      </div>

      <div className="summary-grid">
        <Stat label="Sessions" value={String(totals.sessions)} />
        <Stat label="Focused" value={minutesLabel(totals.minutes)} />
        <Stat label="🍅 Pomodoros" value={String(totals.pomodoros)} />
        <Stat label="Distance" value={km(totals.distance)} />
        <Stat label="Stations" value={String(totals.stations)} />
      </div>

      <ul className="session-list">
        {inPeriod.length === 0 && (
          <li className="session-empty">No journeys yet this {period}. Start one. 🚆</li>
        )}
        {inPeriod.map((h) => (
          <li key={h.id} className="session-row">
            <div className="session-main">
              <span className="session-route">{h.routeName}</span>
              <span className="session-when">
                {new Date(h.endedAt).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </div>
            <div className="session-meta">
              {minutesLabel(h.focusedMinutes)} · {km(h.distanceKm)}
              {(h.pomodoros ?? 0) > 0 && <span>· 🍅 {h.pomodoros}</span>}
              {h.completed && <span className="badge">arrived</span>}
              {h.stationsPassed.length > 0 && (
                <span className="session-stations">{h.stationsPassed.join(" · ")}</span>
              )}
            </div>
          </li>
        ))}
      </ul>

      {history.length > 0 && (
        <button className="btn ghost danger small" onClick={onClear}>Clear history</button>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}
