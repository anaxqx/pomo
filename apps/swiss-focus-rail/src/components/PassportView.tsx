import { useMemo } from "react";
import { getRoute, HAS_LOCAL_ROUTES, ROUTES } from "../data/routes";
import { buildRouteModel } from "../lib/progress";
import { CANTONS } from "../data/regions";
import { lifetimeKm, routesCompleted, type TravelStore } from "../lib/travel";
import { km } from "../lib/format";
import NetworkMap from "./NetworkMap";
import RouteSchematic from "./RouteSchematic";

interface Props {
  travel: TravelStore;
  routeId: string;
}

export default function PassportView({ travel, routeId }: Props) {
  const totals = useMemo(() => {
    const models = ROUTES.map((r) => ({ route: r, model: buildRouteModel(r) }));
    return models.map(({ route, model }) => {
      const t = travel.routes[route.id];
      const ridden = t?.maxDistanceKm ?? 0;
      return {
        id: route.id,
        name: route.name,
        riddenKm: ridden,
        totalKm: model.totalKm,
        pct: Math.min(100, Math.round((ridden / model.totalKm) * 100)),
        completed: t?.completed ?? false,
      };
    });
  }, [travel]);

  const lifeKm = lifetimeKm(travel);
  const doneRoutes = routesCompleted(travel);
  const schematicModel = useMemo(() => HAS_LOCAL_ROUTES ? null : buildRouteModel(getRoute(routeId) ?? ROUTES[0]), [routeId]);

  return (
    <div className="passport">
      <section className="stage passport-stage">
        {schematicModel
          ? <RouteSchematic model={schematicModel} distanceKm={travel.routes[schematicModel.route.id]?.maxDistanceKm ?? 0} />
          : <NetworkMap travel={travel} />}
        <div className="passport-legend">
          <span><i className="swatch ridden" /> ridden</span>
          <span><i className="swatch ahead" /> not yet</span>
        </div>
      </section>

      <aside className="panel passport-panel">
        <div className="passport-summary">
          <h2>Rail passport</h2>
          <p className="passport-sub">Every line you've ridden, accumulating over time.</p>
          <div className="summary-grid">
            <Stat label="Lifetime" value={km(lifeKm)} />
            <Stat label="Routes" value={`${doneRoutes}/${ROUTES.length}`} />
            {HAS_LOCAL_ROUTES && <Stat label="Cantons" value={`${travel.cantons.length}/${CANTONS.length}`} />}
          </div>
        </div>

        <div className="passport-card">
          <h3>Routes</h3>
          <ul className="route-checklist">
            {totals.map((r) => (
              <li key={r.id} className={r.completed ? "done" : ""}>
                <div className="route-line">
                  <span className="check">{r.completed ? "✓" : r.riddenKm > 0.05 ? "•" : "○"}</span>
                  <span className="route-name">{r.name}</span>
                  <span className="route-km">{km(r.riddenKm)} / {km(r.totalKm)}</span>
                </div>
                <div className="route-bar"><div className="route-bar-fill" style={{ width: `${r.pct}%` }} /></div>
              </li>
            ))}
          </ul>
        </div>

        {HAS_LOCAL_ROUTES && <div className="passport-card">
          <h3>Cantons collected</h3>
          <div className="canton-grid">
            {CANTONS.map((c) => {
              const got = travel.cantons.includes(c.code);
              return (
                <span key={c.code} className={`stamp ${got ? "got" : ""}`} title={c.name}>
                  <b>{c.code}</b>
                  <em>{c.name}</em>
                </span>
              );
            })}
          </div>
        </div>}
      </aside>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}
