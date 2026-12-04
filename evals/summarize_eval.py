"""Summarize the paired Pomo evaluation from its append-only trace."""
from collections import Counter
import json
from pathlib import Path
from statistics import mean, median, quantiles
import sys

from model_cases import CASES

trace = Path(sys.argv[1])
rows = {(r["case"], r["catalog"]): r for line in trace.read_text().splitlines()
        if (r := json.loads(line)) and "infrastructure_error" not in r}
if len(rows) != 2 * len(CASES):
    raise SystemExit(f"Awaiting results: {len(rows)}/{2 * len(CASES)}")

print("# Pomo MCP catalog evaluation\n")
print("Qwen2.5-VL-3B-Instruct Q4_K_M, LM Studio 0.3.30, Apple M2 / 16 GB. "
      "12 fictional English cases, 15 user turns per catalog, one run per case, temperature 0, 32k context. "
      "Both arms received the same system prompt, five model steps per turn and a 512-token output cap per step. "
      "The local client exposed the real stdio MCP catalog as function schemas; external channels and the production agent's skill prompts were outside this test. "
      "Catalog order alternated. Model load and fixture setup are excluded. Latency includes tool round trips, with no cache flush.\n")
print("| Catalog | SQLite correct | Changed state correct (10) | Input tokens | Output tokens | Mean tokens/case | Median seconds/case | P95 seconds/case¹ | Tool calls |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|")
for name in ("full", "compact"):
    a = [row for row in rows.values() if row["catalog"] == name]
    delays = [r["latency_s"] for r in a]
    passed = sum(r["pass"] for r in a)
    changed = sum(r["pass"] for r in a if r["case"] not in ("conflict-decline", "conflict-no-partial"))
    token_sum = lambda key: sum(r["usage"][key] for r in a)
    print(f"| {name} ({a[0]['catalog_tools']}) | {passed}/12 | {changed}/10 | {token_sum('prompt_tokens'):,} | "
          f"{token_sum('completion_tokens'):,} | {token_sum('total_tokens')/len(a):,.0f} | {median(delays):.1f} | "
          f"{quantiles(delays,n=20,method='inclusive')[-1]:.1f} | {sum(r['tool_calls'] for r in a)} |")
print("\n¹ Inclusive interpolated sample percentile. Prompt tokens are summed over every request, including repeated context.\n")
print("| Case | Full | Compact |\n|---|---|---|")
for case in CASES:
    cells = []
    for name in ("full", "compact"):
        r = rows[case.id, name]
        cells.append(f"{'Pass' if r['pass'] else 'Fail'} · {r['usage']['total_tokens']:,} tokens · {r['latency_s']:.1f} s")
    print(f"| {case.id} | {cells[0]} | {cells[1]} |")
print("\nCorrectness comes from SQLite after each user turn, including both deliveries of repeated requests. "
      "Two conflict cases expect an unchanged database, so an inert response can pass them. Inspect the JSONL trace for evidence of actual reads. "
      "Only linked task/time blocks, open task inventory, fixed-block and timer-session counts are graded. "
      "This measures this local model and harness. It does not establish production runtime quality or the benefit of replacing the bridge.")
