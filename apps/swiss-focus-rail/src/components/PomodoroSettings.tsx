import type { PomodoroConfig } from "../types";

interface Props {
  config: PomodoroConfig;
  onChange: (cfg: PomodoroConfig) => void;
}

const FIELDS: { key: keyof PomodoroConfig; label: string; suffix: string; min: number; max: number }[] = [
  { key: "focusMin", label: "Focus", suffix: "min", min: 1, max: 120 },
  { key: "shortBreakMin", label: "Short break", suffix: "min", min: 1, max: 60 },
  { key: "longBreakMin", label: "Long break", suffix: "min", min: 1, max: 60 },
  { key: "longEvery", label: "Long break every", suffix: "×", min: 2, max: 12 },
  { key: "stationDwellSec", label: "Station stop", suffix: "sec", min: 0, max: 120 },
];

export default function PomodoroSettings({ config, onChange }: Props) {
  return (
    <details className="settings">
      <summary>Pomodoro settings</summary>
      <div className="settings-grid">
        {FIELDS.map((f) => (
          <label key={f.key} className="settings-field">
            <span>{f.label}</span>
            <span className="settings-input">
              <input
                type="number"
                min={f.min}
                max={f.max}
                value={config[f.key]}
                onChange={(e) => {
                  const v = Math.max(f.min, Math.min(f.max, Number(e.target.value) || f.min));
                  onChange({ ...config, [f.key]: v });
                }}
              />
              <em>{f.suffix}</em>
            </span>
          </label>
        ))}
      </div>
    </details>
  );
}
