// ---------------------------------------------------------------------------
// ElevationProfile — a terrain strip under the map.
//
// On a continental route you can't see "out the window", so this shows the
// ground profile of the whole journey, with a marker where the train is and a
// plain-language hint (climbing / on a plateau / descending). Built from the
// per-point elevations baked into the route by build-expedition.mjs.
// ---------------------------------------------------------------------------

import { useMemo } from "react";
import type { Position, RouteModel } from "../types";
import { elevationAtKm } from "../lib/progress";

interface Props {
  model: RouteModel;
  position: Position;
}

const W = 1000;
const H = 100;
const PAD_TOP = 14;

export default function ElevationProfile({ model, position }: Props) {
  const series = useMemo(() => {
    const pts: { km: number; elev: number }[] = [];
    model.points.forEach((p, i) => {
      if (p.elevationM != null) pts.push({ km: model.cumKm[i], elev: p.elevationM });
    });
    return pts;
  }, [model]);

  const geom = useMemo(() => {
    if (series.length < 2) return null;
    const total = model.totalKm || 1;
    const elevs = series.map((s) => s.elev);
    const lo = Math.min(...elevs);
    const hi = Math.max(...elevs);
    const span = hi - lo || 1;
    const x = (km: number) => (km / total) * W;
    const y = (elev: number) => PAD_TOP + (1 - (elev - lo) / span) * (H - PAD_TOP);
    const line = series.map((s) => `${x(s.km).toFixed(1)},${y(s.elev).toFixed(1)}`).join(" ");
    const area = `0,${H} ${line} ${W},${H}`;
    return { x, y, lo, hi, area, line };
  }, [series, model.totalKm]);

  if (!geom) return null;

  const here = position.distanceKm;
  const elevNow = position.elevationM ?? elevationAtKm(model, here) ?? 0;
  const markerX = geom.x(here);
  const markerY = geom.y(elevNow);

  // Trend over a ±25 km window around the train.
  const back = elevationAtKm(model, Math.max(0, here - 25)) ?? elevNow;
  const ahead = elevationAtKm(model, Math.min(model.totalKm, here + 25)) ?? elevNow;
  const slope = (ahead - back) / 50; // metres per km
  const trend =
    slope > 4 ? "Climbing" : slope < -4 ? "Descending" : elevNow > 1500 ? "On a high plateau" : "Rolling along";
  const trendIcon = slope > 4 ? "↗" : slope < -4 ? "↘" : "→";

  return (
    <div className="elev-strip">
      <div className="elev-head">
        <span className="elev-trend">{trendIcon} {trend}</span>
        <span className="elev-now">{Math.round(elevNow).toLocaleString()} m</span>
      </div>
      <svg className="elev-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
        <polygon className="elev-area" points={geom.area} />
        <polyline className="elev-line" points={geom.line} fill="none" />
        <line className="elev-marker-line" x1={markerX} y1={0} x2={markerX} y2={H} />
        <circle className="elev-marker-dot" cx={markerX} cy={markerY} r={6} />
      </svg>
      <div className="elev-foot">
        <span>{model.route.from}</span>
        <span className="elev-range">↓ {Math.round(geom.lo).toLocaleString()} m · ↑ {Math.round(geom.hi).toLocaleString()} m</span>
        <span>{model.route.to}</span>
      </div>
    </div>
  );
}
