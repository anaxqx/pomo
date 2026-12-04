// localStorage persistence: per-route resume progress + session history.

import { DEFAULT_POMODORO } from "../types";
import type { PomodoroConfig, SavedProgress, SessionRecord } from "../types";

const PROGRESS_KEY = "sfr.progress.v1"; // map of routeId -> SavedProgress
const HISTORY_KEY = "sfr.history.v1"; // SessionRecord[]
const LAST_ROUTE_KEY = "sfr.lastRoute.v1";
const POMODORO_KEY = "sfr.pomodoro.v1";

function readJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota / private mode — ignore for MVP */
  }
}

// --- Resume progress ---------------------------------------------------------

type ProgressMap = Record<string, SavedProgress>;

export function loadProgress(routeId: string): SavedProgress | undefined {
  return readJSON<ProgressMap>(PROGRESS_KEY, {})[routeId];
}

export function saveProgress(p: SavedProgress): void {
  const all = readJSON<ProgressMap>(PROGRESS_KEY, {});
  all[p.routeId] = p;
  writeJSON(PROGRESS_KEY, all);
}

export function clearProgress(routeId: string): void {
  const all = readJSON<ProgressMap>(PROGRESS_KEY, {});
  delete all[routeId];
  writeJSON(PROGRESS_KEY, all);
}

// --- History -----------------------------------------------------------------

export function loadHistory(): SessionRecord[] {
  return readJSON<SessionRecord[]>(HISTORY_KEY, []);
}

export function addSession(record: SessionRecord): SessionRecord[] {
  const all = loadHistory();
  all.unshift(record);
  writeJSON(HISTORY_KEY, all);
  return all;
}

export function clearHistory(): void {
  writeJSON(HISTORY_KEY, []);
}

// --- Last selected route -----------------------------------------------------

export function loadLastRoute(): string | undefined {
  return readJSON<string | undefined>(LAST_ROUTE_KEY, undefined);
}

export function saveLastRoute(routeId: string): void {
  writeJSON(LAST_ROUTE_KEY, routeId);
}

// --- Pomodoro config ---------------------------------------------------------

export function loadPomodoroConfig(): PomodoroConfig {
  return { ...DEFAULT_POMODORO, ...readJSON<Partial<PomodoroConfig>>(POMODORO_KEY, {}) };
}

export function savePomodoroConfig(cfg: PomodoroConfig): void {
  writeJSON(POMODORO_KEY, cfg);
}

// --- Time Manager link -------------------------------------------------------

const LINK_KEY = "sfr.link.v1";

export function loadLinkEnabled(): boolean {
  return readJSON<boolean>(LINK_KEY, false);
}

export function saveLinkEnabled(enabled: boolean): void {
  writeJSON(LINK_KEY, enabled);
}

// --- Sound ------------------------------------------------------------------

const SOUND_KEY = "sfr.sound.v1";

export function loadSoundEnabled(): boolean {
  return readJSON<boolean>(SOUND_KEY, false);
}

export function saveSoundEnabled(enabled: boolean): void {
  writeJSON(SOUND_KEY, enabled);
}

// --- 3D terrain -------------------------------------------------------------

const TERRAIN_KEY = "sfr.terrain3d.v1";

export function loadTerrain3d(): boolean {
  return readJSON<boolean>(TERRAIN_KEY, false);
}

export function saveTerrain3d(enabled: boolean): void {
  writeJSON(TERRAIN_KEY, enabled);
}

export function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
