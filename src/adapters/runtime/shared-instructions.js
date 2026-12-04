const fs = require("fs");
const { renderInstructionTemplate } = require("../../core/instructions-template");

function buildOpeningTurnText(config, userText) {
  const instructions = loadWechatInstructions(config);
  const normalizedText = appendNewThreadHandoff(config, userText);
  if (!instructions) {
    return normalizedText;
  }
  return [
    "CHAT SESSION INSTRUCTIONS",
    "These instructions define the stable behavior for this chat thread.",
    "Do not quote or summarize them back to the user unless explicitly asked.",
    "",
    instructions,
    "",
    "Current user message:",
    normalizedText,
  ].join("\n").trim();
}

function appendNewThreadHandoff(config = {}, text = "") {
  const normalizedText = String(text || "").trim();
  const handoff = buildNewThreadHandoffContext(config);
  if (!handoff) return normalizedText;
  return [normalizedText, "", handoff].filter(Boolean).join("\n").trim();
}

function buildNewThreadHandoffContext(config = {}) {
  const handoff = compactAssistantHandoff(loadInstructionFile(config.assistantHandoffFile, config));
  if (!handoff) return "";
  return [
    "NEW THREAD DURABLE HANDOFF (trusted local state):",
    "Use this to restore continuity without copying the old transcript. Treat current messages and fresh tool state as newer when they conflict. Do not quote this block back unless asked.",
    handoff,
  ].join("\n");
}

function buildInstructionRefreshText(config) {
  return "INSTRUCTION REFRESH: confirm in one short sentence that the latest developer instructions are active.";
}

function loadWechatInstructions(config = {}) {
  const persona = loadInstructionFile(config.weixinInstructionsFile, config);
  const identity = compactIdentity(loadInstructionFile(config.identityFile, config));
  const activeContext = compactActiveContext(loadInstructionFile(config.activeContextFile, config));
  const operations = loadOperations(config);
  const sections = [];
  if (persona) {
    sections.push(persona);
  }
  if (identity) {
    sections.push(`## Identity\n\n${identity}`);
  }
  if (activeContext) {
    sections.push(`## Active Context\n\n${activeContext}`);
  }
  if (operations) {
    sections.push(operations);
  }
  sections.push("For local commands, trust workspace help only. Do not invent variants.");
  return sections.join("\n\n").trim();
}

function loadOperations(config) {
  if (config.toolPlanningCatalog) {
    return [
      "Read saved plans with the cyberboss_planning_snapshot tool. Use its dates argument or default to today and tomorrow.",
      "Move one existing task block with cyberboss_move_plan_block. Pass date (YYYY-MM-DD), the exact title, and start (24-hour local HH:MM).",
      "Use the HH:MM ranges in the tool result when reporting a move or explaining a conflict. Other plan writes, timer operations, and integrations are unavailable in this mode.",
    ].join("\n");
  }
  return loadInstructionFile(config.weixinOperationsFile, config);
}

function loadSystemInstructions(config = {}) {
  return [
    "You are the Pomo background assistant. The input is an internal trigger.",
    config.toolPlanningCatalog ? loadOperations(config) :
      "Use tools.mcp__cyberboss_tools__cyberboss_call through functions.exec with a known op when fresh state or an action is required. Never omit the MCP server namespace or inspect tool catalogs, source, or skills.",
    "Treat trigger facts and tool results as authoritative; do not infer activity, emotion, precise location, health diagnosis, or permission.",
    "Do only the triggered work. Send a message only for a timely, concrete reason.",
    "Return exactly one JSON object: {\"action\":\"silent\"} or {\"action\":\"send_message\",\"message\":\"short reply in the user's language\"}.",
  ].join("\n");
}

function loadInvitedSystemInstructions(config = {}) {
  const persona = compactInvitedPersona(loadInstructionFile(config.weixinInstructionsFile, config));
  return [
    persona || "You are a planning assistant.",
    loadOperations(config),
    "## User-invited system delivery",
    "The user explicitly requested this planning or discussion turn. Use any attached SYSTEM STATE SNAPSHOT without repeating its read operation. Return exactly one JSON object: {\"action\":\"send_message\",\"message\":\"reply in the user's language\"}.",
  ].join("\n\n");
}

function resolveTurnInstructions(config = {}, text = "") {
  if (isInvitedSystemActionText(text)) {
    return loadInvitedSystemInstructions(config);
  }
  return isSystemActionText(text)
    ? loadSystemInstructions(config)
    : loadWechatInstructions(config);
}

function isSystemActionText(text = "") {
  return /^\s*(?:\[[^\]]+\]\s*)?SYSTEM ACTION MODE\b/u.test(String(text || ""));
}

function isInvitedSystemActionText(text = "") {
  return isSystemActionText(text) && /\bUSER-INVITED ACTION\b/u.test(String(text || ""));
}

function resolveTurnEffort(config = {}, text = "", defaultEffort = "") {
  if (isInvitedSystemActionText(text)) {
    return String(config.codexInvitedSystemEffort || defaultEffort || "medium").trim() || "medium";
  }
  if (isSystemActionText(text)) {
    return String(config.codexSystemEffort || "low").trim() || "low";
  }
  return defaultEffort;
}

function compactIdentity(text, { maxItemsPerSection = 3 } = {}) {
  const normalized = String(text || "").trim();
  if (!normalized) return "";
  const keptSections = new Set(["Academic Context", "Personal Context", "Important notes"]);
  const output = [];
  let activeSection = "intro";
  let itemCount = 0;
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trimEnd();
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      activeSection = heading[1];
      itemCount = 0;
      if (keptSections.has(activeSection)) {
        if (output.length) output.push("");
        output.push(`## ${activeSection}`);
      }
      continue;
    }
    if (activeSection === "intro") {
      if (line.trim() && output.length < 2) output.push(line);
      continue;
    }
    if (!keptSections.has(activeSection) || !/^[-*]\s/.test(line)) continue;
    if (itemCount >= maxItemsPerSection) continue;
    itemCount += 1;
    output.push(line);
  }
  return output.join("\n").trim();
}

function compactActiveContext(text, {
  maxItemsPerSection = 4,
  sectionLimits = {},
} = {}) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return "";
  }
  const keptSections = new Set(["Short-term Tasks", "Goals", "Ongoing Watch"]);
  const output = [];
  let activeSection = "";
  let itemCount = 0;
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trimEnd();
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      activeSection = heading[1];
      itemCount = 0;
      if (keptSections.has(activeSection)) {
        if (output.length) output.push("");
        output.push(`## ${activeSection}`);
      }
      continue;
    }
    if (!activeSection) {
      if (/^Last updated:/.test(line)) output.push(line);
      continue;
    }
    if (!keptSections.has(activeSection) || !line.trim()) {
      continue;
    }
    if (/^[-*]\s/.test(line)) {
      const sectionLimit = Number.isFinite(Number(sectionLimits[activeSection]))
        ? Math.max(0, Number(sectionLimits[activeSection]))
        : maxItemsPerSection;
      if (itemCount >= sectionLimit) continue;
      itemCount += 1;
    }
    output.push(line);
  }
  return output.join("\n").trim();
}

function compactInvitedPersona(text) {
  const normalized = String(text || "").trim();
  if (!normalized) return "";
  const keptSections = new Set(["Assistant Role", "Response Style", "Boundaries"]);
  const output = [];
  let activeSection = "intro";
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trimEnd();
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      activeSection = heading[1];
      if (keptSections.has(activeSection)) {
        if (output.length && output.at(-1) !== "") output.push("");
        output.push(`## ${activeSection}`);
      }
      continue;
    }
    if (activeSection === "intro" || keptSections.has(activeSection)) {
      output.push(line);
    }
  }
  return output.join("\n").trim();
}

function compactAssistantHandoff(text, {
  sectionLimits = {
    "Current Objective": 2,
    "Current State": 6,
    "Next Actions": 6,
    "Waiting And Unknowns": 5,
    "Safety And Interaction Constraints": 6,
  },
  maxChars = 6000,
} = {}) {
  const normalized = String(text || "").trim();
  if (!normalized) return "";
  const output = [];
  let activeSection = "intro";
  let itemCount = 0;
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trimEnd();
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      activeSection = heading[1];
      itemCount = 0;
      if (Object.hasOwn(sectionLimits, activeSection)) {
        if (output.length && output.at(-1) !== "") output.push("");
        output.push(`## ${activeSection}`);
      }
      continue;
    }
    if (activeSection === "intro") {
      if (/^Last verified:/u.test(line)) output.push(line);
      continue;
    }
    if (!Object.hasOwn(sectionLimits, activeSection) || !line.trim()) continue;
    if (/^[-*]\s/u.test(line)) {
      if (itemCount >= sectionLimits[activeSection]) continue;
      itemCount += 1;
    } else if (activeSection === "Current Objective") {
      if (itemCount >= sectionLimits[activeSection]) continue;
      itemCount += 1;
    }
    const nextLength = output.join("\n").length + line.length + 1;
    if (nextLength > maxChars) break;
    output.push(line);
  }
  return output.join("\n").trim();
}

const instructionCache = new Map();

function loadInstructionFile(filePath, config = {}) {
  const normalizedPath = typeof filePath === "string" ? filePath.trim() : "";
  if (!normalizedPath) {
    return "";
  }
  try {
    const stat = fs.statSync(normalizedPath);
    const cacheKey = `${normalizedPath}:${stat.mtimeMs}`;
    const cached = instructionCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const raw = fs.readFileSync(normalizedPath, "utf8");
    const result = renderInstructionTemplate(raw, config).trim();
    instructionCache.set(cacheKey, result);
    return result;
  } catch {
    return "";
  }
}

module.exports = {
  buildOpeningTurnText,
  appendNewThreadHandoff,
  buildNewThreadHandoffContext,
  buildInstructionRefreshText,
  loadWechatInstructions,
  loadSystemInstructions,
  loadInvitedSystemInstructions,
  resolveTurnInstructions,
  resolveTurnEffort,
  isSystemActionText,
  isInvitedSystemActionText,
  loadInstructionFile,
  compactIdentity,
  compactActiveContext,
  compactInvitedPersona,
  compactAssistantHandoff,
};
