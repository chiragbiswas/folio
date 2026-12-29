"""Codex JSONL adapter. Only literal commands are parsed, never executed."""
import json
import re
import shlex
from .observations import parse_read, patches
from pathlib import Path


def result(value):
    if isinstance(value, list):
        value = "\n".join(t.get("text", "") for t in value if isinstance(t, dict))
    if isinstance(value, str) and value.startswith(("Chunk ID:", "Wall time:", "Exit code:", "Process exited")):
        if re.search(r"(?m)^Process exited with code [1-9]", value):
            return "", "failed"
        header, sep, body = value.partition("Output:\n")
        if sep and body.strip().startswith("{"):
            try:
                obj = json.loads(body)
                if isinstance(obj, dict) and "output" in obj and "exit_code" in obj:
                    value = obj
            except ValueError:
                pass
    if isinstance(value, str) and value.strip().startswith("{"):
        try:
            obj = json.loads(value)
            if isinstance(obj, dict) and "output" in obj:
                value = obj
        except ValueError:
            pass
    if isinstance(value, dict):
        if (value.get("metadata") or value).get("exit_code", 0) not in (0, None):
            return "", "failed"
        value = value.get("output")
    if not isinstance(value, str) or not value.strip():
        return "", "missing"
    if re.search(r"(?m)^Process exited with code [1-9]", value):
        return "", "failed"
    cut = re.search(r"(?i)(?:\btruncated\b|…\d+ lines omitted|\.{3}\s*\d+ lines omitted)", value)
    if value.startswith(("Chunk ID:", "Wall time:", "Exit code:", "Process exited")):
        value = re.split(r"(?m)^Output:[ \t]*\n", value, maxsplit=1)[-1]
    return value, "cut" if cut else "ok" if value.strip() else "missing"


def command(call):
    name = call.get("name")
    if name in ("exec_command", "shell", "local_shell", "apply_patch"):
        if "input" in call:
            return call["input"], None
        args = json.loads(call.get("arguments", "{}"))
        cmd = args.get("cmd", args.get("command", args.get("patch", "")))
        return (shlex.join(cmd) if isinstance(cmd, list) else cmd), args.get("workdir")
    if name == "exec":
        js = call.get("input", "")
        if len(re.findall(r"\bexec_command\s*\(", js)) != 1:
            return "", None
        match = re.search(r'''exec_command\s*\(\s*\{\s*cmd\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60)''', js)
        if match and "$" not in match[1]:
            literal = match[1]
            if literal.startswith('"'):
                cmd = json.loads(literal)
            else:
                cmd = literal[1:-1].replace("\\n", "\n").replace("\\'", "'").replace("\\\\", "\\")
            wd = re.search(r'''workdir\s*:\s*["']([^"']+)["']''', js)
            return cmd, wd[1] if wd else None
    return "", None


def import_trace(trace, root):
    pending = {}
    events = []
    skipped = 0
    cwd = root
    with trace.open(encoding="utf-8") as stream:
        for line in stream:
            try:
                row = json.loads(line)
                p = row.get("payload") or {}
                if row.get("type") in ("session_meta", "turn_context"):
                    if p.get("cwd"):
                        cwd = Path(p["cwd"])
                    continue
                if row.get("type") != "response_item":
                    continue
                kind = p.get("type")
                key = p.get("call_id")
                if kind in ("function_call", "custom_tool_call"):
                    pending[key] = (p, cwd)
                elif kind in ("function_call_output", "custom_tool_call_output") and key in pending:
                    call, base = pending.pop(key)
                    cmd, wd = command(call)
                    output, status = result(p.get("output"))
                    base = base / wd if wd else base
                    if status == "failed":
                        skipped += 1
                    elif "*** Begin Patch" in cmd:
                        if status != "missing" and not re.search(r"(?i)(failed|error|invalid patch)", output):
                            for edit in patches(cmd, base, root):
                                edit.call_id = key
                                events.append(edit)
                        else:
                            skipped += 1
                    else:
                        read = parse_read(cmd, base, root, output, status)
                        if read:
                            read.call_id = key
                            events.append(read)
                        else:
                            skipped += 1
            except (ValueError, TypeError, OSError, AttributeError, OverflowError):
                skipped += 1
    for key, (call, base) in pending.items():
        try:
            cmd, wd = command(call)
            read = parse_read(cmd, base / wd if wd else base, root, "", "missing")
            if read:
                read.call_id = key
                events.append(read)
            else:
                skipped += 1
        except (ValueError, TypeError, OSError, AttributeError):
            skipped += 1
    return events, skipped
