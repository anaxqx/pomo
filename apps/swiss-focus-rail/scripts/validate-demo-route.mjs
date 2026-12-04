import assert from "node:assert/strict";
import { DEMO_ROUTE } from "../src/data/demo-route.ts";

const { points, windowCards, from, to } = DEMO_ROUTE;
const stations = points.flatMap(({ station }) => station ? [station] : []);

assert.equal(stations[0].name, from);
assert.equal(stations.at(-1).name, to);
assert.equal(stations[0].arrivalMin, 0);
assert.ok(stations.at(-1).arrivalMin > 0);
assert.equal(new Set(stations.map(({ id }) => id)).size, stations.length);
for (const [index, station] of stations.entries()) {
  assert.ok(station.departureMin >= station.arrivalMin);
  if (index) assert.ok(station.arrivalMin > stations[index - 1].departureMin);
}
for (const [index, { lat, lon }] of points.entries()) {
  assert.ok(Number.isFinite(lat) && Math.abs(lat) <= 90);
  assert.ok(Number.isFinite(lon) && Math.abs(lon) <= 180);
  if (index) assert.ok(lat !== points[index - 1].lat || lon !== points[index - 1].lon);
}
for (const card of windowCards) assert.ok(card.atProgress > 0 && card.atProgress < 1);

console.log(`Validated ${DEMO_ROUTE.name}: ${stations.length} stations, ${points.length} track points.`);
