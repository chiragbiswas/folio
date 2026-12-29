"""Agent-independent evidence and safe literal shell parsing."""
import re
import shlex
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Read:
    path: str
    first: int
    last: int
    output: str
    status: str
    numbered: bool = False
    search: bool = False
    tail: int = 0
    call_id: str = ""


@dataclass
class Edit:
    path: str
    hunks: list
    call_id: str = ""


def relative(path, cwd, root):
    if not path or path.startswith(("-", "~", "$")) or "\0" in path:
        return None
    try:
        rel = (cwd / path).resolve().relative_to(root)
        if rel.parts and ".git" not in rel.parts:
            return rel.as_posix()
    except (ValueError, OSError, RuntimeError):
        pass
    return None


def parse_read(cmd, cwd, root, output, status):
    words = shlex.split(cmd)
    if len(words) == 3 and words[0] in ("bash", "zsh", "sh") and words[1] in ("-c", "-lc"):
        words = shlex.split(words[2])
    if not words:
        return
    op, *args = words
    first, last, tail = 1, None, 0
    numbered = search = False
    if op == "sed" and len(args) == 3 and args[0] == "-n":
        match = re.fullmatch(r"(\d+)(?:,(\d+|\$))?p", args[1])
        if not match:
            return
        first = int(match[1])
        last = None if match[2] == "$" else int(match[2] or first)
    elif op in ("cat", "nl") and len(args) in (1, 2):
        if len(args) == 2 and args[0] not in ("-n", "-ba"):
            return
        numbered = op == "nl" or len(args) == 2
    elif op in ("head", "tail") and len(args) in (1, 2, 3):
        count = "10"
        if len(args) == 3 and args[0] == "-n":
            count = args[1]
        elif len(args) == 2 and args[0].startswith("-"):
            count = args[0].lstrip("-n")
        elif len(args) != 1:
            return
        if not count.isdigit() or int(count) == 0:
            return
        if op == "head":
            last = int(count)
        else:
            tail = int(count)
    elif op in ("rg", "grep") and len(args) == 3 and args[0] in ("-n", "--line-number"):
        numbered = search = True
    else:
        return
    path = args[-1]
    rel = relative(path, cwd, root)
    if rel and first > 0 and not re.search(r"[;|&<>*?]", path):
        return Read(rel, first, last, output, status, numbered, search, tail)


def patches(cmd, cwd, root):
    for part in re.split(r"(?m)^\*\*\* (?:Update|Add|Delete) File: ", cmd)[1:]:
        name, _, body = part.partition("\n")
        path = relative(name, cwd, root)
        if not path:
            continue
        hunks = []
        rows = []
        for line in body.split("\n"):
            if line.startswith(("@@", "*** ")):
                if rows:
                    hunks.append(rows)
                    rows = []
                if line.startswith("*** "):
                    break
            elif line.startswith((" ", "-", "+")):
                rows.append(line)
        if rows:
            hunks.append(rows)
        if hunks:
            yield Edit(path, hunks)


