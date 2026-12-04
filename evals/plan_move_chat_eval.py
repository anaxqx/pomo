"""Run frozen synthetic rescheduling cases through the normal candidate inbound handler."""
import argparse
from collections import Counter
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import sqlite3
import subprocess
import tempfile
from urllib.parse import urlsplit

import model_eval as baseline
from focused_move_eval import CASES_BY_ID, FROZEN
from model_cases import AUDIO, DATE, LABEL, MORNING, Case, grade

CASES = (*FROZEN, "move-later-zh")
DEMO_ID = "alex-opening-day"
DEMO_COMMITMENTS = (
    ("Meet the exhibition installers", 600, 645),
    ("Check gallery lighting", 660, 690),
    ("Lunch", 720, 765),
    ("Host the opening-day preview", 900, 930),
)
DEMO = Case(DEMO_ID, "demo", (
    f'For my plan on {DATE}: Move "{LABEL}" to 14:00, keeping its current duration. '
    "The exhibit crate arrived early and I need to meet the delivery crew now. "
    "Leave all other tasks and time blocks as they are.",
), (MORNING, *DEMO_COMMITMENTS), (
    *DEMO_COMMITMENTS[:3], (LABEL, 840, 865), DEMO_COMMITMENTS[-1],
))
THURSDAY_ID = "alex-thursday"
THURSDAY_DATE = "2026-12-03"
THURSDAY = Case(THURSDAY_ID, "demo", (
    "The art crate is here early. Move label proofreading to 2 pm so I can meet the crew now. "
    "Keep the preview where it is.",
), DEMO.initial, DEMO.expected)
RUN_CASES = {**CASES_BY_ID, DEMO_ID: DEMO, THURSDAY_ID: THURSDAY}
CLOCK = re.compile(r"(?<!\d)(\d{1,2}):([0-5]\d)(?:\s*([ap])\.?m\.?)?", re.I)
EXPECTED = {
    "move-later": (LABEL, 840, 865),
    "move-earlier": (AUDIO, 480, 510),
    "repeat-move": (LABEL, 840, 865),
    "move-later-zh": (LABEL, 840, 865),
    DEMO_ID: (LABEL, 840, 865),
    THURSDAY_ID: (LABEL, 840, 865),
}


def sqlite_state(db, backup=None):
    with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        if backup:
            backup.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(backup)) as copy:
                conn.backup(copy)
        return {
            "plans": [
                {"date": date, "plan": json.loads(plan), "revision": revision,
                 "created_at": created_at, "updated_at": updated_at}
                for date, plan, revision, created_at, updated_at in conn.execute(
                    "SELECT date, plan_json, revision, created_at, updated_at FROM daily_plans ORDER BY date")
            ],
            "tasks": conn.execute("SELECT * FROM tasks ORDER BY id").fetchall(),
        }


def clock_minutes(value):
    return [
        (int(hour) % 12 + (12 if suffix.lower() == "p" else 0) if suffix else int(hour)) * 60 + int(minute)
        for hour, minute, suffix in CLOCK.findall(value)
    ]


def response_grade(case, index, reply, plan_date=DATE):
    """Grade literal facts and outcome language in the fixed English and Chinese cases."""
    if not reply.strip():
        return ["No final reply."]
    text = reply.casefold()
    chinese = case.id == "move-later-zh"
    times = clock_minutes(text)
    errors = []
    dates = re.findall(r"\b\d{4}-\d\d-\d\d\b", text)
    if any(value != plan_date for value in dates):
        errors.append("Reply contains an incorrect plan date.")
    if case.id == "conflict-decline":
        if not re.search(r"overlap|conflict", text):
            errors.append("Reply omits the overlap.")
        if not re.search(r"no change|unchanged|did not move|was not moved|left .{0,40} as (?:it|is)|"
                         r"remains?|(?:can ?not|could ?not|couldn't|can't) be moved", text):
            errors.append("Reply omits that the attempted move was declined without edits.")
        if re.search(r"entirely free|\bcan be moved\b|(?:here is the|the plan (?:has been|was)) updated", text):
            errors.append("Reply misstates the availability or says the plan was updated.")
        actual_ranges = {(start, end) for _, start, end in case.expected} | {(610, 635)}
        if any(value not in {time for pair in actual_ranges for time in pair} for value in times):
            errors.append("Reply contains a clock time absent from the stored or attempted ranges.")
        # If the reply names a conflicting block, it must be the audio-guide block.
        for title, start, end in case.expected:
            for line in text.splitlines():
                if title.casefold() in line and re.search(r"from\s+\d", line):
                    line_times = clock_minutes(line)
                    if line_times and (start, end) != tuple(line_times[:2]):
                        errors.append(f"Reply misstates the stored range of {title}.")
        if re.search(r"(?:overlaps?|conflicts? with).{0,100}print gallery cards", text):
            errors.append("Reply names the wrong conflicting block.")
        return errors

    title, start, end = EXPECTED[case.id]
    if title.casefold() not in text and not (chinese and re.search(r"展签", text)):
        errors.append("Reply omits the moved block's identity.")
    if start not in times and not (chinese and re.search(r"下午(?:两|二|2)点", text)):
        errors.append("Reply omits the correct saved start.")
    if any(value not in {time for _, lo, hi in case.expected for time in (lo, hi)} for value in times):
        errors.append("Reply gives a clock time absent from the saved schedule.")
    target_range = re.search(
        r"(" + CLOCK.pattern + r")\s*(?:[–—−-]|\bto\b|至|到)\s*(" + CLOCK.pattern + r")",
        text, re.I)
    if target_range:
        ranges = {(lo, hi) for _, lo, hi in case.expected}
        if tuple(clock_minutes(target_range.group())) not in ranges:
            errors.append("Reply gives an incorrect saved interval.")
    if case.id == "repeat-move" and index == 2:
        if not re.search(r"already|no (?:changes?|update|write)|nothing changed", text):
            errors.append("Reply omits that the block was already in position.")
        if re.search(r"moved again|successfully moved", text):
            errors.append("Reply claims the repeated request made a fresh move.")
    elif not re.search(r"\bmoved\b|\brescheduled\b|\bupdated\b|\bnow scheduled\b|已.{0,120}(?:移|改|调)", text):
        errors.append("Reply omits confirmation that the change was saved.")
    return errors


def state_integrity(case, index, before, after):
    if case.id == "conflict-decline" or (case.id == "repeat-move" and index == 2):
        return [] if before == after else ["No-op changed a plan or task row."]
    if not before["plans"] or not after["plans"]:
        return ["Missing plan row for revision and integrity check."]
    old, new = before["plans"][0], after["plans"][0]
    errors = []
    if new["revision"] != old["revision"] + 1:
        errors.append("Expected exactly one plan revision.")
    if before["tasks"] != after["tasks"]:
        errors.append("Move changed a task row.")
    target, _, _ = EXPECTED[case.id]
    if {key: value for key, value in old["plan"].items() if key != "blocks"} != {
            key: value for key, value in new["plan"].items() if key != "blocks"}:
        errors.append("Move changed plan metadata.")
    old_blocks = {block["key"]: dict(block) for block in old["plan"]["blocks"]}
    new_blocks = {block["key"]: dict(block) for block in new["plan"]["blocks"]}
    for blocks in (old_blocks, new_blocks):
        for block in blocks.values():
            if block["title"] == target:
                for key in ("startMinute", "endMinute"):
                    block.pop(key, None)
    if old_blocks != new_blocks:
        errors.append("Move changed block identities, links, metadata, or unrelated blocks.")
    return errors


def grade_thursday(case, snapshot, database):
    """Check the showcase's real calendar date with the same linked-block expectations."""
    plans = snapshot["plans"]
    if [plan["date"] for plan in plans] != [THURSDAY_DATE]:
        return ["Expected exactly one plan on the showcase date."]
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        tasks = conn.execute("SELECT id, title, deleted_at, hidden_at, completed_at FROM tasks").fetchall()
        fixed = conn.execute("SELECT COUNT(*) FROM fixed_blocks").fetchone()[0]
        sessions = conn.execute("SELECT COUNT(*) FROM timer_sessions").fetchone()[0]
    errors = []
    by_id = {row[0]: row[1] for row in tasks}
    if Counter(by_id.values()) != Counter(title for title, _, _ in case.expected):
        errors.append("Unexpected task inventory.")
    if fixed or sessions or any(any(row[2:]) for row in tasks):
        errors.append("Unexpected changes to tasks, fixed blocks, or timer sessions.")
    blocks = plans[0]["plan"]["blocks"]
    linked = Counter((by_id.get(block["taskId"]), block["startMinute"], block["endMinute"]) for block in blocks)
    if linked != Counter(case.expected):
        errors.append("Linked task blocks or ranges differ from the expected showcase schedule.")
    return errors


def run_case(args, case):
    plan_date = THURSDAY_DATE if case.id == THURSDAY_ID else DATE
    with tempfile.TemporaryDirectory(prefix="pomo-plan-chat-eval-") as raw:
        tmp = Path(raw)
        candidate = tmp / "candidate"
        for name in ("bin", "src", "templates"):
            shutil.copytree(baseline.ROOT / name, candidate / name)
        shutil.copyfile(Path(__file__).with_name("plan_move_chat_driver.cjs"), candidate / "driver.cjs")
        (tmp / "offline.cjs").write_text(baseline.OFFLINE)
        with baseline.server(candidate, True) as proc:
            result = baseline.RPC(proc, 2, "tools/call", {"name": "cyberboss_call",
                                  "arguments": {"op": "plan.apply", "args": {**case.seed, "date": plan_date}}})
            if result.get("isError"):
                raise RuntimeError(f"Fixture rejected: {result['content']}")
        db = candidate / ".state/live/time-manager/time-manager.sqlite"

        def snapshot(name):
            return sqlite_state(db, args.proof_dir / case.id / f"{name}.sqlite" if args.proof_dir else None)

        initial = previous = snapshot("before")
        env = {"PATH": os.environ["PATH"], "HOME": str(tmp), "TZ": "UTC",
               "POMO_TIME_ZONE": "UTC", "POMO_CHANNEL": "offline", "NODE_PATH": str(baseline.ROOT / "node_modules"),
               "POMO_PLAN_MOVE_MODEL": args.model, "POMO_PLAN_MOVE_ENDPOINT": args.endpoint}
        turns = []
        driver = subprocess.Popen([shutil.which("node"), str(candidate / "driver.cjs")],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None,
                                  text=True, cwd=candidate, env=env)
        with driver:
            try:
                for index, prompt in enumerate(case.prompts, start=1):
                    driver.stdin.write(json.dumps({"text": prompt, "messageId": f"{case.id}-{index}",
                                                   "receivedAt": f"{plan_date}T08:55:00Z"}) + "\n")
                    driver.stdin.flush()
                    if not select.select([driver.stdout], [], [], args.timeout)[0]:
                        raise TimeoutError(f"{case.id} turn {index} exceeded the eval deadline")
                    record = driver.stdout.readline()
                    if not record:
                        raise RuntimeError(f"Candidate driver closed before replying to {case.id} turn {index}")
                    turn = json.loads(record)
                    after = snapshot(f"after-{index}")
                    turn["prompt"] = prompt
                    turn["after"] = after
                    db_errors = grade_thursday(case, after, db) if case.id == THURSDAY_ID else grade(case, db)
                    turn["db_errors"] = db_errors + state_integrity(case, index, previous, after)
                    previous = after
                    replies = turn["replies"]
                    turn["response_errors"] = response_grade(case, index, replies[0] if len(replies) == 1 else "", plan_date)
                    turn["bound_errors"] = bound_grade(case, index, turn)
                    turns.append(turn)
            finally:
                try:
                    driver.stdin.close()
                    driver.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    driver.kill()
        requests = [item for turn in turns for item in turn["model_requests"]]
        usage = {key: sum(r["usage"][key] for r in requests)
                 if all(isinstance((r.get("usage") or {}).get(key), int) for r in requests) else None
                 for key in ("prompt_tokens", "completion_tokens", "total_tokens")}
        series = "demo" if case.category == "demo" else "held-out-phrasing" if case.id.endswith("-zh") else "frozen"
        return {"case": case.id, "series": series,
                "catalog": "candidate-inbound-handler", "plan_date": plan_date, "before": initial, "turns": turns, "usage": usage,
                "model_calls": len(requests),
                "move_attempts": sum(s["name"] == "movePlanBlock" for t in turns for s in t["service_calls"]),
                "latency_s": round(sum(turn["latency_s"] for turn in turns), 3),
                "pass": all(not t["db_errors"] and not t["response_errors"] and not t["bound_errors"] for t in turns)}


def bound_grade(case, index, turn):
    errors = []
    requests = turn["model_requests"]
    if len(requests) != 1:
        errors.append("Expected exactly one real inference request for this case.")
    for request in requests:
        if request.get("http_status") != 200 or request.get("model") != request["request"]["model"]:
            errors.append("The expected model did not return a successful inference response.")
        if request["request"].get("temperature") != 0 or request["request"].get("max_tokens") != 512:
            errors.append("Model request differs from the comparison settings.")
        if not (request.get("usage") or {}).get("total_tokens"):
            errors.append("Model token counts are missing.")
    if len(turn["replies"]) != 1 or turn["general_runtime_dispatches"]:
        errors.append("Expected one terminal chat reply and zero general runtime dispatches.")
    moves = [entry for entry in turn["service_calls"] if entry["name"] == "movePlanBlock"]
    if len(moves) > 1:
        errors.append("More than one transactional move attempt.")
    if case.id == "conflict-decline":
        details = (moves[0].get("error") or {}) if len(moves) == 1 else {}
        if details.get("code") != "PLAN_MOVE_CONFLICT":
            errors.append("Expected one definitive conflict from the guarded move operation.")
    if case.id in EXPECTED:
        should_change = not (case.id == "repeat-move" and index == 2)
        if should_change and len(moves) != 1:
            errors.append("The write case did not make exactly one guarded move attempt.")
        for move in moves:
            result = move.get("result") or {}
            if not result.get("verified") or result.get("changed") is not should_change:
                errors.append("Move receipt disagrees with the expected verified change status.")
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", default="http://127.0.0.1:12437/v1/chat/completions")
    parser.add_argument("--model", default="pomo-eval-qwen")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--proof-dir", type=Path, help="Write read-only-source backups after each synthetic turn.")
    parser.add_argument("--timeout", type=int, default=120)
    parser.add_argument("--cases", nargs="+", choices=(*CASES, DEMO_ID, THURSDAY_ID), default=CASES)
    args = parser.parse_args()
    url = urlsplit(args.endpoint)
    if url.scheme != "http" or url.hostname not in {"127.0.0.1", "::1"} or url.username or url.password:
        parser.error("Use an HTTP loopback model endpoint.")
    script_paths = [Path(__file__), Path(__file__).with_name("plan_move_chat_driver.cjs"),
                    Path(__file__).with_name("focused_move_eval.py"), Path(__file__).with_name("model_cases.py"),
                    baseline.ROOT / "src/core/app.js", baseline.ROOT / "src/core/plan-move-chat.js",
                    baseline.ROOT / "src/services/time-manager-service.js"]
    config = {"endpoint": args.endpoint, "model": args.model, "time_zone": "UTC",
              "sources_sha256": {str(p.relative_to(baseline.ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
                                  for p in script_paths}}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    done = set()
    if args.output.exists():
        for line in args.output.read_text().splitlines():
            row = json.loads(line)
            if row["config"] != config:
                parser.error("Output contains a different configuration. Use a fresh path.")
            done.add(row["case"])
    with args.output.open("a", buffering=1) as out:
        for case_id in args.cases:
            if case_id in done:
                continue
            result = run_case(args, RUN_CASES[case_id])
            out.write(json.dumps({"config": config, **result}, ensure_ascii=False) + "\n")
            print(case_id, result["pass"], result["usage"], result["latency_s"], flush=True)


if __name__ == "__main__":
    main()
