import { useCallback, useEffect, useRef, useState } from "react";
import maplibregl, { type Map as MlMap, type GeoJSONSource } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

import type { Position, RouteModel } from "../types";
import { basemapStyle, demSpec, ROUTE_ATTRIBUTION } from "../lib/mapStyle";
import { routeLineGeoJSON, travelledLineGeoJSON } from "../lib/progress";

interface Props {
  model: RouteModel;
  position: Position;
  basemapId: string;
  terrain3d: boolean;
}

const ROUTE_SRC = "route-line";
const TRAVELLED_SRC = "travelled-line";
const DEM_SRC = "terrain-dem";

/** Add the DEM source (once) and turn on 3D terrain. Style-load safe. */
function enableTerrain(map: MlMap) {
  if (!map.getSource(DEM_SRC)) {
    const dem = demSpec();
    map.addSource(DEM_SRC, {
      type: "raster-dem",
      tiles: dem.tiles,
      encoding: dem.encoding,
      tileSize: dem.tileSize,
      maxzoom: dem.maxzoom,
      attribution: dem.attribution,
    });
  }
  map.setTerrain({ source: DEM_SRC, exaggeration: 1.5 });
}

function addRouteLayers(map: MlMap, model: RouteModel, distanceKm: number) {
  if (!map.getSource(ROUTE_SRC)) {
    map.addSource(ROUTE_SRC, { type: "geojson", data: routeLineGeoJSON(model) });
  } else {
    (map.getSource(ROUTE_SRC) as GeoJSONSource).setData(routeLineGeoJSON(model));
  }
  if (!map.getSource(TRAVELLED_SRC)) {
    map.addSource(TRAVELLED_SRC, {
      type: "geojson",
      data: travelledLineGeoJSON(model, distanceKm),
    });
  } else {
    (map.getSource(TRAVELLED_SRC) as GeoJSONSource).setData(
      travelledLineGeoJSON(model, distanceKm),
    );
  }
  // White casing under everything, so the line reads on any basemap.
  if (!map.getLayer("route-casing")) {
    map.addLayer({
      id: "route-casing",
      type: "line",
      source: ROUTE_SRC,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#ffffff", "line-width": 8, "line-opacity": 0.75 },
    });
  }
  // Track ahead: dark, dashed.
  if (!map.getLayer(ROUTE_SRC)) {
    map.addLayer({
      id: ROUTE_SRC,
      type: "line",
      source: ROUTE_SRC,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#3d4b5a", "line-width": 3.5, "line-dasharray": [2, 1.6] },
    });
  }
  // Already ridden: bold red, drawn over the ahead line.
  if (!map.getLayer(TRAVELLED_SRC)) {
    map.addLayer({
      id: TRAVELLED_SRC,
      type: "line",
      source: TRAVELLED_SRC,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#c0392b", "line-width": 5.5 },
    });
  }
}

export default function MapView({ model, position, basemapId, terrain3d }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MlMap | null>(null);
  const trainMarkerRef = useRef<maplibregl.Marker | null>(null);
  const stationMarkersRef = useRef<maplibregl.Marker[]>([]);
  const [follow, setFollow] = useState(false);

  // Latest model/position in refs, so the style-reload handlers below always
  // redraw the current route (not a stale closure from when the map was made).
  const modelRef = useRef(model);
  const distRef = useRef(position.distanceKm);
  const terrainRef = useRef(terrain3d);
  modelRef.current = model;
  distRef.current = position.distanceKm;
  terrainRef.current = terrain3d;

  // Re-add the route line layers + re-apply terrain. A style change (basemap
  // switch) wipes both; this restores them. Idempotent; only acts once the
  // style is loaded, since addLayer/addSource throw otherwise.
  const redrawRoute = useCallback(() => {
    const map = mapRef.current;
    if (!map || !map.isStyleLoaded()) return;
    addRouteLayers(map, modelRef.current, distRef.current);
    if (terrainRef.current) enableTerrain(map);
  }, []);

  // Create the map once.
  useEffect(() => {
    if (!containerRef.current) return;
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: basemapStyle(basemapId),
      center: [model.points[0].lon, model.points[0].lat],
      zoom: 5,
      minZoom: 2,
      maxZoom: 17,
      maxPitch: 80, // allow a steep tilt for 3D terrain
      renderWorldCopies: false,
      attributionControl: { compact: true, customAttribution: ROUTE_ATTRIBUTION },
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    mapRef.current = map;

    // Train marker (DOM element so it survives basemap switches).
    const el = document.createElement("div");
    el.className = "train-marker";
    el.innerHTML =
      '<svg class="train-glyph" viewBox="0 0 24 24" width="16" height="16" fill="#fff" aria-hidden>' +
      '<path d="M12 2c-4 0-8 .5-8 4v9.5A3.5 3.5 0 0 0 7.5 19L6 20.5V21h2l2-2h4l2 2h2v-.5L18.5 19A3.5 3.5 0 0 0 20 15.5V6c0-3.5-4-4-8-4zM7.5 17A1.5 1.5 0 1 1 9 15.5 1.5 1.5 0 0 1 7.5 17zM11 10H6V6h5zm2 0V6h5v4zm3.5 7a1.5 1.5 0 1 1 1.5-1.5 1.5 1.5 0 0 1-1.5 1.5z"/></svg>';
    trainMarkerRef.current = new maplibregl.Marker({ element: el })
      .setLngLat([position.lon, position.lat])
      .addTo(map);

    map.on("load", () => {
      redrawRoute();
      fitRoute(map, modelRef.current);
    });
    // A style change (basemap switch) wipes all layers; re-add the line as soon
    // as the new style finishes loading.
    map.on("styledata", redrawRoute);

    return () => {
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Basemap switch. Skip the initial run: the map constructor already applied
  // the current basemap, and calling setStyle again before the first style has
  // finished loading makes MapLibre rebuild from scratch and drops all layers.
  const appliedBasemap = useRef(basemapId);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || appliedBasemap.current === basemapId) return;
    appliedBasemap.current = basemapId;
    map.setStyle(basemapStyle(basemapId));
    // styledata fires during the switch, but isStyleLoaded() is racy then;
    // `idle` is guaranteed after the new style + tiles settle, so re-add there.
    map.once("idle", redrawRoute);
  }, [basemapId, redrawRoute]);

  // 3D terrain toggle: drape the basemap over a DEM and tilt the camera.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => {
      if (terrain3d) enableTerrain(map);
      else map.setTerrain(null);
    };
    if (map.isStyleLoaded()) apply();
    else map.once("idle", apply);
    map.easeTo({ pitch: terrain3d ? 62 : 0, duration: 900 });
  }, [terrain3d]);

  // Route switch: rebuild station markers + refit.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    stationMarkersRef.current.forEach((m) => m.remove());
    stationMarkersRef.current = model.stations.map((s) => {
      const el = document.createElement("div");
      el.className = "station-marker";
      el.innerHTML = `<span class="station-dot"></span><span class="station-name">${s.name}</span>`;
      return new maplibregl.Marker({ element: el, anchor: "left" })
        .setLngLat([s.lon, s.lat])
        .addTo(map);
    });

    if (map.isStyleLoaded()) {
      addRouteLayers(map, model, position.distanceKm);
      fitRoute(map, model);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  // Position update: move train, redraw travelled line, optionally follow.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    trainMarkerRef.current?.setLngLat([position.lon, position.lat]);

    const src = map.getSource(TRAVELLED_SRC) as GeoJSONSource | undefined;
    src?.setData(travelledLineGeoJSON(model, position.distanceKm));

    if (follow) {
      map.easeTo({ center: [position.lon, position.lat], duration: 800 });
    }
  }, [position, model, follow]);

  return (
    <div className="map-wrap">
      <div ref={containerRef} className="map" />
      <div className="map-overlay">
        <button
          className={`follow-btn ${follow ? "on" : ""}`}
          onClick={() => {
            const next = !follow;
            setFollow(next);
            if (next && mapRef.current) {
              mapRef.current.easeTo({
                center: [position.lon, position.lat],
                zoom: 10.5,
                duration: 900,
              });
            } else if (mapRef.current) {
              fitRoute(mapRef.current, model);
            }
          }}
          title="Keep the train centred"
        >
          {follow ? "Following train" : "Follow train"}
        </button>
      </div>
    </div>
  );
}

function fitRoute(map: MlMap, model: RouteModel) {
  const lons = model.points.map((p) => p.lon);
  const lats = model.points.map((p) => p.lat);
  map.fitBounds(
    [
      [Math.min(...lons), Math.min(...lats)],
      [Math.max(...lons), Math.max(...lats)],
    ],
    { padding: 70, duration: 800, maxZoom: 11 },
  );
}
