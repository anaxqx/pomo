"""Compare the original Pomo MCP catalogs against a local chat-completions model."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import time
from urllib import error, parse, request

from model_cases import CASES, grade

ROOT = Path(__file__).resolve().parents[1]
RPC = runpy.run_path(str(ROOT / "evals/check-mcp.py"))["rpc"]
SYSTEM = (
    "You are a personal scheduling assistant. Use the supplied Pomo tools to read the actual plan "
    "before deciding what to change. Carry out authorized edits and verify the stored result. "
    "Preserve unrelated blocks, links to existing tasks, and commitments. Use the available tool "
    "schemas and returned data. Respond briefly. A proposed plan in chat does not save it."
)
# The real tools see only the synthetic state and cannot contact a provider or start a subprocess.
OFFLINE = """
const deny = () => { throw new Error("External access disabled for synthetic evaluation."); };
globalThis.fetch = deny;
require('node:net').Socket.prototype.connect = deny;
require('node:dgram').createSocket = deny;
const cp = require('node:child_process');
for (const key of ['spawn','exec','execFile','fork','spawnSync','execSync','execFileSync']) cp[key] = deny;
"""


@contextmanager
def server(candidate, compact):
    cmd = [shutil.which("node"), "--require", str(candidate.parent / "offline.cjs"),
           str(candidate / "bin/cyberboss.js"), "tool-mcp-server", "--live"]
    env = {"PATH": os.environ["PATH"], "HOME": str(candidate.parent), "TZ": "UTC",
           "POMO_TIME_ZONE": "UTC", "POMO_CHANNEL": "offline", "NODE_PATH": str(ROOT / "node_modules"),
           "POMO_TOOL_COMPACT_CATALOG": str(compact).lower()}
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          text=True, cwd=candidate, env=env) as proc:
        try:
            RPC(proc, 1, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                        "clientInfo": {"name": "pomo-model-eval", "version": "1"}})
            proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
            yield proc
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()


def completions(args, messages, tools):
    body = {"model": args.model, "messages": messages, "tools": tools, "temperature": 0,
            "max_tokens": args.max_tokens, "stream": False}
    req = request.Request(args.base_url.rstrip("/") + "/chat/completions",
                          json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        with request.build_opener(request.ProxyHandler({})).open(req, timeout=args.timeout) as value:
            data = json.load(value)
    except error.HTTPError as exc:
        raise RuntimeError(f"Model endpoint HTTP {exc.code}: {exc.read(700).decode(errors='replace')}") from exc
    if not data.get("choices"):
        raise RuntimeError(f"No model choices: {str(data.get('error', 'empty response'))[:500]}")
    if data.get("model") != args.model:
        raise RuntimeError(f"Expected model {args.model!r}, endpoint returned {data.get('model')!r}")
    return data


def turn(args, proc, messages, tools, names, prompt):
    trace = []
    messages.append({"role": "user", "content": prompt})
    start = time.monotonic()
    status = "step_limit"
    for step in range(args.max_steps):
        begin = time.monotonic()
        response = completions(args, messages, tools)
        choice = response["choices"][0]
        msg = choice["message"]
        calls = msg.get("tool_calls") or []
        item = {"latency_s": round(time.monotonic() - begin, 3), "usage": response.get("usage"),
                "finish_reason": choice.get("finish_reason"), "calls": []}
        trace.append(item)
        assistant = {"role": "assistant", "content": msg.get("content") or ""}
        if calls:
            assistant["tool_calls"] = calls
        messages.append(assistant)
        if not calls:
            status = "length" if choice.get("finish_reason") == "length" else "completed"
            item["reply"] = assistant["content"][:1500]
            break
        for i, call in enumerate(calls):
            fn = call.get("function") or {}
            name = fn.get("name")
            try:
                arguments = json.loads(fn["arguments"])
                if name not in names or not isinstance(arguments, dict):
                    raise ValueError("Use a listed tool and a JSON object for arguments.")
            except (ValueError, KeyError, TypeError) as exc:
                result = {"isError": True, "content": [{"type": "text", "text": str(exc)}]}
            else:
                result = RPC(proc, 100 + step * 100 + i, "tools/call", {"name": name, "arguments": arguments})
            item["calls"].append({"name": name, "arguments": fn.get("arguments"),
                                  "error": result.get("isError", False)})
            content = "\n".join(v["text"] for v in result["content"] if v.get("type") == "text")
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": content})
    return {"status": status, "latency_s": round(time.monotonic() - start, 3), "requests": trace}


def run_case(args, case, catalog):
    with tempfile.TemporaryDirectory(prefix="pomo-model-eval-") as tmp:
        tmp = Path(tmp)
        candidate = tmp / "candidate"
        for name in ("bin", "src", "templates"):
            shutil.copytree(ROOT / name, candidate / name)
        (tmp / "offline.cjs").write_text(OFFLINE)
        with server(candidate, True) as proc:
            seeded = RPC(proc, 2, "tools/call", {"name": "cyberboss_call", "arguments": {
                "op": "plan.apply", "args": case.seed}})
            if seeded.get("isError"):
                raise RuntimeError(f"Fixture rejected: {seeded['content']}")
        db = candidate / ".state/live/time-manager/time-manager.sqlite"
        with server(candidate, catalog == "compact") as proc:
            listed = RPC(proc, 2, "tools/list", {})["tools"]
            tools = [{"type": "function", "function": {"name": t["name"], "description": t["description"],
                                                       "parameters": t["inputSchema"]}} for t in listed]
            names = {t["name"] for t in listed}
            if (catalog == "compact" and names != {"cyberboss_call"}) or (catalog == "full" and len(names) <= 1):
                raise ValueError("Unexpected MCP catalog")
            messages = [{"role": "system", "content": SYSTEM}]
            turns = []
            if not args.prepare_only:
                for prompt in case.prompts:
                    outcome = turn(args, proc, messages, tools, names, prompt)
                    outcome["db_errors"] = grade(case, db)
                    turns.append(outcome)
            else:
                grade(case, db)  # exercise DB schema on the freshly seeded state
            measured = [r for t in turns for r in t["requests"]]
            usage = {key: sum(r["usage"][key] for r in measured)
                     if measured and all(isinstance((r["usage"] or {}).get(key), int) for r in measured) else None
                     for key in ("prompt_tokens", "completion_tokens", "total_tokens")}
            return {"case": case.id, "category": case.category, "catalog": catalog,
                    "catalog_tools": len(tools), "turns": turns, "usage": usage,
                    "pass": all(not t["db_errors"] for t in turns) if turns else None,
                    "latency_s": round(sum(t["latency_s"] for t in turns), 3),
                    "tool_calls": sum(len(r["calls"]) for r in measured)}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--model", required=True)
    ap.add_argument("--base-url", default="http://127.0.0.1:1234/v1")
    ap.add_argument("--output", required=True, type=Path, help="Append-only JSONL, resumes completed case/catalog pairs.")
    ap.add_argument("--cases", nargs="+", help="One or more case IDs")
    ap.add_argument("--catalogs", nargs="+", choices=("full", "compact"), default=["full", "compact"])
    ap.add_argument("--max-steps", type=int, default=6)
    ap.add_argument("--max-tokens", type=int, default=1024)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--prepare-only", action="store_true", help="Check fixture and catalog without model inference.")
    args = ap.parse_args()
    dest = parse.urlsplit(args.base_url)
    if dest.scheme != "http" or dest.hostname not in {"127.0.0.1", "localhost", "::1"} or dest.username or dest.password:
        ap.error("Use an HTTP loopback model endpoint.")
    chosen = [case for case in CASES if not args.cases or case.id in args.cases]
    if args.cases and set(args.cases) != {c.id for c in chosen}:
        ap.error("Unknown case ID")
    fingerprint = hashlib.sha256(Path(__file__).read_bytes() + Path(__file__).with_name("model_cases.py").read_bytes()).hexdigest()
    config = {"model": args.model, "endpoint": args.base_url, "temperature": 0, "max_steps": args.max_steps,
              "max_tokens": args.max_tokens, "prepare_only": args.prepare_only, "harness_sha256": fingerprint}
    done = set()
    if args.output.exists():
        for line in args.output.read_text().splitlines():
            row = json.loads(line)
            if row["config"] != config:
                ap.error("Output contains a different configuration; use a new path.")
            if "infrastructure_error" not in row:
                done.add((row["case"], row["catalog"]))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("a", buffering=1) as out:
        for case in chosen:
            order = args.catalogs if CASES.index(case) % 2 == 0 else list(reversed(args.catalogs))
            for catalog in order:
                if (case.id, catalog) in done:
                    continue
                try:
                    row = run_case(args, case, catalog)
                except (RuntimeError, OSError, TimeoutError, ValueError, KeyError) as exc:
                    row = {"case": case.id, "catalog": catalog, "infrastructure_error": str(exc)[:900]}
                    out.write(json.dumps({"config": config, **row}) + "\n")
                    raise
                out.write(json.dumps({"config": config, **row}, ensure_ascii=False) + "\n")
                print(case.id, catalog, row["pass"], row["usage"], f"{row['latency_s']}s", flush=True)


if __name__ == "__main__":
    main()
