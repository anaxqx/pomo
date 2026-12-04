"""Verify Kobe's fictional limited-window replan through the standalone protocol."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import select
import shutil
import sqlite3
import subprocess
import tempfile
import time

from planning_proposal_eval import CAPTURE_SCRIPT, ROOT, interval_from_iso, minute

DATE = "2026-12-04"
NOW = DATE + "T12:10:00Z"
SELECTED = {"Inspect the cardboard tunnel": 25, "Pack snacks for the burrow": 20}
CHECKPOINTS = ("before", "first-draft", "late-event", "late-timer", "stale", "redraft", "approved", "duplicate")
FIXTURE = Path(__file__).with_name("kobe_window_fixture.cjs")
PREFERENCES = (
    "Kobe here. The burrow party is sooner than I thought! Rework only snack packing and tunnel "
    "inspection this afternoon. Snacks first if they fit. My wheel session and the rest of the day stay as they are."
)


def save_state(database, proof=None):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        if proof:
            proof.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(proof)) as copy:
                conn.backup(copy)

        def rows(sql, args=()):
            return [dict(row) for row in conn.execute(sql, args)]

        plans = rows("SELECT * FROM daily_plans ORDER BY date")
        for plan in plans:
            plan["plan"] = json.loads(plan.pop("plan_json"))
        proposals = rows("SELECT id, request_id, receipt_json FROM day_plan_proposals ORDER BY request_id")
        for proposal in proposals:
            receipt = proposal.pop("receipt_json")
            proposal["receipt"] = json.loads(receipt) if receipt else None
        return {
            "plans": plans,
            "tasks": rows("SELECT * FROM tasks ORDER BY id"),
            "fixed": rows("SELECT * FROM fixed_blocks ORDER BY start_at, id"),
            "timer": rows("SELECT * FROM timer_sessions ORDER BY start_at"),
            "proposals": proposals,
            "integrity": conn.execute("PRAGMA quick_check").fetchone()[0],
        }


def business(snapshot):
    return {key: snapshot[key] for key in ("plans", "tasks", "fixed", "timer")}


def blocks(snapshot):
    plan = next(plan for plan in snapshot["plans"] if plan["date"] == DATE)
    return {block["key"]: block for block in plan["plan"]["blocks"]}


def revision(snapshot):
    return next(plan["revision"] for plan in snapshot["plans"] if plan["date"] == DATE)


def proposal_request(identifier, after_calendar_change=False):
    note = "The seed cart just got a time on my calendar. " if after_calendar_change else ""
    return {
        "id": identifier, "type": "propose_plan", "scope": "window", "date": DATE,
        "dayStart": "12:00", "dayEnd": "17:00", "todos": list(SELECTED),
        "text": note + PREFERENCES,
    }


def active_timer(state):
    active = next(session for session in state["timer"] if session["active"])
    start = interval_from_iso(active["start_at"])
    end = start + active["planned_minutes"] + (active["paused_seconds"] or 0) // 60
    task = next(task for task in state["tasks"] if task["id"] == active["task_id"])
    return task["title"], start, end


def clock(minute_value):
    return f"{minute_value // 60:02}:{minute_value % 60:02}"


def valid_intervals(proposal, state):
    errors = []
    if proposal.get("scope") != "window" or proposal.get("window") != {"start": "12:00", "end": "17:00"}:
        errors.append("Preview did not return the exact selected window.")
    timer_name, timer_begin, timer_end = active_timer(state)
    expected_timer = {"title": timer_name, "start": clock(timer_begin), "end": clock(timer_end)}
    if proposal.get("activeTimer") != expected_timer or proposal.get("availableFrom") != "12:10":
        errors.append("Preview did not identify the actual running timer and the current-time floor.")
    retained = {item.get("title") for item in proposal.get("retainedBlocks", [])}
    if retained != {"Sort the sunflower seeds", "Tune the squeaky wheel", "Count the nesting scraps", "Evening wheel club"}:
        errors.append("Preview did not identify the four retained blocks.")
    proposed = proposal.get("blocks") or []
    if sorted(block.get("title") for block in proposed) != sorted(SELECTED):
        errors.append("The preview must propose exactly the two selected task blocks.")
    fixed = [(interval_from_iso(event["start_at"]), interval_from_iso(event["end_at"]))
             for event in state["fixed"] if event["date"] == DATE and not event["deleted_at"]]
    protected = [(block["startMinute"], block["endMinute"]) for block in blocks(state).values()
                 if block["title"] not in SELECTED]
    protected.append((timer_begin, timer_end))
    preceding = []
    for block in proposed:
        try:
            start, end = minute(block["start"]), minute(block["end"])
        except (KeyError, ValueError, TypeError, AttributeError):
            errors.append("Preview contained an unreadable plan interval.")
            continue
        if not (720 <= start < end <= 1020) or end - start != SELECTED.get(block.get("title")):
            errors.append("Preview resized a task or put it outside the selected window.")
        if any(start < other_end and end > other_start for other_start, other_end in fixed + protected + preceding):
            errors.append("Preview overlaps an unselected block, fixed event or another proposed task.")
        preceding.append((start, end))
    return errors


def application_errors(proposal, before, after):
    errors = []
    old, new = blocks(before), blocks(after)
    if revision(after) != revision(before) + 1:
        errors.append("Approval did not advance the day plan exactly one revision.")
    if before["tasks"] != after["tasks"] or before["fixed"] != after["fixed"] or before["timer"] != after["timer"]:
        errors.append("Approval wrote to tasks, fixed commitments or actual timer sessions.")
    if [plan for plan in before["plans"] if plan["date"] != DATE] != [
            plan for plan in after["plans"] if plan["date"] != DATE]:
        errors.append("Approval affected the next day's plan.")
    if set(new) != set(old):
        errors.append("Approval removed or replaced an original plan block identity.")
    times = {block["title"]: (minute(block["start"]), minute(block["end"])) for block in proposal["blocks"]}
    moved = 0
    for key in old.keys() & new.keys():
        original, current = old[key], new[key]
        if original["title"] in SELECTED:
            preserved_fields = {field for field in original if field not in {"startMinute", "endMinute", "startAt", "endAt"}}
            if any(original[field] != current.get(field) for field in preserved_fields):
                errors.append(f"Approval changed task identity or metadata for {original['title']}.")
            original_time = original["startMinute"], original["endMinute"]
            actual_time = current["startMinute"], current["endMinute"]
            if actual_time != times.get(original["title"]):
                errors.append(f"Saved time for {original['title']} differs from what Kobe approved.")
            moved += actual_time != original_time
        elif original != current:
            errors.append(f"Unselected block changed: {original['title']}.")
    if not moved:
        errors.append("Fresh proposal did not move either selected task.")
    return errors


def run(args):
    with tempfile.TemporaryDirectory(prefix="pomo-kobe-window-") as root:
        tmp = Path(root)
        for name in ("bin", "src"):
            shutil.copytree(ROOT / name, tmp / name)
        product_names = ["bin/pomo-standalone.js", "src/core/standalone-host.js",
                         "src/core/local-planning-model.js", "src/services/time-manager-service.js", "src/services/day-plan-proposals.js",
                         "src/services/planning-service.js", "src/services/planning-window.js"]
        products = [tmp / name for name in product_names]
        fingerprints = {str(file.relative_to(tmp)): hashlib.sha256(file.read_bytes()).hexdigest() for file in products}
        for file in (Path(__file__), FIXTURE, CAPTURE_SCRIPT):
            fingerprints[str(file.relative_to(ROOT))] = hashlib.sha256(file.read_bytes()).hexdigest()
        (tmp / "evals").mkdir()
        shutil.copyfile(FIXTURE, tmp / "evals" / FIXTURE.name)
        shutil.copyfile(CAPTURE_SCRIPT, tmp / "capture.cjs")
        database = tmp / ".state/standalone/time-manager/time-manager.sqlite"
        database.parent.mkdir(parents=True)
        model_trace = tmp / "inferences.jsonl"
        env = {
            "PATH": os.environ["PATH"], "HOME": str(tmp), "NODE_PATH": str(ROOT / "node_modules"),
            "TZ": "UTC", "POMO_TIME_ZONE": "UTC", "POMO_EVAL_NOW": NOW, "POMO_EVAL_ARM": "kobe-window",
            "POMO_PLAN_MOVE_MODEL": args.model, "POMO_PLAN_MOVE_ENDPOINT": args.endpoint,
            "POMO_EVAL_MODEL_TRACE": str(model_trace), "POMO_EVAL_FIXTURE_MODEL": str(args.fixture_model).lower(),
        }

        events = []
        errors = []

        def check(condition, error):
            if not condition:
                errors.append(error)

        def seed(operation, interval=None):
            command = ["node", str(tmp / "evals" / FIXTURE.name), operation, str(database)]
            if interval:
                command.append(json.dumps(interval))
            subprocess.run(command, cwd=tmp, env=env, check=True, capture_output=True, text=True, timeout=15)

        def state(label):
            assert label in CHECKPOINTS
            path = None if args.proof_dir is None else args.proof_dir / f"{label}.sqlite"
            image = save_state(database, path)
            check(image["integrity"] == "ok", f"SQLite integrity check failed at {label}.")
            events.append({"event": "sqlite", "label": label, "state": image})
            return image

        def request(child, payload):
            start = time.monotonic()
            child.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            child.stdin.flush()
            if not select.select([child.stdout], [], [], args.timeout)[0]:
                raise TimeoutError(f"Standalone request timed out: {payload['id']}")
            line = child.stdout.readline()
            if not line:
                raise RuntimeError(f"Standalone closed for {payload['id']}.")
            response = json.loads(line)
            events.append({"event": "standalone", "request": payload, "reply": response,
                           "seconds": round(time.monotonic() - start, 5)})
            return {key: value for key, value in response.items() if key not in {"id", "elapsedMs", "protocol"}}

        def workflow(child):
            before = state("before")
            check(len(before["timer"]) == 2 and before["timer"][0]["end_at"] == DATE + "T09:10:00.000Z"
                  and before["timer"][1]["active"] == 1,
                  "The completed morning and currently running timer fixtures were not present.")
            first = request(child, proposal_request("kobe-first-draft"))
            draft = state("first-draft")
            check(business(draft) == business(before), "Publishing the first preview wrote to the plan or timer data.")
            check(first.get("status") == "proposed", "The first scoped draft did not reach the preview stage.")
            if not first.get("proposal"):
                return
            proposal = first["proposal"]
            errors.extend(valid_intervals(proposal, before))
            if not proposal.get("blocks"):
                return
            candidate = proposal["blocks"][0]
            interval = {key: candidate[key] for key in ("start", "end")}
            timer_injected = args.injection == "timer"
            seed("new-timer" if timer_injected else "late", interval)
            late = state("late-timer" if timer_injected else "late-event")
            check(late["plans"] == before["plans"], "The independent fixture change rewrote the saved day plan.")
            if timer_injected:
                check(late["fixed"] == before["fixed"] and len(late["timer"]) == len(before["timer"]) + 1,
                      "The independent timer injection did not produce a new actual session.")
            else:
                check(len(late["fixed"]) == len(before["fixed"]) + 1 and late["timer"] == before["timer"],
                      "The independent calendar injection changed the wrong real records.")

            stale_request = {"id": "kobe-confirm-stale", "type": "confirm_plan", "proposalId": proposal["id"]}
            old_receipt = request(child, stale_request)
            stale = state("stale")
            conflict = old_receipt.get("conflict") or {}
            if timer_injected:
                title, start, end = active_timer(late)
                reason = "active_timer_conflict"
                subject = {"timerTitle": title, "timerStart": clock(start), "timerEnd": clock(end)}
            else:
                reason = "fixed_conflict"
                subject = {"fixedTitle": "The seed cart arrives", "fixedStart": interval["start"], "fixedEnd": interval["end"]}
            check(old_receipt.get("status") == "stale" and old_receipt.get("reason") == reason
                  and conflict.get("title") == candidate["title"]
                  and all(conflict.get(key) == value for key, value in subject.items()),
                  "The stale rejection did not name the real blocker, task and conflicting time.")
            check(business(stale) == business(late), "The stale confirmation changed plan, task, calendar or timer records.")

            redraft_request = proposal_request("kobe-fresh-draft", after_calendar_change=not timer_injected)
            if timer_injected:
                redraft_request["text"] = "I began counting nesting scraps. " + redraft_request["text"]
            revised = request(child, redraft_request)
            redraft = state("redraft")
            check(business(redraft) == business(late), "The fresh preview applied changes before approval.")
            check(revised.get("status") == "proposed", "The revised scoped draft did not reach the preview stage.")
            if not revised.get("proposal"):
                return
            fresh = revised["proposal"]
            check(fresh["id"] != proposal["id"], "The redraft reused the stale proposal ID.")
            errors.extend(valid_intervals(fresh, late))
            confirm = {"id": "kobe-approve-fresh", "type": "confirm_plan", "proposalId": fresh["id"]}
            receipt = request(child, confirm)
            saved = state("approved")
            check(receipt.get("status") == "applied" and (receipt.get("receipt") or {}).get("verified") is True,
                  "The real confirmation did not return a verified applied receipt.")
            errors.extend(application_errors(fresh, late, saved))

            duplicate = request(child, {**confirm, "id": "kobe-approve-again"})
            stale_again = request(child, {**stale_request, "id": "kobe-stale-again"})
            replayed = state("duplicate")
            check(duplicate == receipt and stale_again == old_receipt, "A duplicate request changed a terminal receipt.")
            check(replayed == saved, "A repeated confirmation wrote again.")
            request(child, {"id": "kobe-stop", "type": "shutdown"})

        seed("seed")
        with subprocess.Popen(
            ["node", "--require", str(tmp / "capture.cjs"), str(tmp / "bin/pomo-standalone.js"),
             "--client-id", "kobe-fixture"],
            cwd=tmp, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        ) as child:
            try:
                workflow(child)
            except (OSError, KeyError, RuntimeError, TimeoutError, ValueError, TypeError, subprocess.SubprocessError) as exc:
                errors.append(f"Fixture infrastructure or protocol error: {exc}")
            finally:
                child.stdin.close()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
        model_calls = [json.loads(line) for line in model_trace.read_text().splitlines()] if model_trace.exists() else []
        check(len(model_calls) == 2, "Expected one model call per new draft and zero for approval or receipt replay.")
        for call in model_calls:
            user = call["request"]["messages"][-1]["content"]
            check(all(name not in user for name in ("Burrow council", "Water bottle refill", "The seed cart arrives")),
                  "The request disclosed a fixed event title to the model.")
        usage = {}
        for key in ("prompt_tokens", "completion_tokens"):
            counts = [(call.get("data", {}).get("usage") or {}).get(key) for call in model_calls]
            usage[key] = sum(counts) if counts and all(isinstance(count, int) for count in counts) else None
        return {
            "fixture": "The fictional schedule stars Kobe the hamster. All records are synthetic.",
            "instant": NOW, "injection": args.injection,
            "arm": "deterministic transport fixture" if args.fixture_model else "real local model",
            "model": args.model, "pass": not errors, "errors": errors,
            "events": events, "inferences": model_calls, "usage": usage, "sources_sha256": fingerprints,
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--proof-dir", type=Path)
    parser.add_argument("--model", default="pomo-eval-qwen")
    parser.add_argument("--endpoint", default="http://127.0.0.1:12437/v1/chat/completions")
    parser.add_argument("--fixture-model", action="store_true")
    parser.add_argument("--injection", choices=("calendar", "timer"), default="calendar")
    parser.add_argument("--timeout", type=int, default=100)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as stream:
        outcome = run(args)
        stream.write(json.dumps(outcome, ensure_ascii=False) + "\n")
    print(outcome["pass"], outcome["usage"], outcome["errors"], flush=True)
    return 0 if outcome["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
