#!/usr/bin/env node

const { main } = require("../src/index");

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[pomo] ${message}`);
  // Startup may already have opened runtime transports.
  process.exit(1);
});

