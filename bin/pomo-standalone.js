#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { ownDirectory, projectRoot } = require("../src/core/candidate-environment");
const { DEFAULT_LOCAL_PLAN_MODEL, DEFAULT_LOCAL_PLAN_ENDPOINT } = require("../src/core/local-planning-model");

const HELP = `Usage: node bin/pomo-standalone.js [--client-id terminal] [--demo]

Send one JSON request per line. Every request needs an ID and a type.
  {"id":"timer-1","type":"status"}
  {"id":"plan-1","type":"plan","date":"2027-03-18"}
  {"id":"move-1","type":"message","text":"Move Review slides to 14:00"}
  {"id":"draft-1","type":"propose_plan","todos":[{"title":"Review slides","estimatedMinutes":30}]}
  {"id":"window-1","type":"propose_plan","scope":"window","dayStart":"12:00","dayEnd":"18:00"}
  {"id":"apply-1","type":"confirm_plan","proposalId":"<reviewed proposal ID>"}
  {"id":"end-1","type":"shutdown"}

Use the same client ID and message ID when retrying one delivery.
The pilot stores data in .state/standalone. --demo uses the candidate dashboard's SQLite state.
POMO_PLAN_MOVE_ENDPOINT, POMO_PLAN_MOVE_MODEL, and POMO_TIME_ZONE are optional.
`;

async function main() {
  const { values } = parseArgs({ options: {
    "client-id": { type: "string", default: "terminal" },
    demo: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  const timeZone = process.env.POMO_TIME_ZONE || new Intl.DateTimeFormat().resolvedOptions().timeZone;
  new Intl.DateTimeFormat("en", { timeZone });
  const state = ownDirectory(projectRoot, ".state");
  const profile = ownDirectory(state, values.demo ? "demo" : "standalone");
  const directory = ownDirectory(profile, "time-manager");
  const timeManagerDbFile = path.join(directory, "time-manager.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) assertLocalFile(timeManagerDbFile + suffix);

  const { PlanMoveChat } = require("../src/core/plan-move-chat");
  const { DayPlanProposals } = require("../src/services/day-plan-proposals");
  const { TimeManagerService } = require("../src/services/time-manager-service");
  const { StandaloneHost, runStandaloneProtocol } = require("../src/core/standalone-host");
  const timeManager = new TimeManagerService({ config: { timeManagerDbFile, timeZone } });
  try {
    const modelConfig = {
      timeManager,
      model: process.env.POMO_PLAN_MOVE_MODEL || DEFAULT_LOCAL_PLAN_MODEL,
      endpoint: process.env.POMO_PLAN_MOVE_ENDPOINT || DEFAULT_LOCAL_PLAN_ENDPOINT,
    };
    const host = new StandaloneHost({ timeManager, planMoveChat: new PlanMoveChat(modelConfig),
      dayPlanProposals: new DayPlanProposals(modelConfig), clientId: values["client-id"] });
    await runStandaloneProtocol({ input: process.stdin, output: process.stdout, host });
  } finally {
    timeManager.store.db.close();
  }
}

function assertLocalFile(file) {
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid state file.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

main().catch(() => {
  process.stderr.write("Standalone Pomo could not start or finish the session. Run with --help for usage.\n");
  process.exitCode = 1;
});
