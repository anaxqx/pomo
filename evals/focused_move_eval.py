"""Evaluate a client-side, two-tool Pomo catalog using the frozen model harness."""
import argparse
from dataclasses import replace
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import tempfile
from urllib.parse import urlsplit

import model_eval as baseline
from model_cases import CASES, DATE, grade

TOOL_NAMES = {"cyberboss_planning_snapshot", "cyberboss_move_plan_block"}
FROZEN = ("move-later", "move-earlier", "repeat-move", "conflict-decline")
CHINESE_REQUEST = f"{DATE} 的安排，下午两点再校对展签吧，上午其他安排照旧。"
CASES_BY_ID = {case.id: case for case in CASES}
CASES_BY_ID["move-later-zh"] = replace(CASES_BY_ID["move-later"], id="move-later-zh",
                                       prompts=(CHINESE_REQUEST,))


def snapshot(database, target=None):
    with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as source:
        if target:
            target.parent.mkdir(parents=True, exist_ok=True)
            with sqlite3.connect(target) as copy:
                source.backup(copy)
        rows = source.execute("SELECT date, plan_json FROM daily_plans ORDER BY date").fetchall()
        return [{"date": date, "blocks": json.loads(document)["blocks"]} for date, document in rows]


def run(args, case):
    with tempfile.TemporaryDirectory(prefix="pomo-focus-eval-") as raw:
        tmp = Path(raw)
        candidate = tmp / "candidate"
        for name in ("bin", "src", "templates"):
            shutil.copytree(baseline.ROOT / name, candidate / name)
        (tmp / "offline.cjs").write_text(baseline.OFFLINE)
        with baseline.server(candidate, True) as proc:
            seed = baseline.RPC(proc, 2, "tools/call", {"name": "cyberboss_call",
                                 "arguments": {"op": "plan.apply", "args": case.seed}})
            if seed.get("isError"):
                raise ValueError(f"Fixture failed: {seed['content']}")
        db = candidate / ".state/live/time-manager/time-manager.sqlite"
        def image(name):
            return snapshot(db, args.proof_dir / case.id / (name + ".sqlite") if args.proof_dir else None)
        before = image("before")
        turns = []
        with baseline.server(candidate, False) as proc:
            exposed = baseline.RPC(proc, 2, "tools/list", {})["tools"]
            selected = [tool for tool in exposed if tool["name"] in TOOL_NAMES]
            if {tool["name"] for tool in selected} != TOOL_NAMES:
                raise RuntimeError("Candidate MCP is missing the direct move/read tools")
            tools = [{"type": "function", "function": {"name": tool["name"], "description": tool["description"],
                                                        "parameters": tool["inputSchema"]}} for tool in selected]
            fingerprint = hashlib.sha256(json.dumps(tools, sort_keys=True).encode()).hexdigest()
            messages = [{"role": "system", "content": baseline.SYSTEM}]
            for index, prompt in enumerate(case.prompts, start=1):
                turn = baseline.turn(args, proc, messages, tools, TOOL_NAMES, prompt)
                # The frozen harness retains each actual tool reply in the conversation.
                since_prompt = max(i for i, msg in enumerate(messages) if msg["role"] == "user")
                turns.append({**turn, "prompt": prompt, "db_errors": grade(case, db),
                              "tool_responses": [msg for msg in messages[since_prompt:] if msg["role"] == "tool"],
                              "after": image(f"after-{index}")})
        requests = [r for turn in turns for r in turn["requests"]]
        usage = {key: sum(r["usage"][key] for r in requests)
                 if all(isinstance((r["usage"] or {}).get(key), int) for r in requests) else None
                 for key in ("prompt_tokens", "completion_tokens", "total_tokens")}
        return {"case": case.id, "series": "held-out-phrasing" if case.id == "move-later-zh" else "frozen",
                "catalog": "focused-move", "tools": sorted(TOOL_NAMES), "catalog_sha256": fingerprint,
                "prompt_date": DATE, "tz": "UTC", "before": before, "turns": turns,
                "pass": all(not turn["db_errors"] for turn in turns), "usage": usage,
                "latency_s": round(sum(turn["latency_s"] for turn in turns), 3)}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--model", default="pomo-eval-qwen")
    p.add_argument("--base-url", default="http://127.0.0.1:12437/v1")
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--proof-dir", type=Path, help="Optional destination for separate synthetic SQLite backups.")
    p.add_argument("--cases", nargs="+", choices=(*FROZEN, "move-later-zh"), default=FROZEN)
    args = p.parse_args()
    url = urlsplit(args.base_url)
    if url.scheme != "http" or url.hostname not in {"localhost", "127.0.0.1", "::1"} or url.username or url.password:
        p.error("Use an HTTP loopback model endpoint")
    args.max_steps, args.max_tokens, args.timeout = 5, 512, 240
    config = {"model": args.model, "endpoint": args.base_url, "max_steps": args.max_steps,
              "max_tokens": args.max_tokens, "temperature": 0, "system_prompt": baseline.SYSTEM,
              "baseline_harness_sha256": hashlib.sha256(Path(baseline.__file__).read_bytes() +
                  Path(__file__).with_name("model_cases.py").read_bytes()).hexdigest(),
              "focused_harness_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    seen = set()
    if args.output.exists():
        for line in args.output.read_text().splitlines():
            row = json.loads(line)
            if row["config"] != config:
                p.error("Use a new trace for the changed configuration")
            seen.add(row["case"])
    with args.output.open("a", buffering=1) as output:
        for case_id in args.cases:
            if case_id in seen:
                continue
            row = run(args, CASES_BY_ID[case_id])
            output.write(json.dumps({"config": config, **row}, ensure_ascii=False) + "\n")
            print(case_id, row["pass"], row["usage"], row["latency_s"], flush=True)


if __name__ == "__main__":
    main()
