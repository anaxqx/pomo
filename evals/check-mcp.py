"""Check Pomo's real stdio gateway with an isolated, fictional task and persisted read-back."""
import argparse
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
TITLE = "Proof the gallery labels"

def start(candidate, compact=None):
    env = {"PATH": os.environ["PATH"], "NODE_PATH": str(ROOT / "node_modules")}
    command = [shutil.which("node"), str(candidate / "bin/cyberboss.js"), "tool-mcp-server"]
    if compact is not None:
        env["POMO_TOOL_COMPACT_CATALOG"] = "true" if compact else "false"
        command.append("--live")
    return subprocess.Popen(command,
                            cwd=candidate, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

def rpc(process, seq, method, params):
    process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": seq, "method": method, "params": params}) + "\n")
    process.stdin.flush()
    with selectors.DefaultSelector() as sel:
        sel.register(process.stdout, selectors.EVENT_READ)
        if not sel.select(10):
            raise TimeoutError(method)
    message = json.loads(process.stdout.readline())
    assert message["id"] == seq and "error" not in message
    return message["result"]

def call(process, seq, op, args):
    return rpc(process, seq, "tools/call", {"name":"cyberboss_call", "arguments":{"op":op,"args":args}})

def run(workspace, create):
    proc = start(workspace / "candidate")
    try:
        rpc(proc, 1, "initialize", {"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"pomo-check","version":"1"}})
        proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        assert any(t["name"] == "cyberboss_call" for t in rpc(proc, 2, "tools/list", {})["tools"])
        if create:
            result = call(proc, 3, "task.create", {"title": TITLE, "estimatedMinutes": 15})
            assert not result.get("isError"), result
        result = call(proc, 4, "task.list", {})
        assert not result.get("isError") and TITLE in result["content"][0]["text"]
        date = "2099-07-21"
        plan = {"date": date, "intent": "Gallery proof", "tasks": [{"key":"proof","title":TITLE}],
                "blocks": [{"title":TITLE,"taskRef":"proof","startAt":"09:00","endAt":"09:15"}]}
        if create:
            for seq in (6, 7):
                applied = call(proc, seq, "plan.apply", plan)
                assert not applied.get("isError"), applied
            invalid = {**plan, "blocks": [*plan["blocks"], {"title":"Conflict","startAt":"09:05","endAt":"09:20"}]}
            assert call(proc, 8, "plan.apply", invalid).get("isError")
        read = call(proc, 9, "plan.read", {"dates":[date]})
        assert not read.get("isError"), read
        value = read["content"][0]["text"]
        snapshot = json.loads(value[value.index("{"):])
        tasks = [task for task in snapshot["tasks"] if task["title"] == TITLE]
        assert len(tasks) == 1
        blocks = snapshot["days"][0]["plan"]["blocks"]
        assert len(blocks) == 1 and blocks[0]["taskId"] == tasks[0]["id"] and blocks[0]["startMinute"] == 540
        assert call(proc, 5, "operation-does-not-exist", {}).get("isError")
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait(timeout=3)

def measure_catalog(candidate, compact):
    # Both catalogs use the same fresh profile; discovery does not start a model or a channel.
    proc = start(candidate, compact=compact)
    try:
        rpc(proc, 1, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                   "clientInfo": {"name": "catalog-check", "version": "1"}})
        proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        tools = rpc(proc, 2, "tools/list", {})["tools"]
        serialized = json.dumps(tools, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return len(tools), len(serialized)
    finally:
        proc.stdin.close()
        proc.wait(timeout=3)

def seed_demo():
    proc = start(ROOT)
    try:
        rpc(proc, 1, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                   "clientInfo": {"name": "museum-demo", "version": "1"}})
        proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        result = call(proc, 2, "plan.read", {})
        if result.get("isError"):
            raise RuntimeError("Could not read the candidate demo plan.")
        response = result["content"][0]["text"]
        snapshot = json.loads(response[response.index("{"):])
        day = snapshot["days"][0]
        if day["plan"] or day["fixedBlocks"] or snapshot["tasks"]:
            print("The demo already contains a plan, task or fixed block. Keeping the existing data.")
            return
        title = "Draft the museum audio guide"
        result = call(proc, 3, "plan.apply", {
            "date": day["date"], "intent": "Prepare the fictional gallery opening",
            "tasks": [{"key": "audio", "title": title, "estimatedMinutes": 25}],
            "blocks": [{"taskRef": "audio", "title": title, "startAt": "14:00", "endAt": "14:25"}],
        })
        if result.get("isError"):
            raise RuntimeError("Could not create the fictional plan.")
        print("Saved the fictional museum plan to the local demo.")
    finally:
        proc.stdin.close()
        proc.wait(timeout=3)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed-demo", action="store_true", help="Add a fictional plan to an empty demo workspace.")
    if parser.parse_args().seed_demo:
        seed_demo()
        raise SystemExit(0)
    with tempfile.TemporaryDirectory(prefix="pomo-mcp-check-") as directory:
        candidate = Path(directory) / "candidate"
        for name in ("src", "bin", "templates"):
            if (ROOT / name).is_dir():
                shutil.copytree(ROOT / name, candidate / name)
        run(Path(directory), True)
        run(Path(directory), False)
        for compact in (False, True):
            count, size = measure_catalog(candidate, compact)
            print(f"{'Compact' if compact else 'Full'} catalog: {count} {'tool' if count == 1 else 'tools'}, {size:,} UTF-8 JSON bytes.")
    print("PASS: MCP discovery, task write/read, repeated planning, overlap rejection, linked plan read-back and restart persistence.")
