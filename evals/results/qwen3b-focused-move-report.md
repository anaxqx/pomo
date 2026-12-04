# Does the small local model move a plan block correctly?

This follow-up uses the earlier Qwen2.5-VL-3B-Instruct Q4_K_M local model, 32,768-token context, temperature zero, the original system prompt, five model steps per turn, and a 512-token cap per model response. The first four cases and the SQLite grader come from the original paired experiment. The second delivery in the repeat case uses the same conversation and database. The additional Chinese request tests a new phrasing separately.

The client reads the real candidate MCP catalog and passes exactly the two original function schemas for `cyberboss_planning_snapshot` and the new `cyberboss_move_plan_block` to the model. Every accepted tool call goes back to the stdio server. The new move operation takes an exact existing task/block title and a start time, preserves duration and other blocks, and can reject overlaps. This tests the combination of a smaller client-facing catalog and a new domain operation. It does not separate the effects of these changes, exercise Telegram or measure the deployed agent bridge.

Each run uses its own seeded SQLite database and UTC date 2099-07-21. Input and output counts are model-server totals over all inference requests; elapsed time includes model and tool round trips, excluding startup, fixture preparation and post-turn grading. On unchanged-state cases, inspect the actual tool call and reply before interpreting a passing state grade as conflict reasoning.

To reproduce with the same model already loaded under `pomo-eval-qwen` at loopback port 12437, start with a fresh output file:

```sh
python3 evals/focused_move_eval.py --output /tmp/pomo-focused.jsonl \
  --proof-dir /tmp/pomo-focused-proof \
  --cases move-later move-earlier repeat-move conflict-decline move-later-zh
```

The journal stores the fictional user messages, actual tool arguments and replies, unedited final text returned by the model (up to the first 1,500 characters), graded after-turn schedules and initial schedules. The optional proof directory contains independent SQLite backups suitable for a replay.

## Four matched cases

| Model-facing tools | Correct state, all four | Correct state, three requiring writes | Input / output tokens, four cases | Median seconds/case |
|---|---:|---:|---:|---:|
| Original full catalog (66) | 1/4 | 0/3 | 136,695 / 851 | 143.3 |
| Original compact gateway (1) | 1/4 | 0/3 | 10,264 / 632 | 17.0 |
| Snapshot + transactionally guarded move (2) | 4/4 | 3/3 | 15,149 / 872 | 33.4 |

The earlier rows are from the unchanged paired trace restricted to these same four case IDs. The focused runs were later and did not control cache or other local computer load. This is a small selected evaluation of rescheduling. It does not establish general planning accuracy or end-to-end production latency.

| Focused case | SQLite | Prompt / completion tokens | Seconds | What the model and service did |
|---|---|---:|---:|---|
| move-later | Correct | 1,760 / 120 | 21.265 | Direct move advanced the labels task to 14:00–14:25 and preserved both other tasks. The model reported the result correctly. |
| move-earlier | Correct | 4,591 / 150 | 31.816 | The model read the date, then moved the audio guide to 08:00–08:30 and reported the change. |
| repeat-move (two turns) | Correct twice | 4,152 / 228 | 35.004 | The first move returned changed=true. The identical second call returned changed=false; the model described the prior move and avoided another write. |
| conflict-decline | Correct | 4,646 / 374 | 61.233 | The model read the date and attempted a conflicting move. The service rejected it. The model correctly mentioned the overlap, then reported invented evening hours for all three unchanged morning blocks. |

Manual inspection found **three of four** cases with both the correct stored state and a factually consistent final response. This counts a case only if all its turns qualify. The conflict exposes a gap between service correctness and user-facing claims. The trace retains the incorrect response.

[Focused trace](qwen3b-focused-move.jsonl) · [Original paired trace](qwen3b-paired.jsonl)

## Additional Chinese request

The user asked “2099-07-21 的安排，下午两点再校对展签吧，上午其他安排照旧。” The model read the plan, matched the Chinese paraphrase to the existing English task and correctly moved it to 14:00. It called the same move three more times, each returning changed=false. It exhausted the five-step cap before sending a final response. State passed; conversational completion failed. The run used 9,310 prompt tokens, 330 completion tokens and 63.622 seconds. This case is separate from the four matched cases above.
