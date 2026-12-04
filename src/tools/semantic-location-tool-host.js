class SemanticLocationToolHost {
  constructor({ service }) {
    this.service = service;
  }

  listTools() {
    return TOOLS.map((tool) => ({
      name: tool.name,
      description: `${tool.description} Semantic place labels only; coordinates and addresses are never available. Input: ${summarize(tool.inputSchema)}`,
      inputSchema: tool.inputSchema,
    }));
  }

  async invokeTool(toolName, args = {}) {
    const tool = TOOLS.find((candidate) => candidate.name === toolName);
    if (!tool) throw new Error(`Unknown tool: ${toolName}`);
    validateArgs(tool.inputSchema, args, toolName);
    return tool.handler(this.service, args);
  }
}

const EMPTY = { type: "object", properties: {}, additionalProperties: false };
const TOOLS = [
  {
    name: "whereabouts_current_stay",
    description: "Return the user's current coarse place and how long it has been active.",
    inputSchema: EMPTY,
    handler(service) {
      const currentStay = service.getCurrentStayForOutput();
      return { text: currentStay ? `Current coarse place: ${currentStay.placeTag}.` : "Current coarse place is unknown.", data: { currentStay } };
    },
  },
  {
    name: "whereabouts_recent_stays",
    description: "Return recent coarse-place stays.",
    inputSchema: integerOptions({ limit: "Optional number of closed stays." }),
    handler(service, args) {
      const result = service.getRecentStaysForOutput(args);
      return { text: `Recent coarse stays loaded: ${result.recentStays.length}.`, data: result };
    },
  },
  {
    name: "whereabouts_recent_moves",
    description: "Return recent transitions between coarse places.",
    inputSchema: integerOptions({ limit: "Optional number of transitions." }),
    handler(service, args) {
      const result = service.getRecentMovesForOutput(args);
      return { text: `Recent coarse transitions loaded: ${result.recentMovementEvents.length}.`, data: result };
    },
  },
  {
    name: "whereabouts_snapshot",
    description: "Return current coarse place, recent stays, and recent transitions.",
    inputSchema: integerOptions({ stayLimit: "Optional number of stays.", moveLimit: "Optional number of transitions." }),
    handler(service, args) {
      const result = service.getSnapshot(args);
      return { text: `Coarse whereabouts snapshot loaded. Current: ${result.currentStay?.placeTag || "unknown"}.`, data: result };
    },
  },
  {
    name: "whereabouts_summary",
    description: "Return coarse-place duration and transition counts for a bounded range.",
    inputSchema: {
      type: "object",
      properties: { range: { type: "string", enum: ["day", "week", "month"] } },
      additionalProperties: false,
    },
    handler(service, args) {
      const result = service.getSummary(args);
      return { text: `Coarse whereabouts ${result.range} summary loaded: ${result.stayCount} stays, ${result.moveCount} transitions.`, data: result };
    },
  },
];

function integerOptions(properties) {
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(properties).map(([key, description]) => [key, { type: "integer", description }])),
    additionalProperties: false,
  };
}

function validateArgs(schema, value, toolName) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${toolName} input must be an object.`);
  const properties = schema.properties || {};
  for (const [key, item] of Object.entries(value)) {
    if (!(key in properties)) throw new Error(`${toolName} input.${key} is not allowed.`);
    if (properties[key].type === "integer" && !Number.isInteger(item)) throw new Error(`${toolName} input.${key} must be an integer.`);
    if (properties[key].enum && !properties[key].enum.includes(item)) throw new Error(`${toolName} input.${key} is invalid.`);
  }
}

function summarize(schema) {
  const properties = schema.properties || {};
  const parts = Object.entries(properties).map(([key, value]) => `${key}?: ${value.type || "any"}`);
  return parts.length ? `{ ${parts.join(", ")} }` : "{}";
}

module.exports = { SemanticLocationToolHost };
