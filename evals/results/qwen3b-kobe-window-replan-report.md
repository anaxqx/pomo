# Kobe’s afternoon replan

The scenario stars a hamster named Kobe. The evaluated day, calendar entries, tasks and timer sessions are fictional records in an isolated Pomo database. The local Qwen model drafted changes through the standalone window-replan interface. The application validated the selected blocks and saved the reviewed result after explicit approval.

## Real model and late calendar change

At 12:10 UTC on December 4, 2026, Kobe asked Pomo to replan only snack packing and tunnel inspection in the 12:00–17:00 window. The other blocks stay where they are.

| Block | Before | First draft | Approved |
| --- | --- | --- | --- |
| Sort the sunflower seeds, completed | 08:45–09:10 | 08:45–09:10 | 08:45–09:10 |
| Tune the squeaky wheel, running | 12:00–12:35 | 12:00–12:35 | 12:00–12:35 |
| Pack snacks for the burrow | 13:35–13:55 | 12:35–12:55 | 12:55–13:15 |
| Inspect the cardboard tunnel | 13:00–13:25 | 13:00–13:25 | 13:15–13:40 |
| Count the nesting scraps | 14:20–14:40 | 14:20–14:40 | 14:20–14:40 |
| Burrow council, fixed | 15:00–15:25 | 15:00–15:25 | 15:00–15:25 |
| Water bottle refill, fixed | 16:30–16:45 | 16:30–16:45 | 16:30–16:45 |
| Evening wheel club, outside the window | 18:10–18:30 | 18:10–18:30 | 18:10–18:30 |

Both drafts named the active wheel timer and preserved its interval. The first model request bounded the planning floor to the current time and supplied 12:35 as the first available start after the running timer. No full calendar titles were sent to the model.

A separate calendar fixture operation added “The seed cart arrives” at 12:35–12:55 after the first draft. Confirming the old draft returned `fixed_conflict` with the exact task, event and ranges. SQLite stayed at revision 1. Reviewing the new proposal still left revision 1 in place. Explicit approval saved revision 2 and retained the seed cart event at 12:35–12:55.

The confirmed draft preserved the selected tasks’ durations, block identities and task links. SQLite records for the completed morning session, running wheel session, unselected tasks, fixed commitments and next day matched the prior state. Repeating both confirmation IDs returned the original terminal receipts without changing those records.

The two draft turns took 11.970 and 10.699 seconds and used 810 prompt tokens and 98 completion tokens in total. The first draft used one system-placed slot when Qwen supplied a task with no start time. The second used two system-placed slots because the supplied start overlapped the newly reserved work. The stale confirmation took 0.013 seconds and the fresh approval took 0.007 seconds. Confirmation and receipt replay used zero model requests.

A fresh run against the completed source reproduced the same first draft, conflict and approved intervals. Its two draft turns took 8.193 and 6.664 seconds. The trace records source hashes for the standalone handler and window-planning implementation. [Confirmatory trace](qwen3b-kobe-window-replan-confirmatory.jsonl)

[Recorded request, replies and SQLite trace](qwen3b-kobe-window-replan.jsonl) · [Scene-ready evidence](kobe-window-showcase.json)

## A new timer after the draft

The separate real-model run introduced a new SQLite timer for “Count the nesting scraps” at 12:10–13:15 after the draft. Its interval overlapped the first draft’s 12:35–12:55 snack packing block. The stale receipt named the running timer, task and exact ranges. Pomo left the saved schedule at revision 1. The fresh draft scheduled snacks at 13:15–13:35 and the tunnel at 13:35–14:00. Approval advanced the plan to revision 2, and the new actual timer record stayed intact. The two draft turns took 6.150 and 6.754 seconds and used 805 prompt and 98 completion tokens. [Real-model timer trace](qwen3b-kobe-window-timer.jsonl)

The deterministic protocol fixture independently covered the same guard with different slots. A new 12:10–13:20 timer overlapped the draft’s 12:35–13:00 tunnel block. The blocked confirmation preserved revision 1, and the fresh draft started at 13:20 before explicit approval. [Deterministic timer trace](kobe-window-timer-fixture.jsonl)

## Reproduce

The real run used a loopback LM Studio model configured as `pomo-eval-qwen`, Qwen2.5-VL-3B-Instruct Q4_K_M. A preloaded fixture clock reads 12:10 UTC and actual timers stay in their stored state. Calendar rows are inserted via the real mirroring service with fabricated inputs. The environment has no real calendar, health, or chat connection. Both paths use the standalone line-delimited protocol and fresh temporary SQLite profiles.

```sh
python3 evals/kobe_window_replan_eval.py \
  --output /tmp/kobe-real.jsonl --proof-dir /tmp/kobe-proof

python3 evals/kobe_window_replan_eval.py \
  --injection timer --output /tmp/kobe-timer-real.jsonl

python3 evals/kobe_window_replan_eval.py \
  --fixture-model --injection timer --output /tmp/kobe-timer-fixture.jsonl
```
