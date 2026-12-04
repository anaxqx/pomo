import type { Route } from "../types";
import { DEMO_ROUTE } from "./demo-route";

type ImportedFile = { routes: Omit<Route, "tagline" | "windowCards">[] };
const feeds = import.meta.glob<ImportedFile>("./generated-routes.json", { eager: true, import: "default" });
const imported = (feeds["./generated-routes.json"]?.routes ?? []).map((route) => ({
  ...route,
  tagline: "Imported Swiss timetable · station-to-station geometry",
  windowCards: [],
  sourceUrl: "https://opentransportdata.swiss/",
}));

export const BUNDLED_ROUTES: Route[] = [DEMO_ROUTE, ...imported];
export const HAS_LOCAL_ROUTES: boolean = false;
