import { useId, useMemo } from "react";
import { km } from "../lib/format";
import { travelledLineGeoJSON } from "../lib/progress";
import type { Position, RouteModel } from "../types";

interface Props {
  model: RouteModel;
  distanceKm: number;
  position?: Position;
}

export default function RouteSchematic({ model, distanceKm, position }: Props) {
  const id = useId();
  const project = useMemo(() => {
    const lon = model.points.map((point) => point.lon);
    const lat = model.points.map((point) => point.lat);
    const left = Math.min(...lon);
    const top = Math.max(...lat);
    const width = Math.max(...lon) - left || 1;
    const height = top - Math.min(...lat) || 1;
    return ([x, y]: number[]) => [100 + ((x - left) / width) * 560, 114 + ((top - y) / height) * 162];
  }, [model]);
  const route = model.points.map(({ lon, lat }) => project([lon, lat]).join(",")).join(" ");
  const ridden = travelledLineGeoJSON(model, distanceKm).geometry.coordinates
    .map((coordinate) => project(coordinate).join(",")).join(" ");
  const train = position && project([position.lon, position.lat]);

  return (
    <div className="route-schematic">
      <svg className="schematic-svg" viewBox="0 0 760 410" role="img" aria-labelledby={id}>
        <title id={id}>{model.route.name} route schematic, approximately {km(distanceKm)} of {km(model.totalKm)}</title>
        <defs>
          <pattern id={`${id}-grid`} width="38" height="38" patternUnits="userSpaceOnUse">
            <path d="M 38 0 H 0 V 38" fill="none" stroke="currentColor" strokeOpacity=".12" />
          </pattern>
        </defs>
        <rect width="760" height="410" fill={`url(#${id}-grid)`} />
        <polyline points={route} className="schematic-track" />
        <polyline points={ridden} className="schematic-track schematic-ridden" />
        {model.stations.map((station, index) => {
          const [x, y] = project([station.lon, station.lat]);
          return (
            <g key={station.id} transform={`translate(${x} ${y})`}>
              <circle r="5" className="schematic-station" />
              <text y={index % 2 ? -18 : 26} textAnchor="middle">{station.name}</text>
            </g>
          );
        })}
        {train && (
          <g transform={`translate(${train.join(" ")})`} className="schematic-train" aria-hidden="true">
            <rect x="-12" y="-10" width="24" height="20" rx="6" />
            <path d="M-6 0v-5H6v5zM-6 5h1m10 0h1" />
          </g>
        )}
      </svg>
      <div className="schematic-meter">
        <span>Route schematic</span><strong>≈ {km(distanceKm)} / {km(model.totalKm)}</strong>
        {model.route.sourceUrl && <a href={model.route.sourceUrl} target="_blank" rel="noreferrer">Swiss GTFS</a>}
      </div>
    </div>
  );
}
