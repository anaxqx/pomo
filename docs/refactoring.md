# Pomo refactoring map

Pomo keeps its original scheduling semantics and UI. Refactors retain each behavior unless its replacement or retirement is explicit and tested. The [runtime flow](architecture.md) shows the existing interfaces. The [user guide](user-guide.md) describes their setup.

| Product behavior | Existing owner | Refactor boundary and verification |
| --- | --- | --- |
| Plan, Est., Actual and fixed commitments | Time Manager service, SQLite and dashboard | Keep the saved plan, forward estimate and recorded sessions distinct. Verify linked task IDs, fixed commitments, historical blocks and the original browser UI. |
| To-do list, parking and complete-day planning | PlanningService and Time Manager | Use a single validated apply path for tasks, deferrals, fixed commitments and plan blocks. Local preview waits for its explicit approval. An already-authorized planning request in the existing agent keeps its established behavior. |
| Restartable review and safe retries | Durable day proposals and move receipts | Keep the original plan revision, local calendar mirror and reviewed task state checks. Moves and day proposals use different approval scopes. Verify restart, conflict, stale state, and response after duplicate delivery. |
| Context and planning improvement | Calendar mirror, local health summary, energy check-ins, task and focus history | Derive bounded planning context from current records and preserve self-reported energy as the leading signal. Test memory on/off. Keep logged focus history and mutable task estimates distinct. |
| Timer, notification rules and desktop clients | Server timer, jobs and HTTP | Keep server-owned expiry, breaks, and notification policies. Verify start, pause, resume and expiry. Rail and the macOS menu bar consume timer status; desktop and chat notification paths retain their existing configuration. |
| Rail route, distance, audio and terrain | Rail client | Preserve the standalone and linked focus engines, schematic, terrain/map adapters, and sound. Check elapsed distance, pause/resume and credits with the actual client. |
| Conversation and lifecycle | Existing channel/runtime adapters and independent pilot | Share the same business services. Expand the independent host after equivalent support for sessions, permissions, jobs, attachment/inbound policies and outbound retries has been verified. |

## Where to simplify

1. Consolidate repeated provider HTTP setup, response parsing, contextual normalization, and plan mutations when their contracts match. Keep reviewed replacement and single-block moves distinct because their concurrency and approval rules differ.
2. Reuse the calendar mirror and health/energy aggregations. Keep temporary draft metadata, verified receipts and authoritative facts in their existing stores. Derive learning inputs from recorded tasks and focus instead of storing another task or chat history.
3. Replace a protocol adapter only after contract tests show the same tool discovery, schemas, error reporting and stdio lifecycle. The official MCP SDK is a concrete interoperability upgrade. The planner, timer and SQLite should stay behind the same service interfaces. [Official TypeScript client tutorial](https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-client)
4. Extend the existing evaluation trace before adding a second workflow runtime. Useful spans are intent/model request, validation or tool call, SQLite commit, and delivery outcome. Capture duration, token counts and outcome codes by default. Keep task titles, prompt text and private context outside default telemetry. [OpenTelemetry GenAI attributes](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/)

The portfolio evidence is a complete stateful system with compatibility tests and model evaluations. See the [move comparison](../evals/results/qwen3b-plan-move-chat-report.md) and [durable proposal evaluation](../evals/results/qwen3b-planning-proposal-report.md).

## Gates for moving more traffic to the independent host

The current standalone path covers timer reads, explicit moves and reviewed day proposals. Connect it to the same scheduling profile before comparing it to the dashboard. Keep the existing channel path available until candidate tests cover today/tomorrow calendar freshness, Goals and context access, scheduled jobs, notification delivery and the established delegated planning behavior.

Test a partial replan on days with a running timer, unfinished work with logged focus, completed blocks, and an unrelated future task. The reviewed replacement path currently keeps completed blocks and fixed commitments and shows the prior draft. A partial replan should require an explicit scope before it takes over from the existing agent.

For provider changes, [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling) and [Anthropic tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview) are model interfaces. The host owns permissions and executions. The present review flow already checkpoints the proposal in SQLite. Revisit a framework like [LangGraph interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts) when a genuinely multi-stage workflow needs separate resumable steps.
