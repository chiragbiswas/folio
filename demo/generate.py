"""Rebuild the synthetic repository and Codex-style trace."""
import json
from pathlib import Path

base = Path(__file__).resolve().parent
repo = base / "repo"
trace = []


def emit(payload):
    trace.append(json.dumps({"type": "response_item", "payload": payload}))


def call(cmd, output, patch=False):
    key = str(len(trace))
    if patch:
        emit(dict(type="custom_tool_call", name="apply_patch", call_id=key, input=cmd))
    else:
        emit(dict(type="function_call", name="exec_command", call_id=key,
                  arguments=json.dumps({"cmd": cmd})))
    if output is not None:
        emit(dict(type="function_call_output", call_id=key, output=output))


def read(cmd, rows, cut=False):
    result = "Chunk ID: fixture\nWall time: 0.01 seconds\nProcess exited with code 0\nOutput:\n"
    if cut:
        result += "Output truncated to 6 lines\n"
    call(cmd, result + "".join(rows))


def save(path, rows):
    target = repo / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("".join(rows))


path = "src/engine/router.py"
rows = [f"tick({i:02})\n" for i in range(1, 17)]
read(f"sed -n '1,8p' {path}", rows[:8])
read(f"sed -n '4,12p' {path}", rows[3:12])
read(f"cat {path}", rows[:6], cut=True)
call(f"""*** Begin Patch
*** Update File: {path}
@@
 tick(13)
-tick(14)
+send(14)
 tick(15)
*** End Patch""", "Success. Updated the following files:\nM " + path, True)
rows[13] = "send(14)\n"
read(f"sed -n '9,16p' {path}", rows[8:])
read(f"cat {path}", rows)
save(path, rows)

for path, count, lengths in [
    ("src/engine/cache.py", 12, [6, 6, 6]),
    ("src/engine/policy.py", 10, [8, 4]),
    ("src/io/codec.py", 12, [9]),
    ("src/io/stream.py", 10, [3, 3]),
    ("tests/test_router.py", 8, [8]),
    ("tests/test_cache.py", 6, []),
    ("main.py", 10, [2]),
]:
    rows = [f"step({i:02})\n" for i in range(count)]
    save(path, rows)
    for n in lengths:
        read(f"head -n {n} {path}", rows[:n])
call("cat tests/test_cache.py", None)
(base / "session.jsonl").write_text("\n".join(trace) + "\n")

# The last prompt contains only the most recent read after simulated compaction.
prompts = [
    {"before": str(2 * i), "visible": [str(2 * n) for n in range(i) if n != 3],
     "simulated": True}
    for i in range(5)
]
prompts.append({"before": "10", "visible": ["8"], "simulated": True})
# Each request is recorded once, including those that do not issue a read.
requests = [{"request": True, "visible": p["visible"], "simulated": True} for p in prompts]
requests.append({"request": True, "visible": ["8", "10"], "simulated": True})
prompts.extend(requests)
(base / "prompts.jsonl").write_text("".join(json.dumps(p) + "\n" for p in prompts))
