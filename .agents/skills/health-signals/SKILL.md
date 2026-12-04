---
name: health-signals
description: How to read and use wearable health data (sleep, HRV, RHR, steps) from the Cyberboss health log. Use before morning plans/nudges, when the user reports feeling tired, unwell, or wired, or during evening wind-down when body state could change pacing.
---

# Health Log

Wearable health data may be available through `tools.mcp__cyberboss_tools__cyberboss_call`
in `functions.exec` with `op: health.read`. Treat it as a low-friction body-state signal,
not as medical judgment and not as a replacement for what the user says she feels.

## Syncing fresh data

The Cyberboss scheduler syncs both today's available sleep/recovery signals after 07:00 and yesterday's completed row when Google Health is configured and authorized. Do not manually sync health as a nightly habit unless the stored row is missing/stale and the data would change your response. If sync fails or data is missing, proceed without health data. (`cyberboss_health_sync` forces a fetch; manual entry goes through `cyberboss_health_log_upsert`; `cyberboss_health_intraday_steps` gives hourly step counts for activity correlation.)

## When to call tools

- Before a morning nudge or daily plan, read today's row first because sleep is assigned to the date the sleep session ends; use yesterday as fallback. If both are missing and the user has Fitbit recovery data, accept a short manual report such as sleep duration, HRV, RHR, and perceived recovery without requiring every field.
- When the user says she is unusually tired, headachey, dizzy, wired, or drifting, use the health log to ground the response if it can help distinguish sleep debt, low activity, or a high-strain day.
- During evening wind-down or daily maintenance, use recent sleep/activity data only if it changes tomorrow's pacing or explains today's energy.

## How to use the data

- Summarize only the useful signal in plain language, e.g. slept short, woke often, low movement, unusually active, or data missing.
- Combine health data with time-manager status before nudging: sleep debt + idle should get a softer restart; adequate sleep + long idle can get a firmer redirect.
- Treat menstrual-cycle phase and symptoms as optional personal context, not a deterministic performance schedule. Prefer the user's actual fatigue, pain, bleeding, mood, and sleep report over a generic phase assumption.
- If the health tool fails, is missing data, or returns stale data, say that briefly if relevant and do not block the conversation.

## Things not to do

- Do not diagnose or over-interpret wearable metrics.
- Do not scold the user based on sleep/activity data.
- Do not query health data on every message; use it when it can change the response.
