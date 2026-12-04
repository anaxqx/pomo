// ---------------------------------------------------------------------------
// Swiss cantons reachable by the current route network, used for the rail
// passport's "regions collected" stamps. A canton is collected once you've
// ridden past a station in it.
//
// Keyed by station id (see generated-routes.json). When routes expand to new
// cantons, add the station -> canton mapping here and the canton to CANTONS.
// ---------------------------------------------------------------------------

export interface Canton {
  code: string;
  name: string;
}

/** Cantons the three routes currently touch (in rough first-encounter order). */
export const CANTONS: Canton[] = [
  { code: "ZH", name: "Zürich" },
  { code: "ZG", name: "Zug" },
  { code: "SZ", name: "Schwyz" },
  { code: "GL", name: "Glarus" },
  { code: "SG", name: "St. Gallen" },
  { code: "GR", name: "Graubünden" },
  { code: "BE", name: "Bern" },
  { code: "TI", name: "Ticino" },
];

/** Station id -> canton code. */
export const STATION_CANTON: Record<string, string> = {
  zue: "ZH",
  thalwil: "ZH",
  pfae: "SZ",
  ziegel: "GL",
  sargans: "SG",
  landquart: "GR",
  chur: "GR",
  bern: "BE",
  thun: "BE",
  spiez: "BE",
  intwest: "BE",
  inteast: "BE",
  zug: "ZG",
  arth: "SZ",
  bellinzona: "TI",
  lugano: "TI",
};

export function cantonName(code: string): string {
  return CANTONS.find((c) => c.code === code)?.name ?? code;
}
