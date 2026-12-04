// ---------------------------------------------------------------------------
// The journey engine (pure functions).
//
// Route time is a piecewise timeline: moving segments between stations, plus
// dwell intervals at each station. Progress is driven by *accumulated focus
// seconds*, never wall-clock time — pausing simply stops accumulating.
// ---------------------------------------------------------------------------

import { cumulativeKm, pointAtDistance } from "./geo";
import type {
  ModelStation,
  Position,
  Route,
  RouteModel,
  WindowCard,
} from "../types";

/**
 * Derive the computation-ready model from an authored route.
 *
 * `dwellSec` injects a uniform parking time at every *intermediate* station
 * (not the origin or final stop). The GTFS-derived timetable has zero dwell —
 * arrival === departure — so without this the train blasts through every
 * platform. Injecting a dwell shifts each later station's schedule by the
 * accumulated parking time, so the train visibly holds at each stop while the
 * focus clock keeps running.
 */
export function buildRouteModel(route: Route, dwellSec = 0): RouteModel {
  const points = route.points;
  const cumKm = cumulativeKm(points);
  const totalKm = cumKm[cumKm.length - 1];
  const dwellMin = Math.max(0, dwellSec) / 60;

  const raw: { p: typeof points[number]; i: number }[] = [];
  points.forEach((p, i) => {
    if (p.station) raw.push({ p, i });
  });

  const stations: ModelStation[] = [];
  let accumDwell = 0; // extra minutes injected by earlier station dwells
  raw.forEach(({ p, i }, idx) => {
    const st = p.station!;
    const isEnd = idx === 0 || idx === raw.length - 1; // no parking at origin/final
    const origDwell = Math.max(0, st.departureMin - st.arrivalMin);
    const dwell = isEnd ? origDwell : Math.max(origDwell, dwellMin);
    const arrivalMin = st.arrivalMin + accumDwell;
    const departureMin = arrivalMin + dwell;
    accumDwell += dwell - origDwell;
    stations.push({
      ...st,
      arrivalMin,
      departureMin,
      lon: p.lon,
      lat: p.lat,
      distanceKm: cumKm[i],
      pointIndex: i,
    });
  });

  const totalMin = stations[stations.length - 1].arrivalMin;
  return { route, points, cumKm, totalKm, stations, totalMin };
}

/** Total focus minutes needed to complete the route. */
export function minutesToComplete(model: RouteModel): number {
  return model.totalMin;
}

/**
 * Map accumulated focus minutes to a distance travelled (km) along the route,
 * honouring station dwell intervals (distance does not advance while dwelling).
 */
function distanceAtMinute(model: RouteModel, focusMin: number): {
  distanceKm: number;
  phase: Position["phase"];
  lastStationIndex: number;
} {
  const { stations, totalMin, totalKm } = model;
  const t = Math.max(0, Math.min(focusMin, totalMin));

  if (t >= totalMin) {
    return { distanceKm: totalKm, phase: "arrived", lastStationIndex: stations.length - 1 };
  }

  // Walk the segments. Each segment i covers [arrivalMin_i, arrivalMin_{i+1}):
  // a dwell sub-interval [arrivalMin_i, departureMin_i] at station i, then the
  // moving sub-interval up to the next arrival. Using the half-open segment
  // boundary leaves NO gap at exact station minutes — previously t landing
  // exactly on a zero-dwell station's arrival fell through to the "arrived"
  // fallback, teleporting the train to the destination for one tick.
  for (let i = 0; i < stations.length - 1; i++) {
    const cur = stations[i];
    const next = stations[i + 1];
    if (t < next.arrivalMin) {
      if (t <= cur.departureMin) {
        const dwelling = cur.departureMin > cur.arrivalMin;
        return { distanceKm: cur.distanceKm, phase: dwelling ? "dwelling" : "moving", lastStationIndex: i };
      }
      const span = next.arrivalMin - cur.departureMin || 1e-9;
      const frac = (t - cur.departureMin) / span;
      const distanceKm = cur.distanceKm + (next.distanceKm - cur.distanceKm) * frac;
      return { distanceKm, phase: "moving", lastStationIndex: i };
    }
  }

  // Fallback (t at/after the last arrival): clamp to the final stop.
  return { distanceKm: totalKm, phase: "arrived", lastStationIndex: stations.length - 1 };
}

/**
 * Interpolated ground elevation (metres) at a cumulative distance along the
 * route, or undefined if the route carries no elevation data.
 */
export function elevationAtKm(model: RouteModel, distanceKm: number): number | undefined {
  const { points, cumKm } = model;
  if (!points.length || points[0].elevationM == null) return undefined;
  const total = cumKm[cumKm.length - 1];
  const d = Math.max(0, Math.min(distanceKm, total));
  let lo = 0;
  let hi = cumKm.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cumKm[mid] <= d) lo = mid;
    else hi = mid;
  }
  const a = points[lo].elevationM;
  const b = points[hi].elevationM;
  if (a == null || b == null) return a ?? b ?? undefined;
  const seg = cumKm[hi] - cumKm[lo] || 1e-9;
  const t = (d - cumKm[lo]) / seg;
  return a + (b - a) * t;
}

/** Compute the live position for a given amount of accumulated focus. */
export function positionAt(model: RouteModel, focusedSeconds: number): Position {
  const focusMin = focusedSeconds / 60;
  const { distanceKm, phase, lastStationIndex } = distanceAtMinute(model, focusMin);

  const at = pointAtDistance(model.points, model.cumKm, distanceKm);
  const progress = model.totalKm > 0 ? distanceKm / model.totalKm : 0;
  const elevationM = elevationAtKm(model, distanceKm);

  const atStation =
    phase === "dwelling" ? model.stations[lastStationIndex] : undefined;
  const nextStation =
    phase === "arrived" ? undefined : model.stations[lastStationIndex + 1];

  // Scheduled minutes until next station arrival.
  let minutesToNextStation = 0;
  if (nextStation) {
    minutesToNextStation = Math.max(0, nextStation.arrivalMin - focusMin);
  }

  return {
    distanceKm,
    progress,
    lon: at.lon,
    lat: at.lat,
    bearing: at.bearing,
    phase,
    lastStationIndex,
    atStation,
    nextStation,
    minutesToNextStation,
    elevationM,
  };
}

/** Names of stations whose arrival time is <= the given focus minutes. */
export function stationsPassed(model: RouteModel, focusedSeconds: number): string[] {
  const focusMin = focusedSeconds / 60;
  return model.stations
    .filter((s, i) => i > 0 && s.arrivalMin <= focusMin)
    .map((s) => s.name);
}

/** The "outside the window" scene most recently passed, if any. */
export function activeWindowCard(
  model: RouteModel,
  progress: number,
): WindowCard | undefined {
  let active: WindowCard | undefined;
  for (const card of model.route.windowCards) {
    if (card.atProgress <= progress + 1e-6) {
      if (!active || card.atProgress > active.atProgress) active = card;
    }
  }
  return active;
}

/** Build the GeoJSON for the full route line. */
export function routeLineGeoJSON(model: RouteModel): GeoJSON.Feature<GeoJSON.LineString> {
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: model.points.map((p) => [p.lon, p.lat]),
    },
  };
}

/** Build the GeoJSON for the portion already travelled (0..distanceKm). */
export function travelledLineGeoJSON(
  model: RouteModel,
  distanceKm: number,
): GeoJSON.Feature<GeoJSON.LineString> {
  const coords: [number, number][] = [];
  for (let i = 0; i < model.points.length; i++) {
    if (model.cumKm[i] <= distanceKm) {
      coords.push([model.points[i].lon, model.points[i].lat]);
    } else {
      const head = pointAtDistance(model.points, model.cumKm, distanceKm);
      coords.push([head.lon, head.lat]);
      break;
    }
  }
  if (coords.length < 2 && model.points.length > 0) {
    coords.unshift([model.points[0].lon, model.points[0].lat]);
  }
  return {
    type: "Feature",
    properties: {},
    geometry: { type: "LineString", coordinates: coords },
  };
}
