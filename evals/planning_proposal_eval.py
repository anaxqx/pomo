"""Exercise durable proposal approval through the real standalone NDJSON interface."""
import argparse
from collections import Counter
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
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
DATE = "2099-07-21"
TODOS = [
    {"title": "Proof the wall labels", "estimatedMinutes": 30},
    {"title": "Prepare the opening recap", "estimatedMinutes": 25},
    {"title": "Check the visitor map", "estimatedMinutes": 20},
]
SCENARIOS = ("restart-approve", "late-calendar", "late-plan")
MEMORY_CASE = "memory-ab"
FIXTURE_SCRIPT = Path(__file__).with_name("planning_proposal_fixture.cjs")
CAPTURE_SCRIPT = Path(__file__).with_name("planning_proposal_capture.cjs")
BUSINESS_TABLES = ("tasks", "fixed_blocks", "timer_sessions", "health_log", "energy_checkins")


def snapshot(database, proof=None):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        if proof:
            proof.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(proof)) as copy:
                conn.backup(copy)
        plans = [{"date": date, "revision": revision, "plan": json.loads(text), "updated_at": updated}
                 for date, revision, text, updated in conn.execute(
                     "SELECT date, revision, plan_json, updated_at FROM daily_plans ORDER BY date")]
        business = {table: list(conn.execute(f"SELECT * FROM {table} ORDER BY 1"))
                    for table in BUSINESS_TABLES}
        counts = {table: conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
                  for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
                  if table.replace("_", "").isalnum() and ("proposal" in table or "receipt" in table)}
        proposal_rows = []
        if "day_plan_proposals" in counts:
            proposal_rows = [{"id": identifier, "owner": owner, "request_id": request_id,
                              "terminal": json.loads(receipt).get("status") if receipt else None,
                              "resolved_at": resolved}
                             for identifier, owner, request_id, receipt, resolved in conn.execute(
                                 "SELECT id, owner, request_id, receipt_json, resolved_at "
                                 "FROM day_plan_proposals ORDER BY request_id")]
        fixed = list(conn.execute(
            "SELECT title, start_at, end_at FROM fixed_blocks WHERE date = ? AND deleted_at IS NULL ORDER BY start_at",
            (DATE,)))
        identities = dict(conn.execute("SELECT id, title FROM tasks"))
        return {"plans": plans, "business": business, "metadata_counts": counts,
                "fixed": fixed, "task_ids": identities, "proposal_rows": proposal_rows}


def business_state(state):
    return state["plans"], state["business"]


def plan_state(state):
    return next(plan for plan in state["plans"] if plan["date"] == DATE)


def minute(clock):
    h, m = map(int, clock.split(":"))
    return h * 60 + m


def interval_from_iso(instant):
    return minute(instant[11:16])


def proposal_errors(proposal, state, expected_durations=None):
    if not isinstance(proposal, dict):
        return ["No proposal returned."]
    errors = []
    if proposal.get("date") != DATE:
        errors.append("Proposed date differs from the fixture.")
    blocks = proposal.get("blocks")
    if not isinstance(blocks, list):
        return errors + ["Proposal has no blocks list."]
    durations = expected_durations or {task["title"]: task["estimatedMinutes"] for task in TODOS}
    if Counter(block.get("title") for block in blocks) != Counter(durations.keys()):
        errors.append("Proposal does not schedule all three requested tasks exactly once.")
    intervals = []
    for block in blocks:
        try:
            lo, hi = minute(block["start"]), minute(block["end"])
        except (ValueError, TypeError, KeyError):
            errors.append("Proposal contains an invalid wall-clock interval.")
            continue
        if hi - lo != durations.get(block.get("title")):
            errors.append("Proposal altered a requested task duration.")
        if lo < 540 or hi > 1020 or hi <= lo:
            errors.append("Proposal uses time outside the requested working day.")
        if any(lo < interval_from_iso(end) and hi > interval_from_iso(start) for _, start, end in state["fixed"]):
            errors.append("Proposal overlaps a fixed commitment.")
        intervals.append((lo, hi))
    for (_, prev_end), (start, _) in zip(sorted(intervals), sorted(intervals)[1:]):
        if start < prev_end:
            errors.append("Proposed task intervals overlap.")
    return errors


def applied_errors(proposal, before, after):
    errors = []
    old, new = plan_state(before), plan_state(after)
    if new["revision"] != old["revision"] + 1:
        errors.append("Approval did not write exactly one new plan revision.")
    if before["plans"][1:] != after["plans"][1:]:
        errors.append("Approval changed the unrelated next-day plan.")
    if before["business"] != after["business"]:
        errors.append("Approval touched tasks, fixed blocks, timers, or health rows.")
    expected = Counter((block["title"], minute(block["start"]), minute(block["end"]))
                       for block in proposal["blocks"])
    actual = Counter((after["task_ids"].get(block.get("taskId")), block["startMinute"], block["endMinute"])
                     for block in new["plan"]["blocks"])
    if expected != actual:
        errors.append("Stored linked tasks and time ranges do not match the reviewed proposal.")
    return errors


def proposal_request(identifier, include_memory=False, implicit_first=False):
    todos = [{"title": TODOS[0]["title"]}, *TODOS[1:]] if implicit_first else TODOS
    return {"id": identifier, "type": "propose_plan", "date": DATE, "todos": todos,
            "dayStart": "09:00", "dayEnd": "17:00", "includeRecovery": True,
            "includeMemory": include_memory,
            "text": "Plan all three listed tasks around the calendar. Leave room between work blocks."}


def run_case(args, scenario):
    with tempfile.TemporaryDirectory(prefix="pomo-proposal-eval-") as scratch:
        folder = Path(scratch)
        candidate = folder / "candidate"
        candidate.mkdir()
        for name in ("src", "bin", "templates"):
            shutil.copytree(args.source_root / name, candidate / name)
        shutil.copyfile(FIXTURE_SCRIPT, candidate / "fixture.cjs")
        shutil.copyfile(CAPTURE_SCRIPT, candidate / "capture.cjs")
        database = candidate / ".state/standalone/time-manager/time-manager.sqlite"
        model_trace = folder / "inference.jsonl"
        environment = {
            "PATH": os.environ["PATH"], "HOME": str(folder), "TZ": "UTC", "POMO_TIME_ZONE": "UTC",
            "NODE_PATH": str(ROOT / "node_modules"), "POMO_PLAN_MOVE_ENDPOINT": args.endpoint,
            "POMO_PLAN_MOVE_MODEL": args.model, "POMO_EVAL_MODEL_TRACE": str(model_trace),
            "POMO_EVAL_NOW": DATE + "T07:00:00Z", "POMO_EVAL_ARM": scenario,
            "POMO_EVAL_FIXTURE_MODEL": str(args.fixture_model).lower(),
        }
        events = []
        errors = []

        def check(condition, message):
            if not condition:
                errors.append(message)

        def seed(operation, extra=None):
            command = ["node", str(candidate / "fixture.cjs"), operation, DATE]
            if extra is not None:
                command.append(json.dumps(extra, ensure_ascii=False))
            subprocess.run(command, cwd=candidate, env=environment, check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=15)

        def image(label):
            proof = args.proof_dir / scenario / f"{label}.sqlite" if args.proof_dir else None
            state = snapshot(database, proof)
            events.append({"event": "sqlite", "label": label, **state})
            return state

        seen_processes = []

        def launch(client_id="fixture-planner"):
            process = subprocess.Popen(
                ["node", "--require", str(candidate / "capture.cjs"), str(candidate / "bin/pomo-standalone.js"),
                 "--client-id", client_id],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                cwd=candidate, env=environment,
            )
            seen_processes.append(process)
            events.append({"event": "launch", "pid": process.pid, "client_id": client_id})
            return process

        def send(process, request):
            started = time.monotonic()
            process.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
            process.stdin.flush()
            if not select.select([process.stdout], [], [], args.timeout)[0]:
                raise TimeoutError(f"No standalone response to {request['type']}.")
            output = process.stdout.readline()
            if not output:
                raise RuntimeError(f"Standalone exited for {request['type']} with status {process.poll()}.")
            reply = json.loads(output)
            events.append({"event": "standalone", "pid": process.pid, "request": request,
                           "reply": reply, "latency_s": round(time.monotonic() - started, 5)})
            return reply

        def reply_status(reply):
            result = reply.get("result")
            if result is None:
                result = {k: v for k, v in reply.items() if k not in {"protocol", "id", "elapsedMs"}}
            return result.get("status"), result

        def propose(process, identifier, state, include_memory=False, implicit_first=False):
            status, result = reply_status(send(process, proposal_request(identifier, include_memory, implicit_first)))
            check(status == "proposed", f"{identifier} did not return proposed status.")

            proposal = result.get("proposal")
            memory_durations = {todo["title"]: todo["estimatedMinutes"] for todo in TODOS}
            if include_memory and implicit_first:
                memory_durations[TODOS[0]["title"]] += 20
            errors.extend(proposal_errors(proposal, state, memory_durations))
            return proposal

        def confirm(process, identifier, proposal_id):
            return reply_status(send(process, {"id": identifier, "type": "confirm_plan", "proposalId": proposal_id}))

        def stop(process, abrupt=False):
            if abrupt:
                process.kill()
            else:
                send(process, {"id": "finish", "type": "shutdown"})
            process.wait(timeout=10)
            events.append({"event": "exit", "pid": process.pid, "abrupt": abrupt, "code": process.returncode})

        def workflow():
            seed("seed")
            if scenario == MEMORY_CASE:
                seed("memory")
            initial = image("before")
            host = launch()
            if scenario == MEMORY_CASE:
                first = propose(host, "memory-off", initial, implicit_first=True)
                second = propose(host, "memory-on", initial, include_memory=True, implicit_first=True)
                if first and second:
                    check(first.get("context", {}).get("usedMemory") is False, "The control draft claimed to use memory.")
                    check(second.get("context", {}).get("usedMemory") is True, "The opted-in draft omitted its memory flag.")
                    cold = next((block for block in first.get("blocks", []) if block["title"] == TODOS[0]["title"]), {})
                    warm = next((block for block in second.get("blocks", []) if block["title"] == TODOS[0]["title"]), {})
                    check((cold.get("estimatedMinutes"), cold.get("planningMinutes"), cold.get("bufferMinutes")) == (30, 30, 0),
                          "Control proposal did not preserve the 30-minute saved estimate.")
                    check((warm.get("estimatedMinutes"), warm.get("planningMinutes"), warm.get("bufferMinutes")) == (30, 50, 20),
                          "The opted-in proposal did not add the expected 20-minute buffer without rewriting the estimate.")
                    events.append({"event": "memory_schedule_comparison", "without_memory": first.get("blocks"),
                                   "with_memory": second.get("blocks")})
                check(business_state(image("after-drafts")) == business_state(initial),
                      "Exploratory memory drafts changed business state.")
                stop(host)
                return
            proposal = propose(host, "draft-original", initial)
            drafted = image("after-draft")
            check(business_state(drafted) == business_state(initial), "Draft altered business state before approval.")
            if proposal:
                context = proposal.get("context", {}).get("recovery")
                check(isinstance(context, dict) and context.get("pacing") == "lower",
                      "Draft preview did not acknowledge opt-in coarse recovery.")
            if not proposal or not proposal.get("id") or not proposal.get("blocks"):
                return
            check([(row["id"], row["terminal"]) for row in drafted["proposal_rows"]] == [(proposal["id"], None)],
                  "Expected one durable pending proposal and no terminal receipt.")
            # SIGKILL here makes the persistence check independent of graceful shutdown.
            stop(host, abrupt=True)
            host = launch()
            _, replay = reply_status(send(host, proposal_request("draft-original")))
            check(replay.get("proposal") == proposal, "A duplicate proposal request returned a different draft after restart.")
            stranger = launch("separate-fixture-client")
            stranger_status, _ = confirm(stranger, "foreign-confirm", proposal["id"])
            check(stranger_status == "not_found", "Another client could see or approve the proposal.")
            check(image("after-foreign-confirm") == drafted, "Foreign confirmation changed SQLite.")
            stop(stranger)
            if scenario in ("late-calendar", "late-plan"):
                if scenario == "late-calendar":
                    seed(scenario, {"start": proposal["blocks"][0]["start"], "end": proposal["blocks"][0]["end"]})
                else:
                    seed(scenario)
                prior = image("after-independent-change")
                status, stale_reply = confirm(host, "confirm-stale", proposal["id"])
                check(status == "stale", "The stale proposal did not return a stale receipt.")
                if scenario == "late-calendar":
                    detail = stale_reply.get("conflict") or {}
                    check(stale_reply.get("reason") == "fixed_conflict"
                          and detail.get("fixedTitle") == "Fixture late calendar commitment"
                          and detail.get("fixedStart") == proposal["blocks"][0]["start"]
                          and detail.get("fixedEnd") == proposal["blocks"][0]["end"],
                          "Late-calendar receipt does not identify the actual conflicting commitment and range.")
                else:
                    check(stale_reply.get("reason") == "plan_changed", "Stale plan revision had an incorrect reason.")
                stale_state = image("after-stale")
                check(business_state(stale_state) == business_state(prior), "The stale approval changed business state.")
                check([row["terminal"] for row in stale_state["proposal_rows"]] == ["stale"],
                      "Stale terminal receipt was not persisted.")
                old_id = proposal["id"]
                proposal = propose(host, "draft-revised", prior)
                check(business_state(image("after-redraft")) == business_state(prior),
                      "The revised draft changed business state before approval.")
                if not proposal or not proposal.get("id") or not proposal.get("blocks"):
                    return
                check(proposal["id"] != old_id, "Redrafting reused the stale proposal ID.")
            else:
                prior = drafted
            status, receipt = confirm(host, "confirm-reviewed", proposal["id"])
            check(status == "applied", "Approval did not return an applied receipt.")
            applied = image("after-confirm")
            errors.extend(applied_errors(proposal, prior, applied))
            terminal = [(row["id"], row["terminal"]) for row in applied["proposal_rows"] if row["terminal"] == "applied"]
            check(terminal == [(proposal["id"], "applied")], "SQLite did not persist exactly one applied terminal receipt.")
            stop(host)
            host = launch()
            dup_status, dup_receipt = confirm(host, "confirm-reviewed", proposal["id"])
            check((dup_status, dup_receipt) == (status, receipt), "Identical delivery did not replay the exact apply receipt.")
            second_status, second_receipt = confirm(host, "repeated-confirmation", proposal["id"])
            check((second_status, second_receipt) == (status, receipt),
                  "A new delivery ID did not replay the exact terminal receipt for the proposal.")
            if scenario in ("late-calendar", "late-plan"):
                old_status, old_receipt = confirm(host, "replay-stale", old_id)
                check((old_status, old_receipt) == ("stale", stale_reply),
                      "A stale proposal changed its terminal receipt after the new proposal was accepted.")
            final = image("after-duplicate")
            check(final == applied, "Duplicate approvals wrote to SQLite.")
            stop(host)

        try:
            workflow()
        except (TimeoutError, RuntimeError, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            errors.append(f"Infrastructure or protocol error: {exc}")
        finally:
            for process in seen_processes:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=10)
                for stream in [process.stdin, process.stdout, process.stderr]:
                    stream.close()

        calls = [json.loads(line) for line in model_trace.read_text().splitlines()] if model_trace.exists() else []
        if events and any(event["event"] == "standalone" for event in events):
            expected_calls = 1 if scenario == "restart-approve" else 2
            check(len(calls) == expected_calls, f"Expected {expected_calls} model call(s) only for new proposals.")
        payloads = []
        for call in calls:
            request = call.get("request", {})
            content = json.dumps(request, ensure_ascii=False)
            try:
                payload = json.loads(request["messages"][-1]["content"])
            except (KeyError, IndexError, TypeError, ValueError):
                errors.append("Could not inspect a structured model prompt.")
                continue
            payloads.append(payload)
            check(payload.get("recovery", {}).get("pacing") == "lower",
                  "Model did not receive coarse opt-in recovery.")
            check(all(value not in content for value in (
                "FIXTURE_HEALTH_TEXT_DO_NOT_SHARE", "FIXTURE_PRIOR_LABELS", "FIXTURE_ENERGY_NOTE_DO_NOT_SHARE",
                "google_health", "05:40",
                "Fixture fixed staff briefing", "Fixture fixed gallery preview", "Fixture late calendar commitment",
            )), "Model request disclosed raw recovery data or fixed event titles.")
        if scenario == MEMORY_CASE and len(payloads) == 2:
            check("memory" not in payloads[0], "The model received memory without opt-in.")
            memory = payloads[1].get("memory", {})
            check(memory.get("windowDays") == 30, "The memory window was not bounded to 30 days.")
            check(memory.get("estimates") == {"sampleCount": 5, "usable": True, "medianEstimatedMinutes": 25,
                                               "medianObservedMinutes": 40, "observedToEstimatedRatio": 1.6},
                  "Verified estimate aggregates were missing or differed from the historical fixture.")
            check(memory.get("focus", {}).get("windows") == [{"startHour": 12, "endHour": 17, "dayCount": 5, "sessionCount": 5}],
                  "Verified focus window did not match the five prior focus days.")
            check(memory.get("selfReportedEnergy") == {"level": "medium", "checkedAt": DATE + "T06:15:00.000Z"},
                  "The fresh user check-in was missing or included unintended fields.")
        usage = {}
        for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
            values = [(call.get("data", {}).get("usage") or {}).get(key) for call in calls]
            usage[key] = sum(values) if values and all(isinstance(n, int) for n in values) else None
        return {"scenario": scenario, "pass": not errors, "errors": errors, "events": events,
                "model_calls": calls, "usage": usage,
                "model_latency_s": round(sum(call["latency_s"] for call in calls), 5)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", default="http://127.0.0.1:12437/v1/chat/completions")
    parser.add_argument("--model", default="pomo-eval-qwen")
    parser.add_argument("--fixture-model", action="store_true", help="Use the isolated deterministic transport fixture.")
    parser.add_argument("--output", type=Path, required=True, help="New append-only JSONL evidence file.")
    parser.add_argument("--proof-dir", type=Path, help="Optional SQLite backups from each checkpoint.")
    parser.add_argument("--scenarios", nargs="+", default=SCENARIOS, choices=(*SCENARIOS, MEMORY_CASE))
    parser.add_argument("--timeout", type=int, default=100)
    args = parser.parse_args()
    url = urlsplit(args.endpoint)
    if url.scheme != "http" or url.hostname not in {"127.0.0.1", "::1"} or url.username or url.password:
        parser.error("Use a loopback HTTP model endpoint.")
    passed = []
    # Use one immutable snapshot for every specification, even if the workspace
    # product source changes while the local model is processing another case.
    with tempfile.TemporaryDirectory(prefix="pomo-proposal-source-") as frozen:
        args.source_root = Path(frozen)
        for name in ("src", "bin", "templates"):
            shutil.copytree(ROOT / name, args.source_root / name)
        product_files = ("bin/pomo-standalone.js", "src/core/standalone-host.js",
                         "src/core/local-planning-model.js", "src/services/time-manager-service.js",
                         "src/services/planning-service.js", "src/services/planning-memory.js")
        copies = [args.source_root / name for name in product_files]
        copies += sorted((args.source_root / "src").rglob("*proposal*.js"))
        harness = [Path(__file__), FIXTURE_SCRIPT, CAPTURE_SCRIPT]
        fingerprints = {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in harness}
        fingerprints.update({str(p.relative_to(args.source_root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in copies})
        config = {"engine": "deterministic transport fixture" if args.fixture_model else "local LM Studio model",
                  "model": args.model, "endpoint": args.endpoint, "fixture_date": DATE,
                  "fixture_time_zone": "UTC", "sources_sha256": fingerprints}
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("x", buffering=1) as out:
            for scenario in args.scenarios:
                row = run_case(args, scenario)
                out.write(json.dumps({"config": config, **row}, ensure_ascii=False) + "\n")
                print(scenario, row["pass"], row["usage"], row["errors"], flush=True)
                passed.append(row["pass"])
    return 0 if all(passed) else 1


if __name__ == "__main__":
    raise SystemExit(main())
