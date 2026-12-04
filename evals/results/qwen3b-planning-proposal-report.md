# Durable planning proposals with a local Qwen model

The standalone planner produced a complete three-task draft, reopened the same draft after a forced process exit, and saved it only after explicit confirmation. It rejected outdated drafts when either the calendar or the saved plan changed. In both stale cases, the user could review a fresh draft and approve it. Repeated confirmation returned the stored receipt without another plan write or model call.

## Existing planning workflow

Cyberboss already exposed `plan.read` and `plan.apply`. Its original planning skill instructed the agent to read the existing plan, tasks, recovery and commitments, keep unsolicited proposals provisional, and use the write tool after authorization. The new comparison tests the standalone proposal ID, persisted review, explicit approval and repeatable receipt through process restarts.

## Real-model proposal and approval cases

| Case | Verified result | Draft turns, seconds | Model prompt / completion tokens |
| --- | --- | ---: | ---: |
| Restart and approve | One pending draft survived SIGKILL. A different standalone client could neither see nor approve it. The original client approved three linked blocks at revision 2. Identical and new confirmation request IDs returned the same receipt. | 11.024 | 350 / 99 |
| Late calendar event | The old draft's 09:00–09:30 proofreading block conflicted with the new fixed 09:00–09:30 commitment. The stale receipt named both times and the event. Revision 1 was preserved. The approved revision 2 moved proofreading to 09:30–10:00. | 9.657 + 10.501 | 700 / 198 |
| Independent plan edit | A separate save advanced the plan to revision 2. Confirmation of the old draft returned `plan_changed` and made no schedule write. A fresh draft saved the three reviewed tasks at revision 3. | 9.980 + 8.983 | 700 / 198 |

The fresh drafts checked above saved one revision on approval. The next day's plan, original task rows, timer history and recovery rows were unchanged. Existing calendar blocks remained stored. The static revision and late-calendar checks operate on persisted state, so no inference runs on confirmation or receipt replay. The grader checked that each applied block linked to its existing task ID. [Real-model trace](qwen3b-planning-proposal.jsonl)

The initial implementation asked Qwen for all slot times. The model repeated the prompt example and returned only one of three tasks. It also reused a newly blocked 09:00 start when asked to redraft. The overlap guard rejected that redraft. The revised workflow uses the model's valid preferences and deterministic placement for missing or unavailable slots, while showing adjustments before confirmation. In the final durable cases, each new proposal adjusted one slot. [Initial real-model trace](qwen3b-planning-proposal-initial.jsonl)

## Optional planning memory

The fixture records five completed tasks over five afternoons, each with a saved estimate of 25 minutes and 40 minutes of completed focus. The opted-in model payload received those medians, a 1.6 observed-to-estimated ratio, a 30-day window, a 12:00–17:00 focus aggregate, and the fresh medium self-reported energy level. The control used the same data and opted out of memory. The payload omitted history task titles and the self-reported energy note.

| Task | Memory off | Memory on | Saved estimate |
| --- | --- | --- | ---: |
| Proof the wall labels | 09:00–09:30, 30 min | 10:45–11:35, 50 min | 30 min |
| Prepare the opening recap | 10:45–11:10, 25 min | 15:30–15:55, 25 min | 25 min |
| Check the visitor map | 11:15–11:35, 20 min | 09:00–09:20, 20 min | 20 min |

The memory-off draft took 9.812 seconds and used 350 prompt and 99 completion tokens. The memory-on draft took 9.340 seconds and used 471 prompt and 71 completion tokens. The option changed placement as well as duration in this run. The model proposed a 17:00 start for the 50-minute proofreading block, and deterministic placement moved it inside the day.

Both variants used the same synthetic recovery signal. The 20-minute difference on the implicitly estimated proofreading block is a deterministic planning buffer. The task's saved estimate remained 30 minutes. The two explicit estimates stayed at 25 and 20 minutes. The tests establish that bounded memory was forwarded and influenced the draft through the buffer rule. They did not measure whether the adjustment improves real scheduling or forecasts future work.

## Fixtures and reproducibility

The model was Qwen2.5-VL-3B-Instruct Q4_K_M in LM Studio on HTTP loopback, with a 32,768-token context, temperature zero, and a 768-token output cap. Each scenario used an independent SQLite profile fixed to 2099-07-21 UTC, with fictional to-dos, a previous saved schedule, and an unrelated second day's plan. The calendar mirror received synthetic timed events through the actual calendar sync service. No live calendar account was accessed. The opt-in recovery fixture seeded a synthetic imported health row and verified that the model received only coarse status and pacing. It did not perform provider OAuth or a live health sync. Fixture health notes, sleep times and calendar event titles were checked for absence from model requests.

Every scenario starts from the same frozen copy of the product source and uses the real standalone line-delimited interface. The harness captures the actual model request and response, per-message round-trip latency and SQLite before and after each checkpoint. A saved draft and each terminal result persist as proposal metadata. The no-write checks compare the schedule, tasks, fixed blocks, timers and recovery data. Draft times include the local process and model round trip. They exclude database seeding and offline inspection.

A deterministic loopback transport fixture passed the same checks and exercises persistence independently of model quality. It uses equivalent free intervals and task durations with no inference or token counts. [Deterministic fixture trace](planning-proposal-fixture.jsonl)

From the candidate root with the model loaded as `pomo-eval-qwen` on port 12437, run these commands with fresh output files.

```sh
python3 evals/planning_proposal_eval.py \
  --output /tmp/pomo-proposals.jsonl --proof-dir /tmp/pomo-proposals-proof \
  --scenarios restart-approve late-calendar late-plan memory-ab

python3 evals/planning_proposal_eval.py --fixture-model \
  --output /tmp/pomo-proposals-fixture.jsonl \
  --scenarios restart-approve late-calendar late-plan memory-ab
```
