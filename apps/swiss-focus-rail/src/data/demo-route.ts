import type { Route } from "../types";

// Station anchors are rounded geographic facts. Bends and focus times are
// illustrative, hand-authored values. There is no imported track or timetable.
export const DEMO_ROUTE: Route = {
  id: "zurich-hb-chur-schematic",
  name: "Zürich HB → Chur",
  from: "Zürich HB",
  to: "Chur",
  tagline: "An illustrative Swiss journey with approximate distance and authored focus times.",
  points: [
    { lon: 8.54, lat: 47.38, station: { id: "demo-zurich", name: "Zürich HB", arrivalMin: 0, departureMin: 0 } },
    { lon: 8.56, lat: 47.30 },
    { lon: 8.64, lat: 47.24 },
    { lon: 8.78, lat: 47.20 },
    { lon: 9.04, lat: 47.13 },
    { lon: 9.27, lat: 47.11 },
    { lon: 9.44, lat: 47.05, station: { id: "demo-sargans", name: "Sargans", arrivalMin: 17, departureMin: 17 } },
    { lon: 9.50, lat: 47.02 },
    { lon: 9.55, lat: 46.97, station: { id: "demo-landquart", name: "Landquart", arrivalMin: 22, departureMin: 22 } },
    { lon: 9.53, lat: 46.85, station: { id: "demo-chur", name: "Chur", arrivalMin: 25, departureMin: 25 } },
  ],
  windowCards: [
    { id: "demo-zurich-lake", kind: "lake", title: "Lake Zürich",
      text: "The route turns southeast along the lakeshore.", atProgress: 0.24 },
    { id: "demo-walensee", kind: "mountain", title: "Walensee",
      text: "Lake water lies below a steep line of mountains.", atProgress: 0.58 },
    { id: "demo-rhine-valley", kind: "valley", title: "Rhine Valley",
      text: "Beyond Sargans, the valley opens toward Chur.", atProgress: 0.83 },
  ],
};
