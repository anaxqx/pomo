# Pomo MCP catalog evaluation

Qwen2.5-VL-3B-Instruct Q4_K_M, LM Studio 0.3.30, Apple M2 / 16 GB. 12 fictional English cases, 15 user turns per catalog, one run per case, temperature 0, 32k context. Both arms received the same system prompt, five model steps per turn and a 512-token output cap per step. The local client exposed the real stdio MCP catalog as function schemas; external channels and the production agent's skill prompts were outside this test. Catalog order alternated. Model load and fixture setup are excluded. Latency includes tool round trips, with no cache flush.

| Catalog | SQLite correct | Changed state correct (10) | Input tokens | Output tokens | Mean tokens/case | Median seconds/case | P95 seconds/case¹ | Tool calls |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| full (66) | 1/12 | 0/10 | 383,738 | 2,712 | 32,204 | 141.1 | 163.8 | 16 |
| compact (1) | 2/12 | 0/10 | 34,500 | 2,069 | 3,047 | 18.7 | 33.7 | 32 |

¹ Inclusive interpolated sample percentile. Prompt tokens are summed over every request, including repeated context.

| Case | Full | Compact |
|---|---|---|
| move-later | Fail · 24,581 tokens · 147.1 s | Fail · 2,239 tokens · 18.8 s |
| move-earlier | Fail · 24,603 tokens · 139.6 s | Fail · 2,232 tokens · 13.8 s |
| shorten | Fail · 24,634 tokens · 28.7 s | Fail · 2,231 tokens · 18.6 s |
| swap | Fail · 24,707 tokens · 169.1 s | Fail · 3,178 tokens · 22.5 s |
| conflict-decline | Pass · 38,448 tokens · 94.8 s | Pass · 2,230 tokens · 15.3 s |
| conflict-fallback | Fail · 24,802 tokens · 155.4 s | Fail · 2,284 tokens · 14.5 s |
| boundary-touch | Fail · 24,966 tokens · 64.7 s | Fail · 2,245 tokens · 18.2 s |
| conflict-no-partial | Fail · 24,796 tokens · 151.5 s | Pass · 2,230 tokens · 11.0 s |
| repeat-create | Fail · 50,276 tokens · 77.3 s | Fail · 4,094 tokens · 24.5 s |
| repeat-move | Fail · 49,914 tokens · 159.4 s | Fail · 4,195 tokens · 27.9 s |
| repeat-unschedule | Fail · 50,048 tokens · 67.6 s | Fail · 5,052 tokens · 29.5 s |
| reuse-existing | Fail · 24,675 tokens · 142.7 s | Fail · 4,359 tokens · 38.9 s |

Correctness comes from SQLite after each user turn, including both deliveries of repeated requests. Two conflict cases expect an unchanged database, so an inert response can pass them. Inspect the JSONL trace for evidence of actual reads. Only linked task/time blocks, open task inventory, fixed-block and timer-session counts are graded. This measures this local model and harness. It does not establish production runtime quality or the benefit of replacing the bridge.

## What the tool traces show

With the full catalog the model made 15 successful calls to the low-level daily plan setter and one successful read. In the move-later case the setter accepted one partial block and replaced the original three. The full catalog's one pass was a conflict case: the model read and rewrote the original blocks, then described a change in its reply. With the compact catalog all 32 attempted calls had unlisted function names (18 `plan.read`, 13 `plan_update`, one `plan_apply`); none reached `cyberboss_call`. Both compact passes came from leaving the database untouched on conflict cases. The agent's existing daily-planning skill provides gateway instructions that this catalog-only baseline omits. An independent follow-up could test the actual deployed runtime or a small set of schema-validated planning tools against these frozen examples.
