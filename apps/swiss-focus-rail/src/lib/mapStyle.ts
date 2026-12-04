// Basemap definitions.
//
// Default basemaps are swisstopo WMTS (free, keyless, EPSG:3857) — the official
// Swiss federal maps, which is exactly the window-seat feel we want. If a
// MapTiler key is provided via VITE_MAPTILER_KEY, an "Outdoor" vector terrain
// basemap also becomes available.

import type { StyleSpecification } from "maplibre-gl";
import { HAS_LOCAL_ROUTES, ROUTES } from "../data/routes";

export interface Basemap {
  id: string;
  label: string;
  /** Whether this basemap needs VITE_MAPTILER_KEY. */
  needsKey?: boolean;
}

/** A raster-DEM source spec for 3D terrain (`map.setTerrain`). */
export interface DemSpec {
  tiles: string[];
  encoding: "mapbox" | "terrarium";
  tileSize: number;
  maxzoom: number;
  attribution: string;
}

const SWISSTOPO_ATTRIB =
  '<a href="https://www.swisstopo.admin.ch/" target="_blank" rel="noreferrer">Federal Office of Topography swisstopo</a>';

function swisstopoRaster(layer: string): StyleSpecification {
  return {
    version: 8,
    sources: {
      basemap: {
        type: "raster",
        tiles: [
          `https://wmts.geo.admin.ch/1.0.0/${layer}/default/current/3857/{z}/{x}/{y}.jpeg`,
        ],
        tileSize: 256,
        attribution: SWISSTOPO_ATTRIB,
        // swisstopo's WMTS only serves zoom >= 8. The map's minZoom (set in
        // MapView) keeps us at >= 8 so we never request the 400-ing low-zoom
        // tiles; maxzoom enables overzoom past 18.
        maxzoom: 18,
      },
    },
    layers: [{ id: "basemap", type: "raster", source: "basemap" }],
  };
}

const MAPTILER_KEY = import.meta.env.VITE_MAPTILER_KEY;

/** A generic global raster basemap (keyless). `tiles` lists subdomain URLs. */
function rasterStyle(tiles: string[], attribution: string, maxzoom = 18): StyleSpecification {
  return {
    version: 8,
    sources: {
      basemap: { type: "raster", tiles, tileSize: 256, attribution, maxzoom },
    },
    layers: [{ id: "basemap", type: "raster", source: "basemap" }],
  };
}

const OSM_ATTRIB = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';
const TIMETABLE_ATTRIB = 'Timetable <a href="https://opentransportdata.swiss/" target="_blank" rel="noreferrer">opentransportdata.swiss</a>';
export const ROUTE_ATTRIBUTION = HAS_LOCAL_ROUTES ? [
  '<a href="https://maplibre.org/" target="_blank" rel="noreferrer">MapLibre</a>',
  TIMETABLE_ATTRIB,
  OSM_ATTRIB,
  '<a href="https://www.opentopodata.org/datasets/srtm/" target="_blank" rel="noreferrer">SRTM elevation</a>',
] : ROUTES.some((route) => route.sourceUrl) ? [TIMETABLE_ATTRIB] : [];

// Swiss aerial imagery is intended for the Swiss sections. Local route builds
// additionally expose global basemaps for journeys outside Switzerland.
export const BASEMAPS: Basemap[] = [
  ...(HAS_LOCAL_ROUTES ? [
    { id: "world-satellite", label: "Satellite" },
    { id: "world-terrain", label: "Terrain" },
    { id: "world-plain", label: "Plain" },
  ] : [{ id: "schematic", label: "Schematic" }]),
  { id: "swiss-aerial", label: "Swiss aerial" },
  ...(MAPTILER_KEY
    ? [
        { id: "outdoor", label: "Outdoor", needsKey: true },
        { id: "topo", label: "Topo", needsKey: true },
      ]
    : []),
];

export const DEFAULT_BASEMAP = HAS_LOCAL_ROUTES ? "world-satellite" : "schematic";

/**
 * The DEM source for 3D terrain. Uses MapTiler Terrain-RGB when a key is set
 * (sharper), otherwise the keyless AWS Terrain Tiles (Terrarium encoding).
 */
export function demSpec(): DemSpec {
  if (MAPTILER_KEY) {
    return {
      tiles: [`https://api.maptiler.com/tiles/terrain-rgb-v2/{z}/{x}/{y}.webp?key=${MAPTILER_KEY}`],
      encoding: "mapbox",
      tileSize: 256,
      maxzoom: 12,
      attribution: '© <a href="https://www.maptiler.com/" target="_blank" rel="noreferrer">MapTiler</a>',
    };
  }
  return {
    tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
    encoding: "terrarium",
    tileSize: 256,
    maxzoom: 14,
    attribution: 'Terrain © Mapzen / AWS Open Data · Copernicus / EU-DEM (EU) · USGS · <a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noopener noreferrer">Terrain sources</a>',
  };
}

/** Returns a MapLibre style object, or a style-URL string for MapTiler. */
export function basemapStyle(id: string): StyleSpecification | string {
  switch (id) {
    case "world-plain":
      return rasterStyle(
        ["a", "b", "c", "d"].map((s) => `https://${s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png`),
        `${OSM_ATTRIB}, © <a href="https://carto.com/attributions" target="_blank" rel="noreferrer">CARTO</a>`,
        20,
      );
    case "world-satellite":
      return rasterStyle(
        ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
        "© Esri, Maxar, Earthstar Geographics",
        19,
      );
    case "world-terrain":
      return rasterStyle(
        ["a", "b", "c"].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
        `${OSM_ATTRIB}, © <a href="https://opentopomap.org" target="_blank" rel="noreferrer">OpenTopoMap</a> (CC-BY-SA)`,
        17,
      );
    case "swiss-color":
      return swisstopoRaster("ch.swisstopo.pixelkarte-farbe");
    case "swiss-aerial":
      return swisstopoRaster("ch.swisstopo.swissimage");
    case "outdoor":
      return `https://api.maptiler.com/maps/outdoor-v2/style.json?key=${MAPTILER_KEY}`;
    case "topo":
      return `https://api.maptiler.com/maps/topo-v2/style.json?key=${MAPTILER_KEY}`;
    case "swiss-grey":
      return swisstopoRaster("ch.swisstopo.pixelkarte-grau");
    default:
      return rasterStyle(
        ["a", "b", "c"].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
        `${OSM_ATTRIB}, © OpenTopoMap (CC-BY-SA)`,
        17,
      );
  }
}
