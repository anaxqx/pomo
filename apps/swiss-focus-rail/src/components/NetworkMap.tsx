import { useEffect, useMemo, useRef } from "react";
import maplibregl, { type Map as MlMap, type GeoJSONSource } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

import { ROUTES } from "../data/routes";
import { buildRouteModel, routeLineGeoJSON, travelledLineGeoJSON } from "../lib/progress";
import { basemapStyle, DEFAULT_BASEMAP, ROUTE_ATTRIBUTION } from "../lib/mapStyle";
import type { TravelStore } from "../lib/travel";

const FULL_SRC = "net-full";
const RIDDEN_SRC = "net-ridden";
const STOP_SRC = "net-stops";

interface Props {
  travel: TravelStore;
}

export default function NetworkMap({ travel }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MlMap | null>(null);

  const models = useMemo(() => ROUTES.map((r) => buildRouteModel(r)), []);

  const fullFC = useMemo(
    (): GeoJSON.FeatureCollection => ({
      type: "FeatureCollection",
      features: models.map((m) => routeLineGeoJSON(m)),
    }),
    [models],
  );

  const stopsFC = useMemo((): GeoJSON.FeatureCollection => {
    const seen = new Set<string>();
    const features: GeoJSON.Feature[] = [];
    for (const m of models) {
      for (const s of m.stations) {
        if (seen.has(s.id)) continue;
        seen.add(s.id);
        features.push({
          type: "Feature",
          properties: { name: s.name },
          geometry: { type: "Point", coordinates: [s.lon, s.lat] },
        });
      }
    }
    return { type: "FeatureCollection", features };
  }, [models]);

  const riddenFC = useMemo((): GeoJSON.FeatureCollection => {
    const features = models
      .map((m) => {
        const km = travel.routes[m.route.id]?.maxDistanceKm ?? 0;
        return km > 0.05 ? travelledLineGeoJSON(m, km) : null;
      })
      .filter((f): f is GeoJSON.Feature<GeoJSON.LineString> => f !== null);
    return { type: "FeatureCollection", features };
  }, [models, travel]);

  // Create the map once.
  useEffect(() => {
    if (!containerRef.current) return;
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: basemapStyle(DEFAULT_BASEMAP),
      center: [8.4, 46.8],
      zoom: 8,
      minZoom: 8,
      maxZoom: 17,
      maxBounds: [[5.5, 45.6], [10.7, 48.05]], // Switzerland
      renderWorldCopies: false,
      attributionControl: { compact: true, customAttribution: ROUTE_ATTRIBUTION },
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    mapRef.current = map;

    const addLayers = () => {
      if (!map.isStyleLoaded()) return;
      if (!map.getSource(FULL_SRC)) map.addSource(FULL_SRC, { type: "geojson", data: fullFC });
      if (!map.getSource(RIDDEN_SRC)) map.addSource(RIDDEN_SRC, { type: "geojson", data: riddenFC });
      if (!map.getSource(STOP_SRC)) map.addSource(STOP_SRC, { type: "geojson", data: stopsFC });

      // Not-yet-ridden lines: the whole network, kept subtle.
      if (!map.getLayer(FULL_SRC)) {
        map.addLayer({
          id: FULL_SRC,
          type: "line",
          source: FULL_SRC,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#8c98a4", "line-width": 1.8, "line-opacity": 0.7 },
        });
      }
      // Ridden lines: bold red, so your progress lights up the map.
      if (!map.getLayer(RIDDEN_SRC)) {
        map.addLayer({
          id: RIDDEN_SRC,
          type: "line",
          source: RIDDEN_SRC,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#c0392b", "line-width": 4.5 },
        });
      }
      if (!map.getLayer(STOP_SRC)) {
        map.addLayer({
          id: STOP_SRC,
          type: "circle",
          source: STOP_SRC,
          paint: {
            "circle-radius": 4,
            "circle-color": "#ffffff",
            "circle-stroke-color": "#2f6b5e",
            "circle-stroke-width": 2,
          },
        });
      }
    };

    map.on("load", () => {
      addLayers();
      fitAll(map, fullFC);
    });
    map.on("styledata", addLayers);

    return () => {
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Update the ridden lines whenever travel changes.
  useEffect(() => {
    const map = mapRef.current;
    const src = map?.getSource(RIDDEN_SRC) as GeoJSONSource | undefined;
    src?.setData(riddenFC);
  }, [riddenFC]);

  return <div ref={containerRef} className="map net-map" />;
}

function fitAll(map: MlMap, fc: GeoJSON.FeatureCollection) {
  let minLon = 180, minLat = 90, maxLon = -180, maxLat = -90;
  for (const f of fc.features) {
    const coords = (f.geometry as GeoJSON.LineString).coordinates;
    for (const [lon, lat] of coords) {
      minLon = Math.min(minLon, lon);
      maxLon = Math.max(maxLon, lon);
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
    }
  }
  map.fitBounds([[minLon, minLat], [maxLon, maxLat]], { padding: 60, duration: 0, maxZoom: 11 });
}
