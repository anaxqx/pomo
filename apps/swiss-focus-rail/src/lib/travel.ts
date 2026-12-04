// ---------------------------------------------------------------------------
// Lifetime travel store — the "rail passport". Accumulates, across all sessions,
// how far you've ridden each route and which cantons you've passed through.
// This is separate from per-route resume progress and from session history.
// ---------------------------------------------------------------------------

const TRAVEL_KEY = "sfr.travel.v1";

export interface RouteTravel {
  /** Furthest cumulative distance (km) ever reached on this route. */
  maxDistanceKm: number;
  /** Has the route ever been ridden to the end? */
  completed: boolean;
  /** Wall-clock ms of the last time this route advanced. */
  lastAt: number;
}

export interface TravelStore {
  routes: Record<string, RouteTravel>;
  /** Canton codes collected (union across all routes). */
  cantons: string[];
}

const EMPTY: TravelStore = { routes: {}, cantons: [] };

export function loadTravel(): TravelStore {
  try {
    const raw = localStorage.getItem(TRAVEL_KEY);
    if (!raw) return EMPTY;
    const v = JSON.parse(raw) as TravelStore;
    return { routes: v.routes ?? {}, cantons: v.cantons ?? [] };
  } catch {
    return EMPTY;
  }
}

function save(store: TravelStore): void {
  try {
    localStorage.setItem(TRAVEL_KEY, JSON.stringify(store));
  } catch {
    /* ignore */
  }
}

export function clearTravel(): void {
  save(EMPTY);
}

// Only persist/update when the ridden distance grows by at least this much,
// so a stationary/paused train doesn't churn localStorage every tick.
const MIN_KM_STEP = 0.05;

/**
 * Record that `distanceKm` of `routeId` has been reached, unlocking the given
 * cantons. Returns the same store reference when nothing meaningfully changed
 * (so React can bail out of a re-render); otherwise a new, persisted store.
 */
export function recordReach(
  store: TravelStore,
  routeId: string,
  distanceKm: number,
  totalKm: number,
  cantonsReached: string[],
): TravelStore {
  const prev = store.routes[routeId];
  const nowCompleted = (prev?.completed ?? false) || distanceKm >= totalKm - 1e-6;
  const grew = distanceKm > (prev?.maxDistanceKm ?? 0) + MIN_KM_STEP;
  const newCantons = cantonsReached.filter((c) => c && !store.cantons.includes(c));
  const completedChanged = nowCompleted !== (prev?.completed ?? false);

  if (!grew && newCantons.length === 0 && !completedChanged) return store;

  const next: TravelStore = {
    routes: {
      ...store.routes,
      [routeId]: {
        maxDistanceKm: Math.max(prev?.maxDistanceKm ?? 0, distanceKm),
        completed: nowCompleted,
        lastAt: Date.now(),
      },
    },
    cantons: newCantons.length ? [...store.cantons, ...newCantons] : store.cantons,
  };
  save(next);
  return next;
}

export function lifetimeKm(store: TravelStore): number {
  return Object.values(store.routes).reduce((sum, r) => sum + r.maxDistanceKm, 0);
}

export function routesCompleted(store: TravelStore): number {
  return Object.values(store.routes).filter((r) => r.completed).length;
}
