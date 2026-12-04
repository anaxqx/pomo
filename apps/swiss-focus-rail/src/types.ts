// ---------------------------------------------------------------------------
// Domain types for Swiss Focus Rail.
//
// A Route is the *authored* (GTFS-shaped) data. A RouteModel is the derived,
// computation-ready form produced by buildRouteModel() in lib/progress.ts.
// ---------------------------------------------------------------------------

/** A single vertex of the route polyline. Some vertices are also stations. */
export interface RoutePoint {
  lon: number;
  lat: number;
  /** Present only when this vertex is a scheduled station stop. */
  station?: StationStop;
  /** Ground elevation (metres) at this point, when known. Powers the profile. */
  elevationM?: number;
}

/** Scheduled stop metadata attached to a polyline vertex. */
export interface StationStop {
  id: string;
  name: string;
  /** Minutes from journey start when the train arrives at this station. */
  arrivalMin: number;
  /** Minutes from journey start when the train departs. departure - arrival = dwell. */
  departureMin: number;
}

export type WindowKind =
  | "lake"
  | "bridge"
  | "mountain"
  | "tunnel"
  | "town"
  | "valley"
  | "vineyard";

/** An "outside the window" scene that surfaces as the train passes it. */
export interface WindowCard {
  id: string;
  kind: WindowKind;
  title: string;
  text: string;
  /** Position along the route, 0..1 of total distance, where this scene appears. */
  atProgress: number;
}

/** Authored route. The runtime needs exactly one representative trip per route. */
export interface Route {
  id: string;
  name: string;
  from: string;
  to: string;
  /** Short, calm one-liner shown under the route name. */
  tagline: string;
  /** Ordered polyline; station vertices carry `station` metadata. */
  points: RoutePoint[];
  windowCards: WindowCard[];
  /** Link displayed when the route uses a locally imported dataset. */
  sourceUrl?: string;
}

// --- Derived model -----------------------------------------------------------

export interface ModelStation extends StationStop {
  lon: number;
  lat: number;
  /** Cumulative distance from start (km), measured along the polyline. */
  distanceKm: number;
  /** Index into RouteModel.points. */
  pointIndex: number;
}

export interface RouteModel {
  route: Route;
  points: RoutePoint[];
  /** Cumulative distance (km) at each polyline vertex. */
  cumKm: number[];
  totalKm: number;
  stations: ModelStation[];
  /** Total scheduled minutes = last station arrival. */
  totalMin: number;
}

export type JourneyState = "idle" | "running" | "paused" | "arrived";

/** The Pomodoro cycle phase, overlaid on the journey. */
export type PomodoroPhase = "focus" | "shortBreak" | "longBreak";

/** Pomodoro cadence, in minutes (longEvery is a count). */
export interface PomodoroConfig {
  focusMin: number;
  shortBreakMin: number;
  longBreakMin: number;
  /** A long break replaces the short one after this many focus intervals. */
  longEvery: number;
  /**
   * When a break is due, if the next station is within this many minutes the
   * train coasts to it and rests there; otherwise it stops mid-track. Keeps
   * rests at stations when you're nearly there, like a real train.
   */
  coastToStationMin: number;
  /**
   * Parking time (seconds) the train dwells at every intermediate station as it
   * passes through, so stops are visible. The focus timer keeps running during
   * the dwell — the train just holds at the platform. 0 = pass straight through.
   */
  stationDwellSec: number;
}

export const DEFAULT_POMODORO: PomodoroConfig = {
  focusMin: 25,
  shortBreakMin: 5,
  longBreakMin: 15,
  longEvery: 4,
  coastToStationMin: 3,
  stationDwellSec: 25,
};

/**
 * The Pomo Time Manager's focus session, distilled from GET /api/status.
 * When linked, this is the single clock that drives the train — the rail never
 * runs its own timer in that mode.
 */
export interface TmDrive {
  state: "running" | "paused" | "idle";
  /** Elapsed focus seconds of the active session (0 when idle). */
  elapsedSeconds: number;
  /** Active session id, for detecting session changes. */
  sessionId: string | null;
  /** Title of the task being focused on, if any. */
  taskTitle: string | null;
  /**
   * The active session's mode (`pomo`, `stopwatch`, `short_break`,
   * `long_break`, `drift`, `meal`, …) or null when idle. The rail moves the
   * train only on focus modes (pomo/stopwatch) and rests on the break modes.
   */
  mode: string | null;
}

/** Live, computed position for a given amount of accumulated focus. */
export interface Position {
  /** Distance travelled from start (km). */
  distanceKm: number;
  /** 0..1 of total distance. */
  progress: number;
  lon: number;
  lat: number;
  /** Heading in degrees (0 = north), for orienting the marker. */
  bearing: number;
  /** Are we moving between stations, dwelling at one, or finished? */
  phase: "moving" | "dwelling" | "arrived";
  /** Index of the most recently departed/last station. */
  lastStationIndex: number;
  /** The station we are currently stopped at, when phase === "dwelling". */
  atStation?: ModelStation;
  /** Next station ahead (undefined once arrived). */
  nextStation?: ModelStation;
  /** Scheduled minutes until the next station arrival. */
  minutesToNextStation: number;
  /** Interpolated ground elevation (metres) at the current position, if known. */
  elevationM?: number;
}

// --- Persistence -------------------------------------------------------------

/** Per-route saved progress so the journey can be resumed later. */
export interface SavedProgress {
  routeId: string;
  focusedSeconds: number;
  /** Wall-clock ms of the last save, for display only. */
  updatedAt: number;
}

/** One completed (or ended) focus session, for history. */
export interface SessionRecord {
  id: string;
  /** ISO date-time when the session ended. */
  endedAt: string;
  routeId: string;
  routeName: string;
  startProgress: number;
  endProgress: number;
  focusedMinutes: number;
  distanceKm: number;
  stationsPassed: string[];
  completed: boolean;
  /** Pomodoro focus intervals completed during this session. */
  pomodoros: number;
}
