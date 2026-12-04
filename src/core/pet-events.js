// Process-wide pet event bus (D62).
//
// Moments the desktop pet may react to that are not visible in the polled
// pet-state: the companion just sent a message, or the day just got wrapped
// up. The animation adds no contact, no sound of its own, and no budget spend
// — it only makes something that already happened visible on the desk.
//
// Events are named for what happened in cyberboss terms, never in the pet
// app's vocabulary. Translating a moment into an animation is the renderer's
// job (src/app/clawd-bridge.js + src/services/clawd-state-map.js), so this
// module stays valid if the pet surface is ever replaced.
//
// Deliberately module-level: the three ProactiveContactStore instances in the
// process share one file, and they should share one event stream the same way.

const { EventEmitter } = require("events");

const emitter = new EventEmitter();
// A slow listener must never break a sender; the bridge attaches one per event.
emitter.setMaxListeners(20);

const PROACTIVE_MESSAGE = "proactive-message";
const DAY_WRAPPED = "day-wrapped";

/**
 * The companion just sent an unprompted message.
 * @param {{kind?: string, alert?: boolean}} info `alert` marks the messages
 *   that need her now — an escalated (interrupt-tier) nudge, an explicit
 *   reminder, a weather risk, a stopped runaway timer — as opposed to ambient
 *   conversation.
 */
function emitProactiveMessage(info = {}) {
  emitter.emit(PROACTIVE_MESSAGE, {
    kind: typeof info.kind === "string" ? info.kind : "unknown",
    alert: info.alert === true,
  });
}

/** The end-of-day rollup finished: the day's record is tidied and closed. */
function emitDayWrapped(info = {}) {
  emitter.emit(DAY_WRAPPED, { date: typeof info.date === "string" ? info.date : "" });
}

/** @returns {() => void} unsubscribe */
function onProactiveMessage(listener) {
  emitter.on(PROACTIVE_MESSAGE, listener);
  return () => emitter.off(PROACTIVE_MESSAGE, listener);
}

/** @returns {() => void} unsubscribe */
function onDayWrapped(listener) {
  emitter.on(DAY_WRAPPED, listener);
  return () => emitter.off(DAY_WRAPPED, listener);
}

module.exports = {
  emitProactiveMessage,
  emitDayWrapped,
  onProactiveMessage,
  onDayWrapped,
};
