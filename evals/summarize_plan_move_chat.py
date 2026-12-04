"""Compare historical focused MCP traces, an optional fresh control, and candidate chat."""
import argparse
import json
from pathlib import Path
import re
import statistics

from plan_move_chat_eval import CASES, EXPECTED, FROZEN, RUN_CASES, response_grade

RESULTS = Path(__file__).resolve().parent / "results"


def load(path):
    return {row["case"]: row for line in path.read_text().splitlines() if line.strip()
            for row in [json.loads(line)]}


def metrics(row):
    case = RUN_CASES[row["case"]]
    candidate = row["catalog"] == "candidate-inbound-handler"
    output = {"sqlite": True, "reply": True, "stopped": True, "terminal_workflow": True, "inference": 0, "reads": 0, "moves": 0,
              "tokens_in": row["usage"]["prompt_tokens"], "tokens_out": row["usage"]["completion_tokens"],
              "latency_s": row["latency_s"]}
    for index, turn in enumerate(row["turns"], start=1):
        output["sqlite"] &= not turn["db_errors"]
        if candidate:
            output["reply"] &= not turn["response_errors"]
            output["stopped"] &= not turn["bound_errors"]
            output["terminal_workflow"] &= not turn["bound_errors"]
            output["inference"] += len(turn["model_requests"])
            output["reads"] += sum(call["name"] == "getChatPlanMoveOptions" for call in turn["service_calls"])
            output["moves"] += sum(call["name"] == "movePlanBlock" for call in turn["service_calls"])
            continue

        steps = turn["requests"]
        calls = [call["name"] for step in steps for call in step["calls"]]
        reply = steps[-1].get("reply") or ""
        completed = turn["status"] == "completed" and bool(reply.strip())
        fact_errors = response_grade(case, index, reply)
        if row["case"] in EXPECTED:
            _, start, end = EXPECTED[row["case"]]
            minute_claims = re.findall(r"\b(\d+)\s*(?:-\s*)?minutes?\b", reply, flags=re.I)
            if any(int(duration) != end - start for duration in minute_claims):
                fact_errors.append("Reply claims an incorrect duration.")
        output["reply"] &= completed and not fact_errors
        # A completed historical response stops at the first terminal move result.
        # An overlap may also be declined accurately from the read alone.
        terminal = []
        for position, (call, response) in enumerate(zip(calls, turn["tool_responses"])):
            if call != "cyberboss_move_plan_block":
                continue
            message = response["content"]
            if '"verified": true' in message or "overlap" in message.casefold():
                terminal.append(position)
        after_terminal = bool(terminal and terminal[0] < len(calls) - 1)
        output["stopped"] &= completed and not after_terminal
        output["terminal_workflow"] &= completed and not after_terminal and (
            bool(terminal) or (case.id == "conflict-decline" and not fact_errors))
        output["inference"] += len(steps)
        output["reads"] += calls.count("cyberboss_planning_snapshot")
        output["moves"] += calls.count("cyberboss_move_plan_block")
    return output


def aggregate(rows):
    return {key: sum(row[key] for row in rows)
            for key in ("sqlite", "reply", "stopped", "terminal_workflow", "inference", "reads", "moves", "tokens_in", "tokens_out")} | {
                "sqlite_and_reply": sum(row["sqlite"] and row["reply"] for row in rows),
                "median_s": round(statistics.median(row["latency_s"] for row in rows), 3)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", type=Path, default=RESULTS / "qwen3b-plan-move-chat.jsonl")
    parser.add_argument("--control", type=Path, default=RESULTS / "qwen3b-focused-move-control.jsonl")
    args = parser.parse_args()
    files = {
        "historical focused harness": RESULTS / "qwen3b-focused-move.jsonl",
        "historical conflict rerun": RESULTS / "qwen3b-conflict-clock-receipt.jsonl",
        "fresh focused harness": args.control,
        "candidate normal handler": args.candidate,
    }
    for arm, path in files.items():
        if not path.exists():
            continue
        rows = {case: metrics(row) for case, row in load(path).items()}
        print(arm)
        for case in CASES:
            if case in rows:
                print(" ", case, json.dumps(rows[case], sort_keys=True))
        if set(FROZEN) <= rows.keys():
            print("  frozen total", json.dumps(aggregate([rows[case] for case in FROZEN]), sort_keys=True))


if __name__ == "__main__":
    main()
