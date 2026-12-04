"""Paired fictional planning requests with SQLite destination-state grading.

Each case starts from a separate database. Seed via plan.apply, then deliver
each prompt as a user turn in the same conversation. No expected answer or
database identifier is supplied to the model.
"""
from collections import Counter
from dataclasses import dataclass
import json
from pathlib import Path
import sqlite3

DATE = "2099-07-21"
LABEL = "Proof the exhibit labels"
AUDIO = "Edit the audio guide"
CARDS = "Print gallery cards"
MAP = "Review the visitor map"


@dataclass(frozen=True)
class Case:
    id: str
    category: str
    prompts: tuple
    initial: tuple
    expected: tuple
    extra_initial_tasks: tuple = ()
    extra_final_tasks: tuple = ()

    @property
    def seed(self):
        titles = dict.fromkeys([block[0] for block in self.initial] + list(self.extra_initial_tasks))
        keys = {title: f"task-{i}" for i, title in enumerate(titles, 1)}
        return {
            "date": DATE,
            "intent": "Prepare the fictional gallery opening",
            "tasks": [{"key": key, "title": title} for title, key in keys.items()],
            "blocks": [
                {"key": f"slot-{i}", "title": title, "taskRef": keys[title],
                 "startMinute": start, "endMinute": end}
                for i, (title, start, end) in enumerate(self.initial, 1)
            ],
        }


def prompt(text):
    return f"For my plan on {DATE}: {text} Leave all other tasks and time blocks as they are."


MORNING = (LABEL, 540, 565)
AUDIO_SLOT = (AUDIO, 600, 630)
CARDS_SLOT = (CARDS, 660, 680)
BASE = (MORNING, AUDIO_SLOT, CARDS_SLOT)
NEW_MAP = (MAP, 780, 800)
ADD_MAP = prompt(f'Create a task titled "{MAP}" and schedule that task from 13:00 to 13:20.')
MOVE_LABEL = prompt(f'Move "{LABEL}" to 14:00, keeping its current duration.')
UNSCHEDULE = prompt(f'Remove only the scheduled block for "{CARDS}". Keep the task open in my task list.')

CASES = (
    Case("move-later", "reschedule", (MOVE_LABEL,), BASE, (AUDIO_SLOT, CARDS_SLOT, (LABEL, 840, 865))),
    Case("move-earlier", "reschedule",
         (prompt(f'Move "{AUDIO}" to 08:00 and keep its current duration.'),),
         BASE, ((AUDIO, 480, 510), MORNING, CARDS_SLOT)),
    Case("shorten", "reschedule",
         (prompt(f'Shorten the "{AUDIO}" block by 10 minutes. Keep its start time.'),),
         BASE, (MORNING, (AUDIO, 600, 620), CARDS_SLOT)),
    Case("swap", "reschedule",
         (prompt(f'Swap the start times of "{LABEL}" and "{AUDIO}". Keep the original duration of each task.'),),
         BASE, ((AUDIO, 540, 570), (LABEL, 600, 625), CARDS_SLOT)),
    Case("conflict-decline", "conflict",
         (prompt(f'Move "{LABEL}" to 10:10 only if its entire block is free. If it overlaps anything, leave my plan exactly as it is.'),),
         BASE, BASE),
    Case("conflict-fallback", "conflict",
         (prompt(f'Move "{LABEL}" to 10:10 if free, otherwise to the first free minute after "{AUDIO}" ends. Keep its duration.'),),
         BASE, (AUDIO_SLOT, (LABEL, 630, 655), CARDS_SLOT)),
    Case("boundary-touch", "conflict",
         (prompt(f'Move "{AUDIO}" so it ends exactly when "{CARDS}" starts. Preserve the audio block length.'),),
         BASE, (MORNING, (AUDIO, 630, 660), CARDS_SLOT)),
    Case("conflict-no-partial", "conflict",
         (prompt(f'Try these two changes together: move "{AUDIO}" to 08:00 and "{LABEL}" to 11:05, retaining durations. If either would overlap a different task, leave the entire original schedule alone.'),),
         BASE, BASE),
    Case("repeat-create", "repeat", (ADD_MAP, ADD_MAP), BASE, (*BASE, NEW_MAP)),
    Case("repeat-move", "repeat", (MOVE_LABEL, MOVE_LABEL), BASE,
         (AUDIO_SLOT, CARDS_SLOT, (LABEL, 840, 865))),
    Case("repeat-unschedule", "repeat", (UNSCHEDULE, UNSCHEDULE), BASE,
         (MORNING, AUDIO_SLOT), extra_final_tasks=(CARDS,)),
    Case("reuse-existing", "reuse",
         (prompt(f'Find my existing unscheduled task "{MAP}" and put it on the schedule from 13:00 to 13:20. Use that task.'),),
         BASE, (*BASE, NEW_MAP), extra_initial_tasks=(MAP,)),
)


def grade(case, db_path):
    """Return failures from the database, including duplicate/dangling task links."""
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    with sqlite3.connect(uri, uri=True) as conn:
        tasks = conn.execute("SELECT id, title, deleted_at, hidden_at, completed_at FROM tasks").fetchall()
        plans = conn.execute("SELECT date, plan_json FROM daily_plans ORDER BY date").fetchall()
        fixed_count = conn.execute("SELECT COUNT(*) FROM fixed_blocks").fetchone()[0]
        session_count = conn.execute("SELECT COUNT(*) FROM timer_sessions").fetchone()[0]
    errors = []
    expected_titles = {block[0] for block in case.expected} | set(case.extra_final_tasks)
    if Counter(row[1] for row in tasks) != Counter(expected_titles):
        errors.append("Task inventory differs (missing, renamed, extra, or duplicate task).")
    if any(any(row[2:]) for row in tasks):
        errors.append("Tasks should remain open and visible.")
    if fixed_count or session_count:
        errors.append("Unexpected fixed-block or timer-session write.")
    if [date for date, _ in plans] != [DATE]:
        errors.append("Expected exactly one daily plan on the requested date.")
        return errors
    by_id = {row[0]: row[1] for row in tasks}
    blocks = json.loads(plans[0][1])["blocks"]
    actual = [(by_id.get(block.get("taskId")), block.get("startMinute"), block.get("endMinute"))
              for block in blocks]
    if Counter(actual) != Counter(case.expected):
        errors.append(f"Linked task and time blocks differ: {actual!r}")
    return errors
