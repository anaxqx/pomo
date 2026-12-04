import type { WindowCard as Card, WindowKind } from "../types";

const ICON: Record<WindowKind, string> = {
  lake: "🌊",
  bridge: "🌉",
  mountain: "🏔️",
  tunnel: "🚇",
  town: "🏘️",
  valley: "🏞️",
  vineyard: "🍇",
};

interface Props {
  card: Card | undefined;
  routeName: string;
  onBreak?: boolean;
}

export default function WindowCard({ card, routeName, onBreak }: Props) {
  if (onBreak) {
    return (
      <div className="window-card kind-break">
        <div className="window-frame">
          <p className="window-kicker"><span className="window-icon">☕️</span> Break</p>
          <h3>Rest stop</h3>
          <p className="window-text">
            The train is paused. Stand up, look at something far away, breathe.
            It'll roll again when your next focus block starts.
          </p>
        </div>
      </div>
    );
  }
  if (!card) {
    return (
      <div className="window-card empty">
        <div className="window-frame">
          <p className="window-kicker">The window seat</p>
          <h3>{routeName}</h3>
          <p className="window-text">
            Settle in. The scenery starts moving the moment you begin focusing.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={`window-card kind-${card.kind}`}>
      <div className="window-frame">
        <p className="window-kicker">
          <span className="window-icon">{ICON[card.kind]}</span> Outside the window
        </p>
        <h3>{card.title}</h3>
        <p className="window-text">{card.text}</p>
      </div>
    </div>
  );
}
