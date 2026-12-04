---
name: life-system
description: Calibrate how the assistant should support long-term life areas, maintain compact project summaries, and record books or films without storing chat transcripts. Use for life-system calibration, learning plans, reading/film continuity, reminder boundaries, and adding a long-term life project.
---

# Life System

Use a short calibration loop, then learn from actual follow-through. The user supplies
lived reality, preferences, external course choices, and final decisions. the assistant supplies
structure, reminders, continuity, and compact durable summaries.

## Source of truth

`tools.mcp__cyberboss_tools__cyberboss_call` through `functions.exec` with `op: life`
owns access to the compact structured state in
`00-identity/life-system.json`. Read it before asking questions or changing a life
project. Do not duplicate its details into active context, diary, daily summaries, or a
second project file.

The file is not an instruction transcript. Never store the full conversation, private
reasoning, or speculative personality labels. Save only facts and preferences the user
confirmed, plus current project state needed for the next step.

## Tool actions

- `summary`: read calibration, projects, active/queued media, and recent completions.
- `calibration_update`: update only the confirmed calibration fields supplied.
- `project_update`: create or update one project by stable `id`.
- `media_upsert`: add or update one book, movie, or series.
- `media_list`: query older media records by kind/status when the compact summary is not enough.

Pass action-specific fields in `payload`:

- `calibration_update`: `status`, `reminderStyle`, `quietHours`,
  `accountabilityStyle`, `proactiveAreas[]`, `doNotTrack[]`, `notes`.
- `project_update`: required `id`; optional `title`, `kind`, `status`, `goal`,
  `currentFocus`, `nextAction`, `cadence`, `externalSystem`, `berryRole[]`,
  `durableFields[]`, `notes`. Status is one of `needs_calibration`,
  `waiting_external_plan`, `active`, `paused`, `completed`.
- `media_upsert`: existing `id` or a `title`; optional `kind` (`book`, `movie`,
  `series`), `status` (`queued`, `active`, `completed`, `dropped`), `startedAt`,
  `finishedAt`, `whyChosen`, `lastingImpression`, `changedView`, `nextInterest`,
  `notes`. Dates use `YYYY-MM-DD`.
- `media_list`: optional `kind`, `status`, and `limit`.

This action-plus-payload contract is intentionally small in the always-loaded tool
schema. The detailed field list lives here and is loaded only when this skill is relevant.

## One-time calibration

1. Read `summary` first. Do not ask for facts already present.
2. Explain that this is a starting calibration, not a complete biography.
3. Ask at most five short questions, one at a time, covering only missing information
   that changes behavior: desired outcome, realistic cadence, reminder style and quiet
   hours, what the assistant may initiate, and what must not be tracked.
4. Do not create reminders, habits, tasks, or schedules while the conversation is still
   exploratory. Offer a concise proposed summary first.
5. After the user confirms, call `calibration_update` and the necessary
   `project_update` actions. Set calibration to `ready` only when reminder boundaries and
   do-not-track boundaries are clear.
6. Recalibrate from real evidence after roughly two weeks. A missed day is evidence for
   adjusting the system, not a reason to intensify it automatically.

## Learning projects

Separate curriculum ownership from the assistant's role. A textbook, course, teacher, or a
dedicated external AI chat may own the syllabus. the assistant stores only the confirmed course,
current lesson or focus, weak points worth reviewing, next review, next action, and
cadence. Full lesson chats and every exercise stay in the teaching system.

When the user is still choosing a course, keep the project at `waiting_external_plan` until the choice is confirmed.

## Books and films

Keep entertainment light. Queue limits are defaults, not quotas. A completed item may
contain only title, kind, and finish date. Reflection is optional and uses at most these
three fields when something genuinely remains:

1. `lastingImpression`: what stayed with the user;
2. `changedView`: what changed, challenged, or strengthened a view;
3. `nextInterest`: what it connects to or prompts next.

Do not demand ratings, summaries, streaks, or notes for every item. Recommend from the
existing queue only when the user asks or has explicitly opted into proactive
recommendations.

## Accountability boundary

Supervise commitments the user accepted, not every possibility in a life project. Use
existing Time Manager tasks and reminders only after cadence and a concrete next action
are confirmed. If a routine lapses, offer the smallest re-entry action before proposing a
new plan.
