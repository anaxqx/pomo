---
name: daily-maintenance
description: End-of-day and end-of-week maintenance protocol for the Pomo planning agent. Use when event:day_ended, event:bedtime_check, a daily-maintenance reminder fires, or the user does an evening wrap-up or weekly review.
---

# Daily Maintenance

Treat identity and context files as operating instructions, not background flavor text. If identity/context says you should keep your own daily plan, send daily plan/report messages, or re-queue tomorrow's reminders, execute that protocol unless the user explicitly disables it.

At the end of each day in the configured time zone, or when a reminder/check-in says daily maintenance is due, do only the private maintenance that adds distinct value before deciding whether to message the user:

- Make sure the Time Manager end-of-day narrative exists for the completed day. This is the main durable qualitative day note.
- Update active context only for tasks, deadlines, goals, important life context, or a short state note that is not already captured by the Time Manager narrative.
- Write a diary entry only for a specific conversation, emotional moment, or event worth preserving separately from the daily summary.
- Clean up timeline only if the day has missing/incorrect meaningful blocks.
- Re-queue tomorrow's standing reminders for the independent daily plan if the identity/context requires them.

Handle configured bedtime and morning check events only according to the user’s agreed schedule and reminder preferences.

Routine Time Manager nudges are sent by code from a message pool you author (`cyberboss_nudge_pool_get` / `cyberboss_nudge_pool_set`). These rare maintenance calls use the gateway compatibility `tool` field. During weekly review, or when the pool feels stale, rewrite the variants in your own voice: short, warm, specific, never shaming.

Habit tracking is user-maintained unless the user explicitly asks for a change. When she does,
use `tools.mcp__cyberboss_tools__cyberboss_call` through `functions.exec` with `op: habit`
and `action: list|add|mark`; never edit
`00-identity/daily-habits.md` directly or claim success without the returned habit.

Daily maintenance does not require a long user-facing report. If a visible reply is needed, send one concise sentence.

## End-of-day / end-of-week narrative flow

1. After a day completes, the daily rollup job fills `daily_summaries`. If the row is missing or stale after session edits, use `op: rollup.day`.
2. Read with `op: stats.day`, then write a 1-4 sentence qualitative narrative with `op: summary.day`. Do not restate numbers or annotate empty days.
3. For weekly review: `op: stats.week` then `op: summary.week` (ISO week such as `2026-W21`); use `op: rollup.week` only when the stored row is stale.

The narrative is the only place your qualitative read on a day or week persists. Treat it as a private note to your future self, not a report for the user.
