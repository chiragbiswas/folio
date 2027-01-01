"""Compare earlier confirmed reads with the tool results in a captured prompt."""
import json
from collections import Counter
from dataclasses import dataclass


@dataclass(frozen=True)
class Prompt:
    visible: frozenset
    simulated: bool = False


class PromptLog(dict):
    """Call-indexed snapshots and the independent chronological request stream."""
    def __init__(self):
        super().__init__()
        self.requests = []


def load_prompts(path, events, *, allow_filtered=False):
    """Snapshots list complete, verbatim results by call ID, never prompt text."""
    order = {event.call_id: i for i, event in enumerate(events) if event.call_id}
    prompts = PromptLog()
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if not line.strip():
                continue
            row = json.loads(line)
            if not isinstance(row, dict):
                raise ValueError("Expected a prompt snapshot")
            before = row.get("before")
            visible = row.get("visible")
            simulated = row.get("simulated", False)
            if (not isinstance(visible, list) or not isinstance(simulated, bool)
                    or any(not isinstance(key, str) for key in visible)):
                raise ValueError("Invalid prompt snapshot")
            if row.get("request") is True:
                if "before" in row or (not allow_filtered and any(key not in order for key in visible)):
                    raise ValueError("Invalid request snapshot")
                prompts.requests.append(Prompt(frozenset(visible), simulated))
                continue
            if not isinstance(before, str) or before in prompts:
                raise ValueError("Invalid prompt snapshot")
            if allow_filtered:
                # OpenCode can attempt a failed read or read outside this repository.
                if before not in order:
                    continue
                visible = [key for key in visible if key in order]
            if before not in order or any(key not in order or order[key] >= order[before] for key in visible):
                raise ValueError("Invalid prompt snapshot")
            prompts[before] = Prompt(frozenset(visible), simulated)
    return prompts


def coverage(file, index, prompt):
    """Count only earlier results, keyed by the final snapshot's line identities."""
    session, visible, inferred = Counter(), Counter(), set()
    for step in file.steps[:index]:
        if step.status == "missing":
            inferred.update(step.rows.values())
        elif step.status in ("ok", "cut", "partial"):
            session.update(step.rows.values())
            if prompt and step.call_id in prompt.visible:
                visible.update(step.rows.values())
    return session, visible, inferred


def draw_map(s, file, index, focus, in_prompt, prompts, path):
    """Draw a terminal strip with identical line positions in both views."""
    w, h = s.w, s.h
    for y in range(h):
        s.band(y, "panel")
    step = file.steps[index] if file.steps else None
    prompt = prompts.get(step.call_id) if step else None
    session, visible, inferred = coverage(file, index, prompt)
    counts = visible if in_prompt else session
    total = len(file.lines)
    seen = sum(bool(counts[row]) for row in file.lines)
    header = f"Before call #{step.number:03}" if step else "No calls"
    if prompt:
        header += "  ·  Simulated prompt" if prompt.simulated else "  ·  Captured input"
    s.put(1, 2, "Folio", "white")
    s.put(1, 8, path[-(w - len(header) - 12):], "cream")
    s.put(1, w - len(header) - 2, header, "dim")
    s.put(3, 2, " Session ", "ink" if not in_prompt else "cream", "sage" if not in_prompt else "select")
    s.put(3, 13, " In prompt ", "ink" if in_prompt else "cream", "sage" if in_prompt else "select")
    s.put(3, 26, "tab to switch", "dim")
    status = f"{seen} / {total} lines  ({seen / total:.0%})" if total else "Empty file"
    if in_prompt and not prompt:
        status = "Prompt unavailable"
    s.put(3, w - len(status) - 2, status, "white")

    if total:
        width = w - 4
        bins = min(width, total)
        for i in range(bins):
            start, end = i * total // bins, (i + 1) * total // bins
            left, right = 2 + i * width // bins, 2 + (i + 1) * width // bins
            rows = file.lines[start:end]
            if in_prompt and not prompt:
                mark, tint = "░", "dim"
            elif any(counts[line] for line in rows):
                peak = max(counts[line] for line in rows)
                mark, tint = "█", "sea" if in_prompt else ("sea", "sage", "amber")[min(peak, 3) - 1]
            elif in_prompt and any(session[line] for line in rows):
                mark, tint = "█", "rose"
            elif any(line in inferred for line in rows):
                mark, tint = "▒", "dim"
            else:
                mark, tint = "░", "dim"
            s.put(5, left, mark * (right - left), tint)
            midpoint = (left + right) // 2
            label = str(start + 1)
            if right - left > len(label):
                s.put(6, midpoint - len(label) // 2, label, "cream" if start <= focus < end else "dim")
            if start <= focus < end:
                s.put(7, midpoint, "▲", "white")
        if bins < total:
            s.put(6, 2, "1", "dim")
            s.put(6, w - 2 - len(str(total)), str(total), "dim")
    if in_prompt:
        legend = [("sea", "In prompt"), ("rose", "Read earlier, now absent"), ("dim", "Unseen")]
        if not prompt:
            legend = [("dim", "Prompt evidence unavailable")]
    else:
        legend = [("sea", "1 read"), ("sage", "2 reads"), ("amber", "3+ reads"), ("dim", "Unseen")]
    if inferred and (not in_prompt or prompt):
        legend.append(("dim", "Inferred"))
    x = 2
    for color, label in legend:
        s.put(8, x, "▒" if label == "Inferred" else "■", color)
        s.put(8, x + 2, label, "cream")
        x += len(label) + 5

    if total:
        line = file.lines[focus]
        hits = session[line]
        summary = f"Line {focus + 1}   {hits} prior read" + ("" if hits == 1 else "s")
        if line in inferred and not hits:
            summary += "  ·  inferred"
        if line.blind and any(line in past.rows.values() and past.status == "edit"
                              for past in file.steps[:index]):
            summary += "  ·  unseen edit"
        state = ("Unknown" if not prompt else "In prompt" if visible[line] else
                 "Absent from prompt" if hits else "Unread")
        s.band(10, "select")
        s.put(10, 2, "› " + summary, "white")
        s.put(10, w - 2 - len(state), state, "sea" if visible[line] else "rose" if prompt and hits else "dim")

    s.put(12, 2, "Prior calls", "cream")
    s.put(12, 17, "Lines", "dim")
    s.put(12, w - 33, "Selected line", "dim")
    s.put(12, w - 16, "In prompt", "dim")
    prior = file.steps[max(0, index - (h - 15)):index]
    for y, past in enumerate(prior, 13):
        edit = past.status in ("edit", "unknown")
        label = "edit" if edit else "read"
        if past.status in ("cut", "partial", "missing"):
            label = past.status
        s.put(y, 2, f"#{past.number:03}  {label}", "amber" if edit else "cream")
        s.put(y, 17, past.ranges()[:w - 52], "dim" if edit else "cream")
        if total and file.lines[focus] in past.rows.values():
            s.put(y, w - 33, "Edited" if edit else "Inferred" if past.status == "missing" else "Read",
                  "amber" if edit else "sea")
        if not edit:
            included = prompt and past.call_id in prompt.visible
            s.put(y, w - 16, "Yes" if included else "No" if prompt else "Unknown",
                  "sea" if included else "dim")
    if not prior:
        s.put(13, 2, "No earlier calls for this file", "dim")
    s.put(h - 1, 2, "←→ line   ↑↓ call   tab switch   p history   esc back   q quit", "dim")
