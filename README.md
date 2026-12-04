# Pomo

Pomo is a local-first planning and focus agent. It combines conversational planning, transactional schedule edits, and a shared focus clock across the web dashboard, macOS menu bar, and Swiss Focus Rail.

[Architecture and protocol boundaries](docs/architecture.md) · [Refactor and parity map](docs/refactoring.md) · [User guide](docs/user-guide.md) · [Agent operating principles](SOUL.md) · [Move evaluation](evals/results/qwen3b-plan-move-chat-report.md) · [Durable proposal evaluation](evals/results/qwen3b-planning-proposal-report.md) · [Scoped replanning evaluation](evals/results/qwen3b-kobe-window-replan-report.md)

## Engineering highlights

- **Two execution paths.** General planning uses the Codex or Claude Code runtime with a stdio MCP server. A dedicated path for single-block moves uses one local model inference to identify the task, then commits through the Time Manager service and replies from the resulting receipt.
- **Transactional plan edits.** SQLite checks the expected plan revision and overlaps with planned and fixed blocks. Delivery IDs deduplicate successful moves and conflict declines. A repeated request replays the receipt.
- **Shared focus clock.** The dashboard, menu bar, and linked Rail client read timer state from the local HTTP server. Rail uses the saved elapsed focus time to drive route progress and follows pause and resume.
- **Runtime context and tools.** The host handles inbound normalization, workspace binding, turn gating, approval routing, and outbound retries. The MCP catalog supports tasks, planning, fixed commitments, timers, and optional authorized data sources.
- **State-based evaluation.** The comparison checks written SQLite rows and task links, reply accuracy, and terminal behavior. On five matched English and Chinese cases, the dedicated bridge reached 5/5 on all three measures with one model inference per turn. The fresh MCP-loop control reached 4/5 on state, 2/5 on replies, and 3/5 on stopping. These are local rescheduling results. [Method and traces](evals/results/qwen3b-plan-move-chat-report.md)

## Demo

[![Kobe’s schedule and Swiss Focus Rail](docs/pomo-demo.png)](docs/pomo-demo.mp4)

[Watch Kobe’s afternoon](docs/pomo-demo.mp4). Kobe is a real hamster with a fictional afternoon schedule. A late seed-cart delivery blocks the first reschedule, and Kobe reviews a fresh proposal before Pomo saves it. The demo follows the shared timer through 3D Swiss terrain, then shows the Pomodoro completion sound, a manual energy check-in, and the focus statistics.

## Run locally

With Node.js 22.13 or newer and Python 3 installed, run these commands in the repository root:

```sh
npm ci --ignore-scripts
python3 evals/check-mcp.py --seed-demo
npm start
```

Open [the local dashboard](http://127.0.0.1:4426). For the 3D train and optional map keys, see [Swiss Focus Rail setup](apps/swiss-focus-rail/README.md). The [user guide](docs/user-guide.md) covers model and channel setup for live use.

## Standalone host pilot

`node bin/pomo-standalone.js` starts the dedicated move path as an independent process. It accepts versioned JSON Lines requests for plan reads, timer status, natural-language moves, durable day and window proposals, confirmation and shutdown. A stable client ID and request ID identify a retried delivery. The pilot defaults to its own SQLite state. It can share the demo dashboard’s database when launched with `--demo`.

The pilot runs the guarded move service directly. The agent host for general planning and the separate stdio MCP server have their own entry points. See the [standalone usage and example](docs/user-guide.md#standalone-host-pilot).

## Runtime flow

```mermaid
flowchart TD
    User(["User"]) --> Chat["Telegram Bot API or Weixin"]
    Chat --> Channel["Channel adapter · normalize sender, text and message ID"]
    System["Scheduler · timer and review events"] --> Host
    Channel --> Host["Agent host · workspace binding and turn queue"]
    Host -->|Single-block move| Move["PlanMoveChat · deduplicate delivery, resolve date and read plan revision"]
    Host -->|General chat or planning| Runtime["Codex or Claude Code runtime"]
    Move -->|One structured intent request| Local["Local OpenAI-compatible model endpoint"]
    Local -->|Saved block selection| Move
    Runtime <-->|stdio MCP tools/list and tools/call| MCP["Pomo MCP server · schema-validated tools"]
    MCP --> Planner["PlanningService · snapshot and apply"]
    MCP --> Tools["Calendar import, health summary, tasks and timer"]
    Tools --> TM
    Planner --> TM["TimeManagerService · plans, fixed blocks, sessions and receipts"]
    Move --> Check{"Current revision and requested time valid?"}
    Check -->|Yes| TM
    Check -->|Conflict or stale state| Receipt["Reply with actual saved time or conflicting block"]
    TM -->|Verified write or no-op| Receipt
    Receipt --> Channel
    TM <--> DB[("SQLite")]
    HTTP["Local HTTP server · timer and plan routes"] <--> TM
    Browser["Pomo web UI"] <-->|Plan, Fixed, Actual| HTTP
    Rail["Swiss Focus Rail · route, distance and sound"] <-->|GET /api/status| HTTP
    Menu["macOS menu bar"] <-->|Timer state| HTTP
```

## Architecture and provenance

The channel adapter receives a message. Single-block rescheduling uses a dedicated bridge and a transactional Time Manager operation. General planning uses the configured Codex or Claude Code runtime and stdio MCP operations such as `plan.read` and `plan.apply`. The browser uses the HTTP API, backed by the same SQLite data as the MCP tools. Scheduled jobs own timer expiry and periodic work.

Pomo is a modified version of [WenXiaoWendy/cyberboss](https://github.com/WenXiaoWendy/cyberboss), prepared as a standalone source release on December 4, 2026. The upstream project provided the agent bridge, Weixin integration, model runtime adapters and MCP transport. The time-management system, Pomo web interface, Telegram integration, macOS timer and Swiss rail experience were developed on the fork. Pomo retains the [AGPL-3.0 license](LICENSE). Swiss rail data has separate source and attribution requirements.

## Verify the MCP path

```sh
python3 evals/check-mcp.py
```

This check starts the original stdio MCP entry point in a temporary copy with fictional state. It discovers the compact gateway, creates a task, writes the same plan twice, checks that an overlapping plan is rejected, and starts a second process to verify the saved plan and task association. It measures deterministic tool behavior. It also measures the serialized tools/list payload for both catalog modes. At the original benchmark baseline, the full catalog exposed 66 tools (32,563 UTF-8 JSON bytes) and the compact gateway exposed one (859 bytes). A model's choice of tool, billed tokens and latency require a separate model evaluation.

## Reproduce the paired model evaluation

The local runner sends the full or compact MCP catalog to a loopback chat-completions endpoint with tool calling. Each case starts with equivalent fictional SQLite records in a new directory, including newly allocated task IDs. The agent gets the same English scheduling instruction in both arms. Three scenarios repeat the user request in the same conversation. See the [case definitions and SQLite grader](evals/model_cases.py).

With a local model loaded under the ID `pomo-eval-qwen` on port 12437, run these commands from the candidate root. Use a fresh output path to collect another sample.

```sh
python3 evals/model_eval.py --model pomo-eval-qwen --base-url http://127.0.0.1:12437/v1 --max-steps 5 --max-tokens 512 --timeout 600 --output /tmp/pomo-rerun.jsonl
python3 evals/summarize_eval.py /tmp/pomo-rerun.jsonl
```

The eval isolates tool discovery and execution. The Codex/Claude bridge, runtime-specific skills, Telegram, and live accounts are outside the measured path.


