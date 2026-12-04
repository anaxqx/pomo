---
name: calendar-commitments
description: Create, update, reschedule, verify, and mirror hard commitments in the user's connected Google Calendar. Use when the user explicitly asks to add or write an appointment, meeting, class, travel block, or other fixed commitment to the calendar; confirms an exact proposed calendar change; or asks whether a reminder should become a durable online event.
---

# Calendar Commitments

Treat Google Calendar as the source of truth for hard external commitments. Mirror timed
events into Time Manager fixed blocks; keep tasks and estimates out of the calendar.

## Authorization boundary

- An explicit request such as “加到日历”, “写入 Google Calendar”, or “把这个 appointment
  记到 calendar” authorizes one narrowly scoped write when the event details are clear.
- A clear “确认/可以” immediately after an exact calendar-change proposal also authorizes
  that proposal.
- “提醒我” by itself authorizes only a Cyberboss reminder, not an external calendar write.
- Never create calendar events proactively from inferred plans or casual possibilities.
- Require a new confirmation before deleting an event, changing attendees, or applying a
  change to an entire recurring series.

## Create an event

1. Normalize the date, start time, end time, and timezone. Require a title. Recover a
   clearly established duration or location from a bounded calendar search when possible;
   otherwise show the exact proposed value and ask instead of inventing it. Do not guess
   medical arrival instructions, travel buffers, attendees, or meeting links.
2. Search the target calendar in a narrow window around the event to detect duplicates and
   conflicts. An empty result is evidence only for that bounded window.
3. If the request itself contains all material details, write immediately. Otherwise show
   one compact proposal containing title, weekday/date, start/end, timezone, location,
   calendar, reminder policy, and any conflict before writing.
4. Create the event with the Google Calendar connector. Use no attendees and no Google Meet
   for a solo commitment unless the user asks. Use private visibility for health events.
   Use structured reminder overrides only when the user gave or confirmed exact lead times;
   otherwise preserve the calendar's defaults.
5. Read the created event back by ID. Verify title, date, start/end, timezone, location,
   visibility, and reminders before claiming success.
6. Mirror the verified event into Time Manager through
   `tools.mcp__cyberboss_tools__cyberboss_call` in `functions.exec` with `op: calendar.sync`,
   preserving its Google event ID and calendar ID. Verify the returned fixed block.
7. If the user explicitly requested an independent backup reminder, or accepted one for a
   high-stakes appointment, create it through the gateway with `op: reminder.create`. Put it before the
   event by the confirmed lead time; never default it to the appointment start.

## Change an event

1. Search a bounded window and read the exact candidate before editing.
2. State the current value and intended diff when identity, scope, or recurrence is not
   already explicit.
3. Preserve title, attendees, location, meeting link, notes, visibility, and reminders
   unless the user asked to change them.
4. Apply the authorized update, read it back, then mirror the verified result to Time
   Manager. For recurring events, use the confirmed instance/series scope.

## Failure and reporting

- Do not claim success from a tool call alone. Success requires Google Calendar read-back;
  report Time Manager sync separately if it fails.
- If create succeeds but verification or local mirroring fails, retain the Google event ID,
  report the partial result, and repair rather than creating a duplicate.
- Keep the user-facing reply short: name the exact event time, calendar, reminder lead time,
  and whether the Time Manager mirror succeeded.
