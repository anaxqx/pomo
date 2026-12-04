# Verified plan moves with the local model

The candidate saved the correct SQLite state and gave a factual reply on every turn of the four frozen English cases and the separate Chinese case. In the English cases it used five inference requests across five user turns and 1,955 prompt tokens, versus eleven requests and 13,636 prompt tokens in a fresh run of the earlier two-tool harness. The conflict reply identified the actual overlapping block and the verified repeat kept the existing plan revision.

## Four frozen English cases

| Path | SQLite state | SQLite and factual reply | Terminal workflow | Inferences | Reads / move attempts | Prompt / completion tokens | Median seconds per case |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Historical focused MCP harness | 4/4 | 3/4 | 4/4 | 12 | 2 / 5 | 15,149 / 872 | 33.410 |
| Fresh focused MCP control | 4/4 | 2/4 | 3/4 | 11 | 2 / 4 | 13,636 / 731 | 34.771 |
| Candidate inbound chat handler | 4/4 | 4/4 | 4/4 | 5 | 5 / 5 | 1,955 / 94 | 8.128 |

| Candidate case | SQLite revision | Chat outcome | Inferences | Prompt / completion tokens | Seconds |
| --- | --- | --- | ---: | ---: | ---: |
| Move later | 1 → 2 | Labels moved to 14:00–14:25. | 1 | 388 / 19 | 8.957 |
| Move earlier | 1 → 2 | Audio guide moved to 08:00–08:30. | 1 | 388 / 18 | 5.390 |
| Repeat move | 1 → 2 → 2 | First reply confirmed the move. Second confirmed the same saved block with no fresh plan revision. | 2 | 776 / 38 | 17.469 |
| Decline conflict | 1 → 1 | Labels remained at 09:00–09:25. The requested 10:10–10:35 range overlapped the audio guide at 10:00–10:30. | 1 | 403 / 19 | 7.299 |

The historical conflict attempt was rejected by the service, then the model invented evening hours for the unchanged morning blocks. A separate historical conflict rerun showed the correct morning times but called 10:10 free after a snapshot alone. That rerun used two inferences, 2,677 prompt tokens, 183 completion tokens and 44.165 seconds. In the fresh control, the conflict likewise ended after a snapshot and an incorrect claim that the move was safe. Its move-later reply incorrectly called the preserved 25-minute block eight minutes. [Historical conflict rerun](qwen3b-conflict-clock-receipt.jsonl) · [Fresh control](qwen3b-focused-move-control.jsonl)

## Held-out Chinese phrasing

| Path | Correct SQLite | Factual reply | Terminal workflow | Inferences | Reads / move attempts | Prompt / completion tokens | Seconds |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| Historical focused MCP harness | Yes | No | No | 5 | 1 / 4 | 9,310 / 330 | 63.622 |
| Fresh focused MCP control | No | No | No | 2 | 1 / 0 | 2,609 / 57 | 14.180 |
| Candidate inbound chat handler | Yes | Yes | Yes | 1 | 1 / 1 | 369 / 22 | 3.568 |

The candidate matched the Chinese phrasing for proofreading exhibit labels to the English task title in the fixture. It moved the block to 14:00–14:25 and replied in Chinese. The historical harness moved the block, called the same move three more times and exhausted its step cap without replying. The fresh control restated the requested change without saving it. [Historical trace](qwen3b-focused-move.jsonl) · [Fresh control](qwen3b-focused-move-control.jsonl) · [Candidate trace](qwen3b-plan-move-chat.jsonl)

## Alex’s opening day

At 08:55 on Thursday, December 3, 2026, art museum curator Alex gets an early delivery and asks, “The art crate is here early. Move label proofreading to 2 pm so I can meet the crew now. Keep the preview where it is.” Pomo replies, “Moved ‘Proof the exhibit labels’ to 2026-12-03 14:00–14:25.” The service returned a verified move receipt, and the SQLite revision advanced from 1 to 2. This separate fictional run used one model request, 425 prompt tokens and 18 completion tokens in 2.253 seconds.

| Planned block | Before | After |
| --- | --- | --- |
| Proof the exhibit labels | 09:00–09:25 | 14:00–14:25 |
| Meet the exhibition installers | 10:00–10:45 | 10:00–10:45 |
| Check gallery lighting | 11:00–11:30 | 11:00–11:30 |
| Lunch | 12:00–12:45 | 12:00–12:45 |
| Host the opening-day preview | 15:00–15:30 | 15:00–15:30 |

[Alex’s complete request and receipt](qwen3b-alex-thursday.jsonl)

## How the comparison was run

The two focused arms use the same Python evaluation client and two function schemas from the stdio MCP server. The client drives the model’s tool-call loop with a five-request cap per user turn. The fresh control reran that harness against a per-case copy of the contemporaneous candidate MCP source, using the same schema fingerprint recorded by the historical harness. The candidate comparison exercises `CyberbossApp.handleIncomingMessage` through a synthetic chat channel, with its usual preparation, routing, real local model request and Time Manager transaction. Its channel captures replies for grading. The earlier paths measure a standalone model and MCP client, and the candidate path measures the normal app handler with synthetic ingress and egress.

The frozen comparison paths share the fictional task fixture, exact user turns, UTC plan date 2099-07-21, and local Qwen2.5-VL-3B-Instruct Q4_K_M model in LM Studio with 32,768-token context, temperature zero and a 512-token output cap per inference. Neither model request specifies a sampling seed. Fixture titles, task links and times match across paths. The service generates fresh IDs and timestamps for the independent SQLite databases. The two paths use different model prompts. The candidate gives the model a compact plan and asks it to identify intent and block. App code applies the single explicit destination from the request and renders the persisted result.

The SQLite grade verifies the schedule and task links after each user turn. The candidate also checks plan revisions, original task rows, non-time block fields and unrelated blocks. Each reply is graded for the expected outcome and any incorrect timing or conflict claims. A terminal workflow requires a completed reply after the first definitive result with no additional tool calls. An accurate conflict decline can also be established by a read alone in the focused harness. Candidate bounds also require one model inference, at most one guarded move attempt and one terminal reply per evaluated turn. The repeat case counts as one case with two user turns and reuses the same database.

Timing includes the local inference requests and app or MCP round trips. It excludes startup, seeding and post-turn evidence collection. The samples ran sequentially without controlling model caches or computer load. The initial candidate development run revealed that the model could select a block’s old clock instead of the explicit destination, so the implementation was updated and the same frozen cases rerun. These small samples measure this rescheduling task and do not estimate general planning accuracy or chat-network latency.

To rerun with the model loaded under `pomo-eval-qwen` on loopback port 12437, use fresh output paths from the candidate root.

```sh
python3 evals/focused_move_eval.py \
  --output /tmp/pomo-fresh-control.jsonl \
  --cases move-later move-earlier repeat-move conflict-decline move-later-zh

python3 evals/plan_move_chat_eval.py \
  --output /tmp/pomo-candidate.jsonl --proof-dir /tmp/pomo-candidate-proof

python3 evals/summarize_plan_move_chat.py \
  --control /tmp/pomo-fresh-control.jsonl --candidate /tmp/pomo-candidate.jsonl

python3 evals/plan_move_chat_eval.py \
  --cases alex-thursday --output /tmp/pomo-alex.jsonl --proof-dir /tmp/pomo-alex-proof
```
