// Geometry helpers: distances along a lon/lat polyline and interpolation.

export interface LngLat {
  lon: number;
  lat: number;
}

const R_KM = 6371.0088;
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

/** Great-circle distance between two points, in kilometres. */
export function haversineKm(a: LngLat, b: LngLat): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a -> b, degrees clockwise from north. */
export function bearing(a: LngLat, b: LngLat): number {
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLon = toRad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Cumulative distance (km) at each vertex of the polyline. */
export function cumulativeKm(points: LngLat[]): number[] {
  const cum = new Array<number>(points.length);
  cum[0] = 0;
  for (let i = 1; i < points.length; i++) {
    cum[i] = cum[i - 1] + haversineKm(points[i - 1], points[i]);
  }
  return cum;
}

export interface PointOnLine extends LngLat {
  bearing: number;
}

/**
 * Find the lon/lat (and heading) at a given cumulative distance along the
 * polyline. Clamps to the endpoints. `cum` must come from cumulativeKm(points).
 */
export function pointAtDistance(
  points: LngLat[],
  cum: number[],
  distanceKm: number,
): PointOnLine {
  const total = cum[cum.length - 1];
  if (distanceKm <= 0) {
    return { ...points[0], bearing: bearing(points[0], points[1] ?? points[0]) };
  }
  if (distanceKm >= total) {
    const n = points.length;
    return {
      ...points[n - 1],
      bearing: bearing(points[n - 2] ?? points[n - 1], points[n - 1]),
    };
  }
  // Binary search for the segment containing distanceKm.
  let lo = 0;
  let hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= distanceKm) lo = mid;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[hi];
  const segLen = cum[hi] - cum[lo] || 1e-9;
  const t = (distanceKm - cum[lo]) / segLen;
  return {
    lon: a.lon + (b.lon - a.lon) * t,
    lat: a.lat + (b.lat - a.lat) * t,
    bearing: bearing(a, b),
  };
}
