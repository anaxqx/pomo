import { BUNDLED_ROUTES } from "./bundled-routes";

export { HAS_LOCAL_ROUTES } from "./bundled-routes";
export const ROUTES = BUNDLED_ROUTES;

export function getRoute(id: string) {
  return ROUTES.find((route) => route.id === id);
}
