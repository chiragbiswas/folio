"""Prompt history for confirmed read results, keyed by source line version."""


def duplicate_span(counts, cursor):
    """Find the consecutive requests containing multiple copies at the cursor."""
    if counts[cursor] < 2:
        return None
    first = last = cursor
    while first and counts[first - 1] >= 2:
        first -= 1
    while last + 1 < len(counts) and counts[last + 1] >= 2:
        last += 1
    return first + 1, last + 1


def draw_history(s, file, requests, cursor, focus, path):
    w, h = s.w, s.h
    for y in range(h):
        s.band(y, "panel")
    title = "Prompt history"
    s.put(1, 2, title, "white")
    s.put(1, 19, path[-(w - 44):], "cream")
    label = "Simulated" if any(p.simulated for p in requests) else "Captured input"
    s.put(1, w - len(label) - 2, label, "dim")
    s.put(h - 1, 2, "←→ request   ↑↓ line   home/end jump   esc back   q quit", "dim")
    if not requests:
        s.put(3, 2, "No request history. Enable FOLIO_PROMPT_DIR for a new session.", "dim")
        return
    if not file.lines:
        s.put(3, 2, "No source lines available.", "dim")
        return

    # A read of a replaced version cannot count toward the replacement.
    reads = [step for step in file.steps if step.status in ("ok", "cut", "partial")]
    source = file.lines[focus]
    sources = [step for step in reads if source in step.rows.values()]
    counts = [sum(step.call_id in prompt.visible for step in sources) for prompt in requests]
    span = duplicate_span(counts, cursor)
    s.put(3, 2, f"Line {focus + 1}   ·   Request {cursor + 1} / {len(requests)}", "white")
    if span:
        start, end = span
        detail = (f"Duplicate in #{start}–{end}  ·  {end - start + 1} requests"
                  if end > start else "Two or more copies")
        s.put(3, w - len(detail) - 2, detail, "rose")
    elif counts[cursor]:
        s.put(3, w - 12, "One copy", "sea")
    else:
        s.put(3, w - 14, "No copies", "dim")

    width = w - 13
    size = max(5, min(9, width // len(requests)))
    columns = min(len(requests), width // size)
    left = min(max(0, cursor - columns // 2), len(requests) - columns)
    top = min(max(0, focus - (h - 8) // 2), max(0, len(file.lines) - (h - 8)))
    lines = file.lines[top:top + h - 8]
    s.put(5, 2, "Line", "dim")
    for j, prompt in enumerate(requests[left:left + columns], left):
        x = 10 + (j - left) * size
        active = j == cursor
        s.put(5, x, f"#{j + 1:02}".center(size - 1), "ink" if active else "dim",
              "sage" if active else "panel")
        included = [step for step in reads if step.call_id in prompt.visible]
        for i, line in enumerate(lines, top):
            y = 6 + i - top
            hits = sum(line in step.rows.values() for step in included)
            if hits:
                tint = "rose" if hits > 1 else "sea"
                s.put(y, x, str(hits).center(size - 1), "ink", tint)
            else:
                s.put(y, x, "·".center(size - 1), "dim", "select" if active else "panel")
    for i in range(len(lines)):
        selected = top + i == focus
        s.put(6 + i, 2, ("›" if selected else " ") + str(top + i + 1).rjust(5),
              "white" if selected else "dim")
    ids = [f"#{step.number:03}" for step in sources if step.call_id in requests[cursor].visible]
    evidence = "From reads " + " + ".join(ids) if ids else "No confirmed read"
    s.put(h - 2, 2, evidence[:w - 37], "cream")
    s.put(h - 2, w - 33, "■ One copy", "sea")
    s.put(h - 2, w - 20, "■ Multiple copies", "rose")
