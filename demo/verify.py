"""Run with python3 -B demo/verify.py."""
import json
import sys
import tempfile
from pathlib import Path

base = Path(__file__).resolve().parent
sys.path.insert(0, str(base.parent))
from folio import App
from engine import load
from codex import import_trace, result
from observations import Edit, Read

root = base / "repo"
events, skipped = import_trace(base / "session.jsonl", root)
files = load(root, events)
app = App(files, skipped)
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

print("Verified demo totals, call ranges, truncation, missing evidence, line identity and wrapped results.")
