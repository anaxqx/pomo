# Pomo user guide

## Run the candidate locally

Use Node.js 22.13 or newer. From the root directory run:

```sh
npm ci --ignore-scripts
python3 evals/check-mcp.py --seed-demo
npm start
```

Open [the local Pomo dashboard](http://127.0.0.1:4426). The demo uses candidate-owned state under `.state/demo/`. Demo mode runs the local time manager. Live channel and model authentication are separate.

The root server serves the Swiss Focus Rail build from `apps/swiss-focus-rail/dist/`. To build Rail, run:

```sh
npm --prefix apps/swiss-focus-rail ci
npm --prefix apps/swiss-focus-rail run build
```

For a Swiss route, select **Swiss aerial**, turn on **3D**, and select **Follow train**. This optional view loads swisstopo imagery and public elevation over the network. The schematic works offline. To use MapTiler styles, add your browser-authorized key as
`VITE_MAPTILER_KEY=YOUR_BROWSER_KEY` in `apps/swiss-focus-rail/.env.local`.
Rebuild with `npm run build:rail`, choose **Outdoor** or **Topo**, then enable **3D** and **Follow train**.
Vite embeds browser keys in the compiled bundle. Use a key restricted to the browser origins you authorize.

## Pomodoro and reminders

Choose **Pomo** in the timer. A Pomodoro counts down and the time manager records the finished focus session. With automatic breaks enabled, it advances to a short or long break. An open dashboard plays its local alarm when it completes the transition. Browser audio permission can depend on a prior click. Scheduled chat reminders use a configured live channel.

The public Rail build starts with an illustrative Zürich HB → Chur route and an offline schematic. See [Rail setup](../apps/swiss-focus-rail/README.md) to configure an optional map provider.

## How a request becomes a plan

See the [technical architecture and protocol flowcharts](architecture.md) for the agent host, dedicated move path, connectors, MCP and timer clients.

```mermaid
flowchart TD
    U["User shares a to-do list, asks for a plan, or requests a move"] --> I{"Which operation did the user request?"}
    I -->|Plan the day| C["Read tasks, estimates, fixed commitments, actual time and available energy context"]
    CAL["Optional Google Calendar connector"] -->|Mirror timed events| F["Fixed commitments"]
    F --> C
    OPT["Optional authorized email or health context"] -.-> C
    C --> P["Propose time blocks around commitments"]
    P --> A{"User asks to save or accepts the plan"}
    I -->|Move one existing block| M["Resolve task and requested start time"]
    M --> V["Validate plan or move against existing commitments"]
    A --> V
    V -->|Conflict| R["Report the conflict and preserve the saved schedule"]
    V -->|Valid| S["Save and verify via Time Manager"]
    S --> DB[("SQLite")]
    S --> T["Reply using the saved result"]
    DB --> W["Web dashboard shows Plan, Fixed and Actual"]
    W -->|Timer status| X["Rail and macOS timer"]
```

## Inputs and current coverage

| Input | How Pomo uses it |
| --- | --- |
| To-do list and estimates | The planning service reads open tasks and estimates. The conversational runtime can propose blocks from a list the user supplies. The planning tools can save tasks and blocks together. |
| Google Calendar | A configured runtime connector reads the requested calendar window. The `calendar.sync` tool mirrors supplied timed events as fixed blocks using their external IDs. |
| Email | An optional capability of a separately configured runtime. The standalone app ships without an email adapter. A user can also supply a relevant deadline or commitment in the conversation. |
| Health and energy | The default local workflow uses subjective energy check-ins and recorded focus. Authorized Google Health is an experimental opt-in. The scheduler can refresh recent metrics and the agent can read the dated local summary during planning. The public walkthrough uses fictional values. Keep health-derived suggestions tentative and use only relevant signals. |
| Timer | Recorded focus sessions populate Actual. Estimates and scheduled blocks provide the comparison for long or interrupted work. |

The public demo uses a fictional schedule and illustrates planning with sample inputs. The single-block reschedule is backed by a real local model run and verified SQLite result. Calendar, email and health account connectivity depend on the selected runtime and user authorization.

## Optional live configuration

Use a dedicated Telegram bot, an allowed test user, and a dedicated model profile. The candidate reads live settings from `.state/live/config.env` or explicit `POMO_` environment variables. For MCP messaging, put `POMO_TELEGRAM_BOT_TOKEN` and `POMO_ALLOWED_USER_IDS` in the candidate file and set its permissions to 0600. The model process uses a scrubbed environment and its MCP subprocess reads that file independently. For the Claude Code path also supply `POMO_CLAUDE_API_KEY` and run `npm run start:claude`. For the Codex path authenticate its dedicated `.state/live/codex` profile and run `npm run start:codex`. Live mode uses a separate database from the offline dashboard. The automated checks use fictional inputs and do not authenticate with either provider.

## Move one scheduled task

In a live Telegram or Weixin chat, you can ask Pomo to move one existing task block in English or Chinese. Set `POMO_PLAN_MOVE_ENDPOINT` to a local OpenAI-compatible `http://127.0.0.1:<port>/v1/chat/completions` endpoint and `POMO_PLAN_MOVE_MODEL` to the model ID served there. The defaults are `http://127.0.0.1:12437/v1/chat/completions` and `pomo-eval-qwen`. Start the normal live channel as described above. The candidate uses the task blocks from its own live database and replies from the saved result. Other chat requests continue through the configured Codex or Claude runtime.

Give a task name and exact local start time, such as “Move ‘Review slides’ to 14:00” or “把检查幻灯片挪到下午两点”. The date defaults to today in Pomo’s time zone. You can also say “tomorrow” or supply a date in `YYYY-MM-DD`. The move preserves the duration and the rest of the plan. If Pomo identifies a conflict, the reply includes the existing time, requested time and conflicting block. Multi-edit and conditional alternatives require separate planning.

The candidate supports a scoped move through `plan.move` on the compact gateway, or through the typed `cyberboss_move_plan_block` MCP function. Supply a date, existing block title, and the new local start time in HH:MM. The service checks overlaps, keeps the task link and duration, and reads back the saved result. Repeating the same move returns the previously saved time. For an intentional whole-day replacement through the low-level MCP setter, read the current revision first and supply it as `expectedRevision` with the entire set of valid blocks.

For a model turn dedicated to moving tasks, start the candidate stdio server with `node bin/cyberboss.js tool-mcp-server --planning-catalog`, or explicitly enable `POMO_TOOL_PLANNING_CATALOG=true` in a dedicated live configuration. This mode limits the session to reading plans and moving existing blocks. General-purpose sessions retain the usual catalog. See the [verified chat comparison and curator demo](../evals/results/qwen3b-plan-move-chat-report.md), the [earlier focused MCP evaluation](../evals/results/qwen3b-focused-move-report.md) and the [baseline comparison](../evals/results/qwen3b-report.md).


## Standalone host pilot

Run this from the repository root to query the independent process and shut it down.

```sh
printf '%s\n' '{"id":"timer-1","type":"status"}' '{"id":"end-1","type":"shutdown"}' |
  node bin/pomo-standalone.js --client-id terminal
```

Use `--demo` to read and update the dashboard’s demo state. The dashboard can run in another process. For example, after seeding demo tasks, send one line such as `{"id":"move-1","type":"message","text":"Move Review slides to 14:00"}` using an exact or recognizable existing task title. Move requests use the configured loopback model. Set `POMO_PLAN_MOVE_ENDPOINT` and `POMO_PLAN_MOVE_MODEL` as above. The response includes a matching request ID, result status, elapsed time and the move receipt when available.

### Review a full day and confirm it later

Start the standalone host with a stable `--client-id`. Send the to-do items as a list of titles or objects with estimates. You can give the model scheduling preferences in `text`.

```json
{"id":"draft-1","type":"propose_plan","todos":[{"title":"Proof the exhibit labels","estimatedMinutes":25},"Draft opening recap"],"dayStart":"09:00","dayEnd":"17:00","includeMemory":true,"includeRecovery":false}
```

The review includes existing fixed commitments, proposed blocks, and work that stays unscheduled or parked. A parked item can include a `deferUntil` date. Review the returned proposal ID. Start a new host process with the same client ID if needed, then send:

```json
{"id":"apply-1","type":"confirm_plan","proposalId":"<proposal ID from draft-1>"}
```

If a fixed commitment or the underlying plan changes before confirmation, the host stops the write and identifies the changed state. Request a fresh proposal at that point. Calendar events are the current local mirror. Import or sync changes before approving in the standalone host. `includeMemory` and `includeRecovery` send only their local planning projections to the loopback model.

### Rearrange only the afternoon

Use a window proposal to move existing scheduled work within a named time range. Pick the date and the ends of the window. Add `todos` with the titles if you only want to move a subset of tasks.

```json
{"id":"afternoon-1","type":"propose_plan","scope":"window","dayStart":"13:00","dayEnd":"18:00","text":"Give the seed sorting an early slot, and keep the rest of Kobe's day intact."}
```

Review the proposed moves and protected blocks, then confirm the proposal with the same `confirm_plan` command. The planner keeps work already done, the running timer, overlapping protected blocks, and calendar commitments. A calendar change or a newly running timer may invalidate a proposal between review and confirmation. Review a fresh proposal if the host reports stale state.
