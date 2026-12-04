const { spawn } = require("child_process");
const path = require("path");

const [, , runtime, ...cyberbossArgs] = process.argv;

if (!runtime) {
  console.error("Usage: node ./scripts/run-with-runtime.js <codex|claude> <Pomo args...>");
  process.exit(1);
}

if (!cyberbossArgs.length) {
  console.error("Missing Pomo command. Example: node ./scripts/run-with-runtime.js claude start --live");
  process.exit(1);
}

const normalizedRuntime = normalizeRuntimeId(runtime);
if (normalizedRuntime !== "codex" && normalizedRuntime !== "claudecode") {
  console.error(`Unsupported runtime: ${runtime}`);
  process.exit(1);
}

const child = spawn(process.execPath, [path.join(".", "bin", "cyberboss.js"), ...cyberbossArgs], {
  cwd: path.resolve(__dirname, ".."),
  env: {
    ...process.env,
    POMO_RUNTIME: normalizedRuntime,
  },
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});

child.on("error", (error) => {
  console.error(error.message || String(error));
  process.exit(1);
});

function normalizeRuntimeId(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "claude" ? "claudecode" : normalized;
}
