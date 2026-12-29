"""Version-aware accounting. Confirmed, complete source rows enter the budget."""
import os
import re
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

from .observations import Edit


@dataclass(eq=False)
class Line:
    text: str
    hits: int = 0
    inferred: bool = False
    blind: bool = False


@dataclass
class Step:
    number: int
    status: str
    call_id: str = ""
    rows: dict = field(default_factory=dict)
    new: int = 0
    repeat: int = 0
    blind: int = 0

    def ranges(self):
        spans = []
        for n in sorted(self.rows):
            if spans and spans[-1][1] == n - 1:
                spans[-1][1] = n
            else:
                spans.append([n, n])
        return ",".join(str(a) if a == b else f"{a}-{b}" for a, b in spans) or "—"


@dataclass
class File:
    path: str
    lines: list
    steps: list = field(default_factory=list)
    uncertain: bool = False

    @property
    def reads(self):
        return sum(s.status not in ("edit", "unknown") for s in self.steps)

    @property
    def seen(self):
        return sum(bool(line.hits) for line in self.lines)

    @property
    def new(self):
        return sum(s.new for s in self.steps)

    @property
    def repeat(self):
        return sum(s.repeat for s in self.steps)

    @property
    def blind(self):
        return sum(s.blind for s in self.steps)


def undo(lines, edit):
    """Match each postimage uniquely. Preserve identities for context and shifted rows."""
    if not edit.hunks:
        return None, []
    before = lines.copy()
    changes = []
    for hunk in reversed(edit.hunks):
        after = [row[1:] for row in hunk if row[0] != "-"]
        positions = [i for i, line in enumerate(before)
                     if after and line.text == after[0] and
                     [l.text for l in before[i:i + len(after)]] == after]
        if len(positions) != 1:
            return None, []
        start = positions[0]
        current = iter(before[start:start + len(after)])
        old = []
        removed, inserted = [], []
        for row in hunk:
            if row[0] == "-":
                line = Line(row[1:])
                old.append(line)
                removed.append(line)
            elif row[0] == "+":
                inserted.append(next(current))
            else:
                old.append(next(current))
        before[start:start + len(after)] = old
        changes.append((removed, inserted))
    return before, changes


def aligned(read, lines):
    """Use exact numbered rows or an unambiguous ordered alignment within the request."""
    start = max(0, len(lines) - read.tail) if read.tail else read.first - 1
    stop = min(len(lines), read.last or len(lines))
    if read.status == "missing":
        return {}, range(start, stop) if not read.search else ()
    raw = read.output.split("\n")
    if raw[-1] == "":
        raw.pop()
    parts = [s for s in raw if not re.search(r"(?i)(?:output truncated|^\s*…\d+ lines omitted|^\s*\.{3}\s*\d+ lines omitted|^truncated output)", s)]
    matches = {}
    if read.numbered:
        for row in parts:
            m = re.match(r"^\s*(\d+)(?:\t|:)(.*)$", row)
            if m:
                i = int(m[1]) - 1
                if start <= i < stop and lines[i].text == m[2]:
                    matches[i] = m[2]
    elif parts:
        # Intersect earliest and latest feasible positions. Ambiguous repeated
        # text never gets credited to an arbitrary line.
        positions = defaultdict(list)
        for i in range(start, stop):
            positions[lines[i].text].append(i)
        candidates = [s for s in parts if s in positions]
        if candidates == [l.text for l in lines[start:stop]] and len(parts) == len(candidates):
            matches = dict(enumerate(parts, start))
        else:
            from bisect import bisect_left, bisect_right
            left = []
            prev = start - 1
            for s in candidates:
                choices = positions[s]
                n = bisect_right(choices, prev)
                if n == len(choices):
                    return {}, ()
                prev = choices[n]
                left.append(prev)
            end = stop
            for s, i in zip(reversed(candidates), reversed(left)):
                choices = positions[s]
                end = choices[bisect_left(choices, end) - 1]
                if i == end:
                    matches[i] = s
    if read.status == "ok" and (len(matches) != len(parts) or
                               (not read.search and len(matches) != stop - start)):
        read.status = "partial"
    return matches, ()


def replay(file, events):
    versions = file.lines
    history = []
    for number, event in reversed(events):
        if isinstance(event, Edit):
            previous, changes = undo(versions, event) if versions is not None else (None, [])
            history.append((number, event, versions, changes))
            versions = previous
        else:
            history.append((number, event, versions, None))
    for number, event, lines, changes in reversed(history):
        if isinstance(event, Edit):
            step = Step(number, "edit" if changes else "unknown")
            if changes:
                for old, new in changes:
                    for index, line in enumerate(old):
                        if not line.hits:
                            step.blind += 1
                            if index < len(new):
                                new[index].blind = True
                    for line in new:
                        step.rows[lines.index(line) + 1] = line
            else:
                file.uncertain = True
        elif lines is None:
            step = Step(number, "missing")
        else:
            matches, inferred = aligned(event, lines)
            step = Step(number, event.status)
            for i in inferred:
                lines[i].inferred = True
                step.rows[i + 1] = lines[i]
            for i, value in matches.items():
                line = lines[i]
                size = len(value.encode()) + 1
                if line.hits:
                    step.repeat += size
                else:
                    step.new += size
                line.hits += 1
                step.rows[i + 1] = line
        step.call_id = event.call_id
        file.steps.append(step)


def load(root, observations):
    grouped = defaultdict(list)
    for number, event in enumerate(observations, 1):
        grouped[event.path].append((number, event))
    files = {}
    for directory, folders, names in os.walk(root):
        folders[:] = [d for d in folders if d not in {".git", "node_modules", ".venv", "__pycache__"}
                      and not (Path(directory) / d).is_symlink()]
        for name in names:
            path = Path(directory) / name
            rel = path.relative_to(root).as_posix()
            if path.is_symlink() or not path.is_file():
                continue
            try:
                if path.stat().st_size > 4_000_000:
                    continue
                data = path.read_bytes()
                if b"\x00" in data:
                    continue
                text = data.decode("utf-8")
            except (OSError, UnicodeError):
                continue
            rows = text.split("\n")
            if rows[-1] == "":
                rows.pop()
            files[rel] = File(rel, [Line(s) for s in rows])
    for path, events in grouped.items():
        if path in files:
            replay(files[path], events)
        else:
            files[path] = File(path, [], uncertain=True)
            for n, e in events:
                files[path].steps.append(Step(n, "unknown" if isinstance(e, Edit) else "missing", e.call_id))
    return files
