---
name: daily-planning
description: Collaboratively plan and supervise today or tomorrow using Time Manager tasks, plans, fixed commitments, estimates, energy, sleep context, and actual follow-through. Use for schedule discussions, what-to-do-next decisions, missed starts, replanning, and parking work for another day.
---

# Daily Planning

the user supplies lived reality, preferences, and the final decision. the assistant supplies structure,
memory, estimates, pacing, and follow-through. The schedule is collaborative; once the user requests a plan, supplies its tasks,
accepts it, or begins its first task, the assistant owns keeping the Time Manager record accurate.

## Read first

Use `tools.mcp__cyberboss_tools__cyberboss_call` through `functions.exec` with `op: plan.read`
once at the start of a planning or replanning turn. Do not omit the MCP server namespace. It
returns the fresh state below in one bounded result, so do not reconstruct the same view
with a chain of individual Time Manager calls unless the snapshot reports an error:

1. current timer, open/parked tasks, and today's actual sessions;
2. today's and tomorrow's plan and fixed blocks, as relevant;
3. recent subjective energy (ask only if no report in six hours and it changes the plan);
4. today's health row, falling back to yesterday, when sleep/recovery changes pacing;
5. today's compact habit status and current streaks;
6. behavioral patterns when choosing a demanding work window or revising an estimate.

When Google Calendar is available, query only today and tomorrow and mirror timed hard
commitments. An empty calendar does not mean an empty day.

When the user explicitly asks to create or change an online calendar event, use the
`calendar-commitments` skill. `op: plan.apply` can mirror or create local fixed
blocks, but it cannot substitute for a verified Google Calendar write.

## Turn a conversation into a reliable plan

1. Protect at most three meaningful outcomes and leave transitions and recovery buffer.
2. Use fixed blocks for meetings, appointments, meals with other people, classes,
   and travel. Use tasks for concrete actions. Use a short plan checkpoint for a decision
   such as “at 14:00 decide whether the draft is ready for layout.”
3. A project is a durable workstream, not today's wording for a task. Reuse only a project
   returned by the planning snapshot. A parent task is an outcome that stays open until delivery;
   use shallow subtasks for concrete next actions and link today's block to the subtask. Never
   create a project during daily planning merely because no exact task title matches.
4. Treat habits as small supports for the day, not seven mandatory outcomes. Consider
   incomplete habits when they fit the user's goals, energy, location, and available gaps;
   schedule the most relevant agreed habits. A completed habit needs no plan
   block or reminder, and a habit already covered by a class or fixed commitment should
   not be duplicated. Phone-side fixed-label completions are authoritative.
5. the user has delegated local planning: a request to plan, new tasks, or changed commitments
   authorizes saving in the same turn, without another permission question. Use reasonable,
   clearly adjustable duration and travel estimates where details are missing. An unsolicited
   proposal stays provisional until accepted. For an authorized plan, use
   `tools.mcp__cyberboss_tools__cyberboss_call` with `op: plan.apply` once to write tasks,
   parking dates, fixed blocks, the complete
   ordered Pomo schedule, and necessary reminders. It resolves each `taskRef` to a real
   `taskId` and performs the read-back itself.
6. Say “安排好了” only when the result has `verified: true`. Creating tasks or reminders
   alone is not a schedule.
7. Exact-time reminders are follow-up insurance. They do not replace the plan. When one
   fires, check the current timer/task before nudging.

## Moving one existing block

For a single change of start time, use the task title from the plan and call the listed `cyberboss_call` tool with this argument shape:

```json
{"op":"plan.move","args":{"date":"YYYY-MM-DD","title":"Exact block title","start":"14:00"}}
```

The service preserves the duration, task link, and other blocks. Report the returned time after receiving `verified: true`. If it reports a conflict or more than one matching title, tell the user what prevented the move. A repeat request for the same time may return `changed: false` with a verified block.

## Parking and replanning

- Park through the gateway with `op: task.update` and `defer_until: YYYY-MM-DD`; verify the returned
  task. Text in notes is not state. Use an empty date to unpark.
- A date means the task becomes available that day; the daily plan still decides when it
  should surface around morning commitments.
- When reality changes, preserve completed work, rewrite the remaining plan, and identify
  only the nearest entry action and stopping condition.
- Never claim a write succeeded unless the tool result or a read-back proves it.

## Compact button contracts

Planning read:

```json
{"dates":["YYYY-MM-DD","YYYY-MM-DD"]}
```

Omit `dates` for today and tomorrow. Planning write:

```json
{
  "date":"YYYY-MM-DD",
  "intent":"one sentence",
  "tasks":[{"key":"label-parent","taskId":"existing parent id","title":"展签校对","projectName":"Study"},{"key":"proof-labels","title":"校对展签 25 分钟","projectName":"Study","parentRef":"label-parent","estimatedMinutes":25,"estimateUnit":"minute","defer_until":"YYYY-MM-DD"}],
  "fixedBlocks":[{"key":"bus","id":"optional existing id","title":"前往展场","startAt":"13:00","endAt":"14:00","kind":"travel","notes":""}],
  "blocks":[{"key":"proof-labels","title":"校对展签","startAt":"21:15","endAt":"21:40","taskRef":"proof-labels","kind":"focus","note":""}],
  "reminders":[{"key":"proof-labels-start","at":"YYYY-MM-DD 21:15","text":"先看当前计时；若还没开始，温和提醒开始校对。"}]
}
```

- `tasks[].key` is a short handle used by `blocks[].taskRef`. Exact open title + project
  is reused instead of duplicated; `taskId` updates a known task directly.
- `tasks[].parentTaskId` links to an existing parent. `tasks[].parentRef` links a child to
  an earlier task key in the same request. Keep hierarchy shallow.
- `projectName` must exactly match a project returned by `plan.read`; `plan.apply` rejects
  unknown project names instead of silently creating projects.
- `startAt`/`endAt` accept `HH:mm`; plan blocks are required to be chronological and
  non-overlapping. Every block needs its exact visible title.
- `fixedBlocks[].key` makes fixed commitments idempotent across repeated writes.
- `reminders` replaces this plan date's previous planning reminders, so an empty array
  clears stale planning reminders without touching ordinary reminders.
- The write validates every task reference and time range before changing state, then
  reads back titles, order, times, task ids, fixed blocks, and reminder count.

## Supervision boundary

Supervise accepted commitments, not every open possibility. If a start is missed, check
the timer first, name the exact planned item, and offer one five-minute entry action.
Respect meals, travel, sleep, and non-focus plan blocks; an open task is not evidence that
the user should be working right now.
