const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  appendNewThreadHandoff,
  buildInstructionRefreshText,
  compactIdentity,
  compactActiveContext,
  compactInvitedPersona,
  compactAssistantHandoff,
  loadSystemInstructions,
  resolveTurnInstructions,
  resolveTurnEffort,
  isSystemActionText,
  isInvitedSystemActionText,
} = require("../src/adapters/runtime/shared-instructions");
const {
  buildFreshThreadHandoffText,
  verifyFreshThreadHandoff,
} = require("../src/adapters/runtime/codex");

test("fresh threads receive one bounded durable handoff block", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-handoff-"));
  const handoffFile = path.join(dir, "assistant-handoff.md");
  fs.writeFileSync(handoffFile, [
    "# Assistant Handoff",
    "Last verified: 2026-08-07",
    "## Current Objective",
    "Protect one bounded research result.",
    "## Current State",
    "- state one",
    "- state two",
    "## Next Actions",
    "- open the V1 artifact",
    "## Waiting And Unknowns",
    "- collaborator data",
    "## Safety And Interaction Constraints",
    "- do not invent task completion",
    "## Rotation Check",
    "old audit details",
  ].join("\n"));

  const text = appendNewThreadHandoff({ assistantHandoffFile: handoffFile }, "你好");
  assert.match(text, /^你好/u);
  assert.match(text, /NEW THREAD DURABLE HANDOFF/);
  assert.match(text, /bounded research result|open the V1 artifact|collaborator data/);
  assert.doesNotMatch(text, /old audit details/);
});

test("fresh-thread preparation requires a changed, structured handoff", () => {
  const before = "# Assistant Handoff\nLast verified: 2026-08-07\n";
  const after = [
    "# Assistant Handoff",
    "Last verified: 2026-09-11 11:00",
    "## Current Objective",
    "Current objective.",
    "## Current State",
    "- current",
    "## Next Actions",
    "- next",
    "## Waiting And Unknowns",
    "- waiting",
    "## Safety And Interaction Constraints",
    "- safe",
  ].join("\n");
  assert.doesNotThrow(() => verifyFreshThreadHandoff({ before, after }));
  assert.throws(() => verifyFreshThreadHandoff({ before, after: before }), /not updated/);
  const prompt = buildFreshThreadHandoffText({
    assistantHandoffFile: "/vault/assistant-handoff.md",
    activeContextFile: "/vault/active-context.md",
  });
  assert.match(prompt, /mcp__cyberboss_tools__cyberboss_call/);
  assert.match(prompt, /verified project progress/);
});

test("instruction refresh is a small control turn, not a full prompt replay", () => {
  const text = buildInstructionRefreshText({});
  assert.ok(text.length < 240);
  assert.match(text, /latest developer instructions are active/i);
  assert.doesNotMatch(text, /CHAT SESSION INSTRUCTIONS REFRESH/);
});

test("active context projection keeps only bounded live sections", () => {
  const source = [
    "# Active Context",
    "Last updated: 2026-08-06",
    "",
    "## Short-term Tasks",
    "- [ ] one",
    "- [ ] two",
    "- [ ] three",
    "",
    "## Goals",
    "- goal",
    "",
    "## Ongoing Watch",
    "- watch",
    "",
    "## Recently Completed",
    "- old completion",
    "",
    "## Daily Notes",
    "- old daily narrative",
  ].join("\n");

  const compact = compactActiveContext(source, { maxItemsPerSection: 2 });
  assert.match(compact, /Last updated: 2026-08-06/);
  assert.match(compact, /- \[ \] one/);
  assert.match(compact, /- \[ \] two/);
  assert.doesNotMatch(compact, /three/);
  assert.match(compact, /goal/);
  assert.match(compact, /watch/);
  assert.doesNotMatch(compact, /old completion|old daily narrative/);
});

test("identity projection drops stale relationship machinery and keeps bounded facts", () => {
  const source = [
    "The fixture user is assembling a display.",
    "",
    "## Academic Context",
    "- research one",
    "- research two",
    "## Archived Preferences",
    "- expired fixture setting",
    "## Personal Context",
    "- bilingual",
    "## Important notes",
    "- concise replies",
  ].join("\n");
  const compact = compactIdentity(source, { maxItemsPerSection: 1 });
  assert.match(compact, /assembling a display|research one|bilingual|concise replies/);
  assert.doesNotMatch(compact, /research two|expired fixture setting|Archived Preferences/);
});

test("invited profile keeps interaction guidance and omits background-only sections", () => {
  const source = [
    "Instructions for the fixture assistant.",
    "## Background Protocol",
    "Background scheduling details.",
    "## Assistant Role",
    "Help plan fixture tasks.",
    "## Response Style",
    "Respond to the current request.",
    "## Proactive Jobs",
    "Recurring job rules.",
    "## Output Internals",
    "Transport serialization guide.",
    "## Boundaries",
    "Use confirmed facts.",
  ].join("\n");
  const compact = compactInvitedPersona(source);
  assert.match(compact, /Help plan fixture tasks/);
  assert.match(compact, /Respond to the current request/);
  assert.match(compact, /Use confirmed facts/);
  assert.doesNotMatch(compact, /Background scheduling details|Recurring job rules|Transport serialization guide/);
  assert.ok(compact.length < source.length);
});

test("handoff projection keeps recovery fields and bounds long sections", () => {
  const source = [
    "# Assistant Handoff",
    "Last verified: 2026-08-07",
    "## Current Objective",
    "Continue the active project.",
    "## Current State",
    ...Array.from({ length: 10 }, (_, index) => `- state ${index + 1}`),
    "## Next Actions",
    "- next one",
    "## Waiting And Unknowns",
    "- waiting one",
    "## Safety And Interaction Constraints",
    "- safety one",
    "## Rotation Check",
    "omit this",
  ].join("\n");
  const compact = compactAssistantHandoff(source);
  assert.match(compact, /Last verified|Continue the active project|state 6|next one|waiting one|safety one/);
  assert.doesNotMatch(compact, /state 7|omit this/);
});

test("system turns use a tiny dedicated instruction profile", () => {
  const system = loadSystemInstructions();
  assert.ok(system.length < 900);
  assert.match(system, /background assistant/);
  assert.match(system, /mcp__cyberboss_tools__cyberboss_call/);
  const trigger = "[2026-08-07 00:30]\n\nSYSTEM ACTION MODE\n\nTrigger:\ncheck";
  assert.equal(isSystemActionText(trigger), true);
  assert.equal(resolveTurnInstructions({}, trigger), system);
  assert.equal(resolveTurnEffort({}, trigger, "medium"), "low");
});

test("user-invited planning keeps its dedicated profile and medium effort", () => {
  const trigger = "SYSTEM ACTION MODE\n\nTrigger:\nUSER-INVITED ACTION\nThe user tapped plan.";
  assert.equal(isInvitedSystemActionText(trigger), true);
  assert.equal(resolveTurnEffort({}, trigger, "medium"), "medium");
  const instructions = resolveTurnInstructions({}, trigger);
  assert.match(instructions, /User-invited system delivery/);
  assert.match(instructions, /The user explicitly requested this planning or discussion turn/);
  assert.doesNotMatch(instructions, /background assistant/);
});
