# Pomo architecture

## Current request and timer flow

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

The single-block path uses [PlanMoveChat](../src/core/plan-move-chat.js) and calls the same [Time Manager service](../src/services/time-manager-service.js) that backs MCP and HTTP. Its write checks the plan revision, overlap with planned and fixed blocks, and the message ID. The reply comes from a durable receipt. The general path uses the [runtime adapters](../src/adapters/runtime/) and the [stdio MCP server](../src/tools/mcp-stdio-server.js).

When a move would overlap, Pomo keeps the current time and reports the conflicting block and range. For example, moving a 25-minute task to 10:10 overlaps a 10:00–10:30 commitment. The response reports the overlap and ends the operation. Replaying the same message returns the stored decline even if another request subsequently removes the conflict.

## Scheduling transaction and reply

```mermaid
sequenceDiagram
    participant C as Channel
    participant B as Dedicated move bridge
    participant M as Model
    participant S as Time Manager / SQLite
    C->>B: Request + delivery identity
    B->>S: Load receipt or read plan and revision
    alt Receipt already stored
        S-->>B: Original result
    else Fresh request
        S-->>B: Candidate blocks and revision
        B->>M: Identify the requested block
        M-->>B: Structured block selection
        B->>S: Atomic move against read revision
        alt Overlap
            S-->>B: Durable decline with conflicting time range
        else Valid move
            S-->>B: Verified saved range or unchanged receipt
        end
    end
    B-->>C: Terminal reply
```

## Authorized context

```mermaid
flowchart LR
    GC["Google Calendar connector · requested time window"] -->|Timed events| Sync["calendar.sync · deduplicate by source event ID"]
    Sync --> Fixed["SQLite fixed commitments"]
    Fixed --> Context["Agent planning context"]
    Tasks["Open tasks, estimates and recorded focus"] --> Context
    Health["Authorized Google Health v4"] -->|Read-only metrics| SyncHealth["Scheduler · freshness check and local upsert"]
    SyncHealth --> Summary["health_log · dated summary"]
    Summary -.->|Explicitly opted in| Context
    Email["Optional email connector"] -.->|Relevant deadline or commitment| Context
```

The candidate can import calendar events returned by a configured connector. It does not bundle a Gmail adapter. With Google Health enabled and authorized, the scheduler can refresh recent activity and sleep via Google Health v4 and upsert dated rows in `health_log`. The planner’s energy/recovery overview and `health.read` consume local state. A user can provide a subjective check-in when useful. The runtime can already use imported metrics without asking the user to repeat them. The one-block move path needs only the current schedule and performs no health read. The demo exercises a synthetic authorized provider. Review which health fields a configured external runtime receives before enabling it. The local planner snapshot can include dated recovery aggregates.

## Standalone entry point

```mermaid
flowchart LR
    Input["Local adapter · JSON Lines"] --> Host["StandaloneHost · validation, routing, terminal result"]
    Host -->|Read| TM["TimeManagerService"]
    Host -->|Move| Move["PlanMoveChat"]
    Move -->|Structured intent| Model["Loopback inference endpoint"]
    Move --> TM
    TM <--> SQL[("SQLite · plan revisions and receipts")]
    Host --> Output["Versioned reply · request ID, status, elapsedMs"]
```

[The standalone executable](../bin/pomo-standalone.js) can run independently of the general agent process. The pilot handles timer and plan reads, single-block moves and explicit shutdown. Delivery IDs are scoped by client ID. A duplicate move returns the stored result without a second write.

## Independent host design

A standalone Pomo host can own chat/session routing, the tool loop and the user-facing receipts. A Telegram client can speak the official Bot API; a direct model adapter can use the provider’s native API; and the host can call Pomo’s existing tool server through MCP. The official MCP SDK can replace the hand-written protocol handling independently. MCP standardizes tool discovery and calls. The host still owns session state, permission checks, routing, stopping and result delivery.

Keep Pomo’s scheduling services, SQLite schema, HTTP dashboard and Rail timer client behind those boundaries. The candidate already uses an independent bounded model turn for single-block moves. General conversation, attachments, scheduled jobs and multiple channel bindings still use the inherited host. Migrate those only when the standalone path has matching coverage for the features it takes over.

[Telegram Bot API](https://core.telegram.org/bots/api) · [MCP architecture](https://modelcontextprotocol.io/docs/learn/architecture) · [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling)

## Code map

| Subsystem | Entry point | Responsibility |
| --- | --- | --- |
| Channel adapters | [`src/adapters/channel/`](../src/adapters/channel/) | Inbound normalization and outbound Telegram, Weixin, or local delivery |
| Agent host | [`src/core/app.js`](../src/core/app.js) | Per-workspace session routing, busy-turn gating, approvals, event routing and retryable replies |
| Model runtimes | [`src/adapters/runtime/`](../src/adapters/runtime/) | Codex app-server or Claude Code process lifecycle and event translation |
| MCP | [`mcp-stdio-server.js`](../src/tools/mcp-stdio-server.js), [`tool-host.js`](../src/tools/tool-host.js) | JSON-RPC over stdio, tool discovery, schema validation and operation dispatch |
| Planning | [`planning-service.js`](../src/services/planning-service.js) | Bounded planning context, schedule validation and verified plan application |
| Persistence | [`time-manager-service.js`](../src/services/time-manager-service.js) | SQLite transactions, plan revisions, task links, fixed blocks, focus sessions and move receipts |
| Local clients | [`time-manager-server.js`](../src/app/time-manager-server.js), [`apps/`](../apps/) | Browser dashboard, local timer API, macOS status item and Rail route playback |
| Evaluation | [`evals/`](../evals/) | Isolated SQLite fixtures, tool traces, model usage, latency, user-visible accuracy and stopping |

## Rail timer and audio

```mermaid
sequenceDiagram
    participant P as Pomo dashboard
    participant H as Local HTTP API
    participant S as SQLite timer
    participant R as Rail client
    P->>H: Start, pause or resume focus
    H->>S: Persist timer transition
    loop Poll while linked
        R->>H: GET /api/status
        H->>S: Read active session and elapsed time
        H-->>R: State, elapsed seconds, session ID
        R->>R: Update route distance and running audio
    end
```

The route client uses the focus timer to drive distance. Optional map rendering and audio are client-side. A keyless route view still exposes train state, distance and elapsed time.

## Durable plan review

```mermaid
sequenceDiagram
    participant U as Client
    participant P as Standalone host
    participant M as Local model
    participant D as Time Manager / SQLite
    U->>P: propose_plan with to-do list and planning window
    P->>D: Read saved plan, tasks and fixed commitments
    D-->>P: Plan revision, fixed mirror and optional aggregate context
    P->>M: Prioritize eligible tasks and suggest starts
    M-->>P: Task IDs and preferred times
    P->>P: Place tasks within available slots and validate
    P->>D: Store proposal and reviewed snapshot identifiers
    P-->>U: Proposal with blocks, parking and unscheduled items
    Note over U,D: The host process can restart here
    U->>P: confirm_plan with proposal ID and same client identity
    P->>D: Compare plan revision, fixed commitments and task state
    alt Current state still matches
        D->>D: Apply schedule and store receipt in one transaction
        D-->>P: Verified receipt
    else Updated calendar or plan
        D-->>P: Stale receipt and overlap if found
    end
    P-->>U: Applied result or request for fresh review
```

Calendar checks use the current fixed-block mirror. Pending drafts persist separately from committed schedules. Neither draft generation nor process restart updates task estimates or creates reminders.

With historical context enabled, the local planning view compares logged focus with stored estimates for recent completed tasks. It keeps historical observations and personal energy check-ins distinct. The draft can allow more time for implicit estimates while displaying the saved estimate and the added planning buffer separately. Historical focus starts describe recorded behavior. They do not establish which hours are intrinsically productive.

## Scoped replanning

A window proposal is a scoped edit of an existing plan. The same durable proposal and confirmation transaction protects the boundary. The planner treats finished, in-progress, adjacent, and out-of-window blocks as protected and places only eligible existing blocks. Approval checks the window's current reservations again before committing the selected moves. The timer's own state and the Calendar mirror stay in their existing services.
