#!/usr/bin/env node
// ---------------------------------------------------------------------------
// extract-gtfs.mjs — AUTO-DISCOVER the Swiss long-distance rail network.
//
// Reads a Swiss GTFS Static feed and regenerates the GEOMETRY layer:
//   src/data/generated-routes.json
//
// It finds every long-distance rail route (route_type 101/102/103/105), picks
// the fullest representative trip in each direction, and writes its stations,
// coordinates and scheduled offsets. NOTHING is hand-typed — routes come from
// the data. Curated taglines / window cards (curated.ts) merge on top at runtime
// (merge.ts), matched by route name.
//
// Usage:
//   node scripts/extract-gtfs.mjs <path-to-gtfs-zip-or-dir>
//   npm run extract-gtfs -- ./scripts/.gtfs-cache/gtfs.zip
//
// Notes:
//   - This feed has NO shapes.txt, so the polyline is the station sequence
//     (long-distance trips have enough stops to trace the corridor well).
//   - stop_times.txt is ~2 GB; it is streamed line-by-line.
//   - Only routes that stay within Switzerland are kept (foreign tails trimmed).
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_FILE = path.join(__dirname, "..", "src", "data", "generated-routes.json");
const CACHE_DIR = path.join(__dirname, ".gtfs-cache");

// Extended GTFS route types for long-distance rail (exclude regional/S-Bahn).
const LONG_DISTANCE_TYPES = new Set(["101", "102", "103", "105"]);
// Switzerland bounding box (lon/lat) — foreign stops are trimmed against this.
const CH = { lonMin: 5.8, lonMax: 10.55, latMin: 45.75, latMax: 47.85 };
const MIN_STATIONS = 3;

function die(msg) {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}
function clean(s) {
  return (s ?? "").replace(/^﻿/, "").replace(/^"|"$/g, "").trim();
}
function slug(s) {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/gu, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}
function hmsToMin(hms) {
  const [h, m] = hms.split(":").map(Number);
  return h * 60 + m;
}
function round(n) {
  return Math.round(n * 1e5) / 1e5;
}
function inCH(lon, lat) {
  return lon >= CH.lonMin && lon <= CH.lonMax && lat >= CH.latMin && lat <= CH.latMax;
}

function resolveGtfsDir(inputArg) {
  if (!inputArg) {
    die("No GTFS path given. Run `npm run fetch-gtfs` then\n" +
        "  node scripts/extract-gtfs.mjs scripts/.gtfs-cache/gtfs.zip");
  }
  const abs = path.resolve(inputArg);
  if (!fs.existsSync(abs)) die(`Path not found: ${abs}`);
  if (fs.statSync(abs).isDirectory()) return abs;
  const unzipDir = path.join(CACHE_DIR, "unzipped");
  if (!fs.existsSync(path.join(unzipDir, "stop_times.txt"))) {
    fs.mkdirSync(unzipDir, { recursive: true });
    console.log("Unzipping GTFS bundle (this can take a minute)…");
    execFileSync("unzip", ["-o", "-q", abs, "-d", unzipDir], { stdio: "inherit" });
  }
  return unzipDir;
}

function parseCsvLine(line) {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

async function streamCsv(file, onRow) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let idx = null;
  for await (const line of rl) {
    if (!line) continue;
    const cells = parseCsvLine(line);
    if (!idx) {
      idx = {};
      cells.forEach((h, i) => (idx[clean(h)] = i));
      continue;
    }
    onRow(cells, idx);
  }
}

async function main() {
  const dir = resolveGtfsDir(process.argv[2]);
  const f = (n) => {
    const p = path.join(dir, n);
    if (!fs.existsSync(p)) die(`Missing ${n} in GTFS feed.`);
    return p;
  };

  // 1. stops: id -> {name, lat, lon}
  console.log("Reading stops.txt …");
  const stopById = new Map();
  await streamCsv(f("stops.txt"), (c, idx) => {
    stopById.set(clean(c[idx.stop_id]), {
      name: clean(c[idx.stop_name]),
      lat: parseFloat(clean(c[idx.stop_lat])),
      lon: parseFloat(clean(c[idx.stop_lon])),
    });
  });

  // 2. routes: keep long-distance rail
  console.log("Reading routes.txt …");
  const longRoutes = new Set();
  await streamCsv(f("routes.txt"), (c, idx) => {
    if (LONG_DISTANCE_TYPES.has(clean(c[idx.route_type]))) longRoutes.add(clean(c[idx.route_id]));
  });
  console.log(`  ${longRoutes.size} long-distance routes.`);

  // 3. trips: candidate trip_ids for those routes, keyed by route+direction
  console.log("Streaming trips.txt …");
  const tripKey = new Map(); // trip_id -> "routeId|dir"
  await streamCsv(f("trips.txt"), (c, idx) => {
    const routeId = clean(c[idx.route_id]);
    if (!longRoutes.has(routeId)) return;
    const dir = clean(c[idx.direction_id]) || "0";
    tripKey.set(clean(c[idx.trip_id]), `${routeId}|${dir}`);
  });
  console.log(`  ${tripKey.size} candidate trips.`);

  // 4. stop_times: for each candidate trip, collect stops; keep the fullest
  //    trip per route+direction.
  console.log("Streaming stop_times.txt (~2 GB, please wait) …");
  const bestByKey = new Map(); // key -> [{name,lat,lon,arrMin,depMin}]
  let curTrip = null, curKey = null, curStops = [];
  const flush = () => {
    if (curKey && curStops.length > (bestByKey.get(curKey)?.length ?? 0)) {
      bestByKey.set(curKey, curStops);
    }
  };
  await streamCsv(f("stop_times.txt"), (c, idx) => {
    const trip = c[idx.trip_id];
    if (trip !== curTrip) {
      flush();
      curTrip = trip;
      curKey = tripKey.get(clean(trip)) ?? null;
      curStops = [];
    }
    if (!curKey) return;
    const sid = clean(c[idx.stop_id]);
    const stop = stopById.get(sid);
    if (!stop || !Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) return;
    curStops.push({ ...stop, id: sid, arrMin: hmsToMin(c[idx.arrival_time]), depMin: hmsToMin(c[idx.departure_time]) });
  });
  flush();

  // 5. build routes: trim to Switzerland, dedupe consecutive stations, name by ends
  const byPair = new Map(); // "first→last" -> route (keep the one with most stations)
  for (const stops of bestByKey.values()) {
    // keep Swiss stops only (ids are "ch:…"; foreign stops are trimmed). The
    // bbox is a coordinate sanity guard on top.
    const chStops = stops.filter((s) => s.id.startsWith("ch:") && inCH(s.lon, s.lat));
    // dedupe consecutive same-name platforms
    const dedup = [];
    for (const s of chStops) {
      if (!dedup.length || dedup[dedup.length - 1].name !== s.name) dedup.push(s);
    }
    if (dedup.length < MIN_STATIONS) continue;
    // Baseline on the first kept station's ARRIVAL (it may be a through-stop
    // whose arrival precedes departure once foreign stops are trimmed).
    const base = dedup[0].arrMin;
    const last = dedup[dedup.length - 1];
    if (last.arrMin - base <= 0) continue;

    const from = dedup[0].name, to = last.name;
    if (from === to) continue;
    const points = dedup.map((s) => ({
      lon: round(s.lon),
      lat: round(s.lat),
      station: { id: slug(s.name), name: s.name, arrivalMin: s.arrMin - base, departureMin: s.depMin - base },
    }));
    const route = { id: slug(`${from}-to-${to}`), name: `${from} → ${to}`, from, to, points };

    const pairKey = `${from}→${to}`;
    const existing = byPair.get(pairKey);
    if (!existing || points.length > existing.points.length) byPair.set(pairKey, route);
  }

  const routes = [...byPair.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (!routes.length) die("No routes discovered — check route_type filter / feed contents.");

  const out = {
    source: "swiss-gtfs (auto-discovered long-distance)",
    generatedAt: new Date().toISOString(),
    note: "GEOMETRY LAYER, auto-discovered by scripts/extract-gtfs.mjs. Curated cards live in curated.ts and merge by route name at runtime. No shapes.txt in this feed — polyline is the station sequence.",
    routes,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + "\n");
  console.log(`\n✔ Wrote ${path.relative(process.cwd(), OUT_FILE)} with ${routes.length} routes.`);
  console.log("  Curated cards in curated.ts merge on top by name.\n");
}

main().catch((e) => die(e.stack || String(e)));
