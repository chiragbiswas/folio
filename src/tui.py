"""Interactive repository tree and line-by-line session view."""
import curses
import re

from .heatmap import draw_map
from .history import draw_history

INK = "ink"
DIM = "dim"
WHITE = "white"
MINT = "mint"
GOLD = "gold"
PINK = "pink"
LILAC = "lilac"
BLUE = "blue"
SELECT = "select"
PANEL = "panel"
HEAT = ["dim", "blue", "mint", "gold", "coral", "pink"]
METRICS = ("Reads", "Coverage", "Repeats")


def pct(a, b):
    return f"{100 * a / b:.1f}%" if b else "—"


def safe(name):
    if re.search(r"(?i)(secret|token|credential|password|private|^\.env|\.pem|\.key|[a-z0-9_-]{32})", name):
        return "[redacted]"
    return re.sub(r"[^a-zA-Z0-9 ._@+-]", "?", name)


class Screen:
    """Shared cell grid for the live terminal and demo capture."""
    def __init__(self, width, height):
        self.w, self.h = width, height
        self.cells = [[(" ", WHITE, INK)] * width for _ in range(height)]

    def put(self, y, x, text, fg=WHITE, bg=None):
        if not 0 <= y < self.h:
            return
        for i, char in enumerate(text, x):
            if 0 <= i < self.w:
                self.cells[y][i] = (char, fg, bg or self.cells[y][i][2])

    def band(self, y, bg):
        self.put(y, 0, " " * self.w, WHITE, bg)

    def runs(self):
        for y, row in enumerate(self.cells):
            x = 0
            while x < self.w:
                end = x + 1
                while end < self.w and row[end][1:] == row[x][1:]:
                    end += 1
                yield [y, x, "".join(c[0] for c in row[x:end]), *row[x][1:]]
                x = end


class App:
    def __init__(self, files, skipped=0, prompts=None):
        self.files = files
        self.skipped = skipped
        self.prompts = prompts if prompts is not None else {}
        self.requests = getattr(prompts, "requests", [])
        self.show_history = False
        self.request = 0
        self.show_map = self.in_prompt = False
        self.open = set()
        self.children = {"": set()}
        for path in files:
            parent = ""
            for part in path.split("/"):
                child = parent + part
                if child not in files:
                    child += "/"
                    self.children.setdefault(child, set())
                self.children[parent].add(child)
                if files[path].steps:
                    self.open.add(parent)
                parent = child
        self.metric = 0
        self.cursor = self.offset = 0
        self.file = None
        self.line = self.step = 0
        self.page = 16
        self.maximum = max((f.reads for f in files.values()), default=1) or 1
        self.new = sum(f.new for f in files.values())
        self.repeat = sum(f.repeat for f in files.values())
        self.reads = sum(f.reads for f in files.values())
        self.blind = sum(f.blind for f in files.values())
        self.gaps = sum(s.status in ("cut", "partial", "missing", "unknown")
                        for f in files.values() for s in f.steps)

    def tree(self):
        stack = [("", 0)]
        while stack:
            path, level = stack.pop()
            if path:
                yield path, level
            if not path or path in self.open:
                order = sorted(self.children[path], key=lambda p: (p in self.files, p))
                stack.extend((p, level + 1) for p in reversed(order))

    def key(self, key):
        if key == "q":
            return False
        if self.show_history:
            if key in ("esc", "backspace", "p", "enter"):
                self.show_history = False
            elif key in ("left", "right", "home", "end"):
                delta = {"left": -1, "right": 1, "home": -len(self.requests), "end": len(self.requests)}[key]
                self.request = max(0, min(len(self.requests) - 1, self.request + delta))
            elif key in ("up", "down", "pgup", "pgdn"):
                delta = {"up": -1, "down": 1, "pgup": -self.page, "pgdn": self.page}[key]
                self.line = max(0, min(len(self.file.lines) - 1, self.line + delta))
            return True
        if key == "p":
            if not self.file:
                rows = list(self.tree())
                if not rows or rows[self.cursor][0] not in self.files:
                    return True
                self.file = self.files[rows[self.cursor][0]]
                self.line = self.step = 0
            self.show_history = True
            self.request = max(0, len(self.requests) - 1)
            return True
        if self.show_map:
            if key in ("esc", "backspace", "m", "enter"):
                self.show_map = False
            elif key == "tab":
                self.in_prompt = not self.in_prompt
            elif key in ("up", "down"):
                self.step = max(0, min(len(self.file.steps) - 1, self.step + (1 if key == "down" else -1)))
            elif key in ("left", "right", "pgup", "pgdn", "home", "end"):
                delta = {"left": -1, "right": 1, "pgup": -self.page, "pgdn": self.page,
                         "home": -len(self.file.lines), "end": len(self.file.lines)}[key]
                self.line = max(0, min(len(self.file.lines) - 1, self.line + delta))
            return True
        if key in ("1", "2", "3"):
            self.metric = int(key) - 1
        elif key == "tab":
            self.metric = (self.metric + 1) % 3
        if self.file:
            if key == "m":
                self.show_map, self.in_prompt = True, False
            elif key in ("esc", "backspace", "enter"):
                self.file = None
            elif key in ("left", "right"):
                self.step = max(0, min(len(self.file.steps) - 1, self.step + (1 if key == "right" else -1)))
                if self.file.steps and self.file.steps[self.step].rows:
                    chosen = self.file.steps[self.step]
                    self.line = next((i for i, l in enumerate(self.file.lines)
                                      if l in chosen.rows.values()), self.line)
            elif key in ("down", "up", "pgdn", "pgup"):
                delta = {"down": 1, "up": -1, "pgdn": self.page, "pgup": -self.page}[key]
                self.line = max(0, min(len(self.file.lines) - 1, self.line + delta))
            return True
        rows = list(self.tree())
        if not rows:
            return True
        path = rows[self.cursor][0]
        if key in ("down", "up", "pgdn", "pgup", "home", "end"):
            delta = {"down": 1, "up": -1, "pgdn": self.page, "pgup": -self.page,
                     "home": -len(rows), "end": len(rows)}[key]
            self.cursor = max(0, min(len(rows) - 1, self.cursor + delta))
        elif key == "m" and path in self.files:
            self.file = self.files[path]
            self.line = 0
            self.step = max(0, len(self.file.steps) - 1)
            self.show_map, self.in_prompt = True, False
        elif key in ("enter", "right", "space"):
            if path in self.files:
                self.file = self.files[path]
                self.line = next((i for i, row in enumerate(self.file.lines) if row.blind), 0)
                self.step = next((i for i, s in enumerate(self.file.steps) if s.blind), 0)
            elif path in self.open and key != "right":
                self.open.remove(path)
            else:
                self.open.add(path)
        elif key == "left":
            if path in self.open:
                self.open.remove(path)
            elif "/" in path.rstrip("/"):
                parent = path.rstrip("/").rsplit("/", 1)[0] + "/"
                self.cursor = next(i for i, (p, _) in enumerate(rows) if p == parent)
        return True

    def render(self, w, h):
        s = Screen(w, h)
        if w < 78 or h < 18:
            s.put(0, 0, "Folio needs 78 × 18 cells. Press q to quit.")
            return s
        if self.show_history:
            path = "/".join(map(safe, self.file.path.split("/")))
            self.page = h - 8
            draw_history(s, self.file, self.requests, self.request, self.line, path)
            return s
        if self.show_map:
            path = "/".join(map(safe, self.file.path.split("/")))
            draw_map(s, self.file, self.step, self.line, self.in_prompt, self.prompts, path)
            return s
        s.band(0, PANEL)
        s.put(0, 2, "▰▰  F O L I O", MINT)
        s.put(0, 20, " /  CODEX    ·    SESSION REPLAY", DIM)
        s.put(0, w - 18, "●  LOCAL ONLY", MINT)
        total = self.new + self.repeat
        s.put(2, 2, "READ BUDGET", DIM)
        s.put(2, 17, f"{self.new:,} B new", MINT)
        s.put(2, w // 2, f"{self.repeat:,} B repeated", GOLD)
        s.put(2, w - 14, pct(self.repeat, total).rjust(10), GOLD)
        split = round((w - 4) * self.new / total) if total else 0
        s.put(3, 2, "━" * split, MINT)
        s.put(3, 2 + split, "━" * (w - 4 - split), GOLD if total else DIM)
        s.put(4, 2, f"{self.reads} reads   ·   {len(self.files)} files", WHITE)
        s.put(4, w // 2, f"{self.blind} unseen edit" + ("" if self.blind == 1 else "s"), PINK)
        s.put(4, w - 21, f"{self.gaps} evidence gaps".rjust(18), LILAC)
        self.page = h - 11
        if self.file:
            self.detail(s)
        else:
            self.repository(s)
        s.band(h - 1, PANEL)
        hints = ("↑↓ Line  ←→ Call  m Heatmap  p History  Esc Tree" if self.file else
                 "↑↓ Move  ←→ Fold  Enter Open  1–3 Heatmap  m Map  p History")
        s.put(h - 1, 2, hints, WHITE)
        s.put(h - 1, w - 10, "q Quit", DIM)
        return s

    def repository(self, s):
        w, h = s.w, s.h
        s.put(6, 2, "REPOSITORY", WHITE)
        for i, title in enumerate(METRICS):
            s.put(6, w - 42 + 14 * i, f" {i + 1} {title} ".ljust(13),
                  INK if i == self.metric else DIM, MINT if i == self.metric else PANEL)
        s.put(8, 3, "PATH", DIM)
        s.put(8, w - 45, "INTENSITY      READS     SEEN   REPEAT", DIM)
        rows = list(self.tree())
        self.offset = min(self.cursor, max(self.offset, self.cursor - self.page + 1))
        for i, (path, depth) in enumerate(rows[self.offset:self.offset + self.page], self.offset):
            y = 9 + i - self.offset
            selected = i == self.cursor
            if selected:
                s.band(y, SELECT)
                s.put(y, 1, "▌", MINT)
            x = min(3 + (depth - 1) * 2, w - 55)
            name = safe(path.rstrip("/").split("/")[-1])
            if path not in self.files:
                arrow = "▾" if path in self.open else "▸"
                s.put(y, x, f"{arrow} {name}/"[:w - 48 - x], BLUE)
                continue
            f = self.files[path]
            proportions = (f.reads / self.maximum, f.seen / max(1, len(f.lines)),
                           f.repeat / max(1, f.new + f.repeat))
            value = proportions[self.metric]
            color = HEAT[min(5, int(value * 5) + 1)] if value else DIM
            s.put(y, x, ("▪ " + name)[:w - 48 - x], color)
            if f.blind:
                s.put(y, w - 50, "!", PINK)
            if any(t.status in ("cut", "partial", "unknown", "missing") for t in f.steps):
                s.put(y, w - 48, "?", LILAC)
            size = max(1, round(value * 12)) if value else 0
            s.put(y, w - 45, "▰" * size, color)
            s.put(y, w - 45 + size, "▱" * (12 - size), DIM)
            for j, label in enumerate((str(f.reads), pct(f.seen, len(f.lines)), pct(f.repeat, f.new + f.repeat))):
                s.put(y, w - 31 + j * 9, label.rjust(6), color if self.metric == j else WHITE)
        s.put(h - 2, 2, "! Unseen edit     ? Missing or partial evidence", DIM)
        if self.skipped:
            s.put(h - 2, w - 36, f"{self.skipped} skipped", LILAC)
        s.put(h - 2, w - 23, f"{self.cursor + 1} / {len(rows)}".rjust(20), DIM)

    def detail(self, s):
        f, w, h = self.file, s.w, s.h
        path = "/".join(map(safe, f.path.split("/")))
        s.put(6, 2, path[-(w - 37):], MINT)
        s.put(6, w - 36, f"{f.reads} reads  {pct(f.seen,len(f.lines))} seen  {pct(f.repeat,f.new+f.repeat)} repeat", WHITE)
        right = w - 42
        cols = max(1, (right - 30) // 4)
        first = max(0, self.step - cols + 1)
        calls = f.steps[first:first + cols]
        s.put(8, 2, "LINE   HITS", DIM)
        for j, step in enumerate(calls):
            s.put(8, 15 + j * 4, f"{step.number:03}"[-3:], WHITE if first + j == self.step else DIM)
        s.put(8, right, "CALL   STATUS     RANGE       REPEAT", DIM)
        if f.steps:
            s.put(6, 2, path[-(w - 40):], MINT)
        top = min(max(0, self.line - self.page // 2), max(0, len(f.lines) - self.page))
        for i, line in enumerate(f.lines[top:top + self.page], top):
            y = 9 + i - top
            if i == self.line:
                s.put(y, 0, " " * (right - 2), WHITE, SELECT)
            color = GOLD if line.hits > 1 else MINT if line.hits else LILAC if line.inferred else DIM
            s.put(y, 2, str(i + 1).rjust(4), WHITE)
            s.put(y, 9, str(line.hits).rjust(2), color)
            seen = any(line in step.rows.values() and step.status not in ("edit", "missing")
                       for step in f.steps[:first])
            for j, step in enumerate(calls):
                mark, tint = "·", DIM
                if line in step.rows.values():
                    if step.status == "edit":
                        mark, tint = "◆", PINK
                    elif step.status == "missing":
                        mark, tint = "?", LILAC
                    else:
                        mark, tint = ("■", GOLD) if seen else ("■", MINT)
                        seen = True
                s.put(y, 16 + j * 4, mark, tint)
            if line.blind:
                s.put(y, right - 15, "! unseen edit", PINK)
        start = min(max(0, self.step - self.page // 2), max(0, len(f.steps) - self.page))
        for j, step in enumerate(f.steps[start:start + self.page], start):
            y = 9 + j - start
            if j == self.step:
                s.put(y, right - 1, " " * 41, WHITE, SELECT)
            tint = PINK if step.status == "edit" else MINT if step.status == "ok" else LILAC
            s.put(y, right, f"#{step.number:03}", WHITE)
            s.put(y, right + 7, step.status, tint)
            s.put(y, right + 18, step.ranges()[:11], WHITE)
            if step.new + step.repeat:
                s.put(y, right + 30, pct(step.repeat, step.new + step.repeat).rjust(6), GOLD)
        if f.steps:
            step = f.steps[self.step]
            detail = f"#{step.number:03}   {step.status}   Lines {step.ranges()}   "
            if step.status == "edit":
                detail += f"{step.blind} edited before first confirmed read"
            elif step.status == "missing":
                detail += "Inferred from request"
            else:
                detail += f"{step.new} B new   {step.repeat} B repeated"
            s.put(h - 3, 2, detail[:w - 4], WHITE)
        s.put(h - 2, 2, "■ First read", MINT)
        s.put(h - 2, 17, "■ Repeat", GOLD)
        s.put(h - 2, 29, "◆ Edit", PINK)
        s.put(h - 2, 39, "? Inferred", LILAC)
        return s


def terminal(window, app):
    curses.noecho()
    window.keypad(True)
    try:
        curses.curs_set(0)
    except curses.error:
        pass
    curses.start_color()
    curses.use_default_colors()
    colors = {INK: -1, PANEL: 236, SELECT: 239, DIM: 248, WHITE: 255,
              MINT: 79, GOLD: 221, PINK: 211, BLUE: 111, LILAC: 183, "coral": 209,
              "cream": 230, "sea": 116, "sage": 150, "amber": 216, "rose": 175}
    if curses.COLORS < 256:
        colors.update({PANEL: -1, SELECT: 4, DIM: 7, WHITE: 7, MINT: 6,
                       GOLD: 3, PINK: 1, BLUE: 4, LILAC: 5, "coral": 1,
                       "cream": 7, "sea": 6, "sage": 2, "amber": 3, "rose": 5})
    pairs = {}
    keys = {curses.KEY_UP: "up", curses.KEY_DOWN: "down", curses.KEY_LEFT: "left",
            curses.KEY_RIGHT: "right", curses.KEY_PPAGE: "pgup", curses.KEY_NPAGE: "pgdn",
            curses.KEY_HOME: "home", curses.KEY_END: "end", curses.KEY_BACKSPACE: "backspace",
            27: "esc", 10: "enter", 13: "enter", 9: "tab", 32: "space",
            ord("j"): "down", ord("k"): "up", ord("h"): "left", ord("l"): "right"}
    while True:
        h, w = window.getmaxyx()
        screen = app.render(w, h)
        window.erase()
        for y, x, text, fg, bg in screen.runs():
            if (fg, bg) not in pairs:
                index = len(pairs) + 1
                foreground = 0 if fg == INK and bg not in (INK, PANEL) else colors[fg]
                curses.init_pair(index, foreground, colors[bg])
                pairs[fg, bg] = curses.color_pair(index)
            try:
                window.addstr(y, x, text, pairs[fg, bg])
            except curses.error:
                pass
        window.refresh()
        code = window.getch()
        if not app.key(keys.get(code, chr(code) if 0 <= code < 128 else "")):
            return
