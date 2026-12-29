"""Read OpenCode's local export into the same evidence model as Codex."""
import json
import re
import subprocess

from .observations import Edit, Read, relative


def read_result(path, part):
    state = part["state"]
    args = state["input"]
    start = args.get("offset") or 1
    stop = start + args.get("limit", 2000) - 1
    output = state.get("output", "")
    _, tag, body = output.partition("<content>\n")
    page = None
    if "content" in state:
        text = next((c["text"] for c in state["content"] if c["type"] == "text"), "")
        page = re.match(r"^Read file .+, lines (\d+)-(\d+)[^\n]*\n", text)
        if page:
            start, last = map(int, page.groups())
            body = text[page.end():]
    rows = []
    status = "missing"
    if (tag or page) and not state.get("time", {}).get("compacted"):
        status = "partial"
        for line in body.split("\n"):
            if not line:
                continue
            if line.startswith(("(Showing lines ", "(Output capped ", "[Output truncated.")):
                status = "cut"
                break
            if line.startswith("(End of file - "):
                status = "ok"
                break
            match = re.match(r"^(\d+): (.*)$", line)
            if not match:
                break
            if not match[2].endswith("... (line truncated to 2000 chars)"):
                rows.append(match[1] + ":" + match[2])
        if page and len(rows) == last - start + 1 and status == "partial":
            status = "ok"
    if status == "cut" and len(rows) == stop - start + 1:
        status = "ok"
    return Read(path, start, stop, "\n".join(rows), status, numbered=True,
                call_id=part["callID"])


def patch_hunks(diff):
    """Convert OpenCode's unified diff to the engine's context/old/new rows."""
    hunks = []
    for row in diff.split("\n"):
        if row.startswith("@@ "):
            hunks.append([])
        elif hunks and row.startswith((" ", "+", "-")):
            hunks[-1].append(row)
    return hunks


def tool_parts(data):
    """Normalize the two OpenCode export formats without reading conversation text."""
    session = data["info"]
    parts = []
    for message in data["messages"]:
        for part in message.get("parts", message.get("content", [])):
            if part["type"] != "tool" or part["state"]["status"] != "completed":
                continue
            if part.get("sessionID", session["id"]) != session["id"]:
                continue
            if "name" in part:
                part = dict(part, tool=part["name"], callID=part["id"])
            parts.append(part)
    return sorted(parts, key=lambda p: p.get("time", {}).get("completed", p["state"].get("time", {}).get("end", 0)))


def import_export(data, root):
    events = []
    skipped = 0
    for part in tool_parts(data):
        state = part["state"]
        args = state["input"]
        metadata = state.get("metadata", {})
        tool = part["tool"]
        if tool == "apply_patch" or (tool == "edit" and metadata.get("files")):
            for change in metadata.get("files", []):
                path = relative(change.get("filePath", change.get("file")), root, root)
                if path:
                    modified = change.get("type") == "update" or change.get("status") == "modified"
                    hunks = patch_hunks(change.get("patch", "")) if modified else []
                    events.append(Edit(path, hunks, part["callID"]))
            continue
        if tool not in ("read", "edit", "write"):
            skipped += 1
            continue
        path = relative(args.get("filePath", args.get("path")), root, root)
        if not path or (metadata.get("display") or {}).get("type") == "directory":
            skipped += 1
            continue
        if tool == "read":
            if any(c.get("text", "").startswith("Read directory ") for c in state.get("content", [])):
                continue
            events.append(read_result(path, part))
        else:
            diff = metadata.get("diff", "") if tool == "edit" else ""
            events.append(Edit(path, patch_hunks(diff), part["callID"]))
    return events, skipped


def import_session(session_id, root):
    if not re.fullmatch(r"ses_[a-zA-Z0-9_-]+", session_id):
        raise ValueError("Invalid OpenCode session ID")
    # The export stays in memory. Only completed tool parts reach the engine.
    version = subprocess.run(["opencode", "--version"], cwd=root, capture_output=True,
                             check=True, text=True).stdout
    major = re.search(r"\b(?:v)?(\d+)\.", version)
    if not major:
        raise ValueError("Unknown OpenCode version")
    command = ["opencode", "session", "export", "--standalone"] if int(major[1]) >= 2 else ["opencode", "export"]
    result = subprocess.run([*command, session_id], cwd=root, capture_output=True, check=True)
    data = json.loads(result.stdout)
    if data["info"]["id"] != session_id:
        raise ValueError("Mismatched OpenCode session")
    return import_export(data, root)
