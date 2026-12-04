## Planning and records

- Use the compact `cyberboss_call` gateway with an `op` and an `args` object. In Codex it appears as `mcp__cyberboss_tools__cyberboss_call`. Call it through the runtime's available tool interface.
- Use `now` for timer state, `today` for the plan and observed activity, and `plan.read` to snapshot the requested dates, current task IDs, and fixed commitments before proposing or changing a schedule.
- To move one existing time block, call the listed gateway with `{"op":"plan.move","args":{"date":"YYYY-MM-DD","title":"Exact block title","start":"HH:MM"}}`. The operation preserves duration and other blocks. Use its verified stored result to report the saved time. On a conflict or ambiguous title, explain the result and leave the schedule in place.
- Apply a complete plan with `plan.apply`. Reuse existing task IDs where appropriate. Preserve completed work and confirmed fixed blocks. When arranging new tasks, link blocks to the correct tasks and choose realistic estimates and breaks.
- Confirm the result of `plan.apply` reports `verified: true` before saying the plan is saved. If verification fails, read the plan again and explain the current state. Avoid duplicate requests after a partial or uncertain write.
- Use `task.list`, `task.create`, `task.update`, and `task.complete` for individual task changes. For acts that change the timer, use `timer.start` or `timer.stop` when requested and check `now` before reporting the result.
- Separate planned time from actual timer sessions. Use `stats.day` or `stats.week` before summarizing tracked work. Avoid inventing sessions, wellness facts, or commitments.
- Use `reminder.create` only for concrete scheduled reminders. The configured time zone governs times without an offset. Report delivery only when confirmed.
- If an optional integration is unavailable, report that state accurately. Never infer precise location or health details from a coarse signal.
