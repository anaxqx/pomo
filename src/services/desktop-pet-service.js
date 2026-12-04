// Semantic desktop-pet layer.
//
// Maps semantic timer and presence events to a desktop pet adapter.

const SEMANTIC_STATES = {
  // value: { reaction, silentOk, note }
  quiet_company: { reaction: "idle", note: "present, not asking for attention" },
  waiting: { reaction: "waiting", note: "expecting the user to come back" },
  concerned: { reaction: "thinking", note: "lossy: OpenPets has no worried animation" },
  celebrating: { reaction: "celebrating", note: "finished something worth marking" },
  sleeping: { reaction: "idle", note: "lossy: OpenPets has no sleep animation" },
  gentle_nudge: { reaction: "waving", note: "soft attention request" },
  break_invitation: { reaction: "waving", note: "invite a break, never demand one" },
  user_returned: { reaction: "waving", note: "acknowledge a return" },
  focused_together: { reaction: "working", note: "mirrors an active focus session" },
};

// pet.say is validated by OpenPets: single line, 1-140 chars, no code-like or
// URL/path-like content, no secret-like tokens. We pre-check the same rules so
// a rejected bubble degrades to a silent reaction instead of failing the call.
const MAX_BUBBLE_CHARS = 140;
const BUBBLE_REJECT_PATTERNS = [
  /[\r\n]/,
  /```|<script|function\s+\w+|=>|\b(class|import|export|const|let|var)\b/,
  /https?:\/\/|www\.|\/[\w.-]+\/[\w./-]+|[A-Za-z]:\\/,
  /(api[_-]?key|secret|token|password|passwd|BEGIN [A-Z ]+PRIVATE KEY)/i,
];

class DesktopPetService {
  constructor({ config = {}, adapter = null, now = () => new Date() }) {
    this.config = config;
    this.adapter = adapter;
    this.now = now;
    this.lastExpression = null;
  }

  listSemanticStates() {
    return Object.entries(SEMANTIC_STATES).map(([name, spec]) => ({
      state: name,
      mapsTo: spec.reaction,
      note: spec.note,
    }));
  }

  isEnabled() {
    return Boolean(this.adapter);
  }

  async getStatus() {
    if (!this.adapter) {
      return { available: false, reason: "desktop pet disabled (CYBERBOSS_DESKTOP_PET=off)" };
    }
    if (!this.adapter.isAvailable()) {
      return {
        available: false,
        adapter: this.adapter.id,
        reason: "desktop pet app is not running (no discovery file)",
        lastExpression: this.lastExpression,
      };
    }
    try {
      const status = await this.adapter.status();
      return {
        available: true,
        adapter: this.adapter.id,
        app: status,
        lastExpression: this.lastExpression,
      };
    } catch (error) {
      return {
        available: false,
        adapter: this.adapter.id,
        reason: error instanceof Error ? error.message : String(error),
        lastExpression: this.lastExpression,
      };
    }
  }

  /**
   * Express one semantic state, optionally with a short bubble.
   *
   * `silent: true` (or an unspeakable bubble) still plays the animation. That
   * is the whole point of the silent path: when the user is deep in a focus
   * block, the pet may move but must not talk.
   */
  async express({ state = "", message = "", silent = false } = {}) {
    const spec = SEMANTIC_STATES[String(state || "").trim()];
    if (!spec) {
      throw new Error(`unknown pet state: ${state}. Use one of: ${Object.keys(SEMANTIC_STATES).join(", ")}`);
    }
    if (!this.adapter) {
      return { delivered: false, reason: "desktop pet disabled", state, reaction: spec.reaction };
    }
    if (!this.adapter.isAvailable()) {
      return { delivered: false, reason: "desktop pet app not running", state, reaction: spec.reaction };
    }

    const bubble = silent ? "" : normalizeBubble(message);
    const bubbleRejected = !silent && Boolean(normalizeText(message)) && !bubble;

    try {
      if (bubble) {
        await this.adapter.say(bubble, spec.reaction);
      } else {
        await this.adapter.react(spec.reaction);
      }
    } catch (error) {
      return {
        delivered: false,
        reason: error instanceof Error ? error.message : String(error),
        state,
        reaction: spec.reaction,
      };
    }

    this.lastExpression = {
      state,
      reaction: spec.reaction,
      spoke: Boolean(bubble),
      at: this.now().toISOString(),
    };
    return {
      delivered: true,
      state,
      reaction: spec.reaction,
      spoke: Boolean(bubble),
      bubbleRejected,
      at: this.lastExpression.at,
    };
  }

  /**
   * Deterministic default expression for a user state. Used by schedulers and
   * as a fallback so the pet keeps working when the remote model is offline.
   */
  static chooseStateForSummary(summary) {
    if (!summary || typeof summary !== "object") {
      return "quiet_company";
    }
    const presence = summary.presence?.value || "unknown";
    const focus = summary.focusState?.value || summary.focus_state || "none";
    if (presence === "away" || presence === "possibly_away") {
      return "waiting";
    }
    if (presence === "unknown") {
      return "quiet_company";
    }
    if (focus === "pomodoro_active") {
      return "focused_together";
    }
    if (focus === "break_active") {
      return "break_invitation";
    }
    return "quiet_company";
  }
}

function normalizeBubble(message) {
  const text = normalizeText(message).replace(/\s+/g, " ");
  if (!text || text.length > MAX_BUBBLE_CHARS) {
    return "";
  }
  if (BUBBLE_REJECT_PATTERNS.some((pattern) => pattern.test(text))) {
    return "";
  }
  return text;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  DesktopPetService,
  SEMANTIC_STATES,
};
