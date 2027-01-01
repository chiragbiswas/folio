"""Run with python3 -B demo/verify.py."""
import json
import sys
import tempfile
from pathlib import Path

base = Path(__file__).resolve().parent
sys.path.insert(0, str(base.parent))
from src.tui import App
from src.engine import load
from src.heatmap import coverage, load_prompts
from src.history import duplicate_span
from src.codex import import_trace, result
from src.observations import Edit, Read

root = base / "repo"
events, skipped = import_trace(base / "session.jsonl", root)
files = load(root, events)
prompts = load_prompts(base / "prompts.jsonl", events)
app = App(files, skipped, prompts)
router = files["src/engine/router.py"]
assert (app.reads, app.new, app.repeat, app.blind, app.gaps) == (16, 468, 450, 1, 2)
assert (router.reads, router.seen, router.new, router.repeat) == (5, 16, 144, 279)
assert [s.ranges() for s in router.steps] == ["1-8", "4-12", "1-6", "14", "9-16", "1-16"]
assert [s.repeat for s in router.steps] == [0, 45, 54, 0, 36, 144]
assert router.steps[2].status == "cut"
assert router.lines[13].blind and router.lines[13].hits == 2
assert router.steps[4].new == 36
assert not files["tests/test_cache.py"].seen
assert all(l.inferred for l in files["tests/test_cache.py"].lines)

for index, expected in [(4, (12, 12)), (5, (16, 8))]:
    session, visible, _ = coverage(router, index, prompts[router.steps[index].call_id])
    assert (len(session), len(visible)) == expected
assert [i for i, line in enumerate(router.lines, 1) if visible[line]] == list(range(9, 17))
app.cursor = next(i for i, (name, _) in enumerate(app.tree()) if name == router.path)
for key in ("enter", "right", "right", "m"):
    app.key(key)
assert app.show_map and app.step == 5
session_screen = app.render(84, 22)
app.key("tab")
prompt_screen = app.render(84, 22)
assert "16 / 16" in "".join(c[0] for c in session_screen.cells[3])
assert "8 / 16" in "".join(c[0] for c in prompt_screen.cells[3])
assert [c[1] for c in prompt_screen.cells[5][2:-2]] == ["rose"] * 40 + ["sea"] * 40
app.prompts = {}
assert "Prompt unavailable" in "".join(c[0] for c in app.render(84, 22).cells[3])
app.key("esc")
assert not app.show_map
assert len(prompts.requests) == 7
assert duplicate_span([0, 1, 2, 3, 3, 0, 1], 3) == (3, 5)
assert duplicate_span([0, 1, 2, 3, 3, 0, 1], 5) is None
app = App(files, skipped, prompts)
app.cursor = next(i for i, (name, _) in enumerate(app.tree()) if name == router.path)
for key in ("p", "down", "down", "down", "left", "left"):
    app.key(key)
screen = app.render(84, 24)
assert "Duplicate in #3–5" in "".join(c[0] for c in screen.cells[3])
assert "From reads #001 + #002 + #003" in "".join(c[0] for c in screen.cells[-2])
app.key("right")
assert "No copies" in "".join(c[0] for c in app.render(84, 24).cells[3])
app.key("esc")
assert not app.show_history

with tempfile.TemporaryDirectory() as temp:
    path = Path(temp)
    (path / "a").write_text("first\ninserted\nnew\nlast\n")
    file = load(path, [
        Read("a", 1, None, "first\nold\nlast\n", "ok"),
        Edit("a", [[" first", "+inserted", "-old", "+new", " last"]]),
        Read("a", 1, None, "first\ninserted\nnew\nlast\n", "ok"),
    ])["a"]
    assert [l.hits for l in file.lines] == [2, 1, 1, 2]
    assert file.repeat == len(b"first\nlast\n")
    assert file.new == len(b"first\nold\nlast\ninserted\nnew\n")
    assert file.blind == 0
    wrapped = [{"type": "text", "text": "Chunk ID: demo\nOutput:\n"},
               {"type": "text", "text": json.dumps({"exit_code": 0, "output": "first\n"})}]
    assert result(wrapped) == ("first\n", "ok")
    file = load(path, [Read("a", 1, None, "first\n", "ok")])["a"]
    assert file.seen == 1 and file.steps[0].status == "partial"
    file = load(path, [Read("a", 1, None, "1:first\n4:last\n", "ok", True, True)])["a"]
    assert file.steps[0].ranges() == "1,4"

print("Verified demo totals, call ranges, truncation, missing evidence, line identity, prompt heatmap and wrapped results.")
