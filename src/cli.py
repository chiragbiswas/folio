"""Folio · a local terminal explorer for coding-agent reads."""
import argparse
import curses
import json
import os
import subprocess
import sys
from pathlib import Path

from .codex import import_trace
from .engine import load
from .heatmap import load_prompts
from .opencode_trace import import_session
from .tui import App, terminal


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path, nargs="?")
    parser.add_argument("repository", type=Path, nargs="?")
    parser.add_argument("--demo", action="store_true")
    parser.add_argument("--opencode", action="store_true", help="use an OpenCode session ID instead of a trace path")
    parser.add_argument("--prompts", type=Path, help="JSONL snapshots of tool results present before each call")
    parser.add_argument("--summary", action="store_true", help="print aggregate metrics as JSON")
    args = parser.parse_args()
    if args.demo:
        if args.trace or args.repository or args.opencode:
            parser.error("--demo takes no paths")
        base = Path(__file__).resolve().parents[1] / "demo"
        args.trace, args.repository = base / "session.jsonl", base / "repo"
        if args.prompts is None:
            args.prompts = base / "prompts.jsonl"
    if not args.trace or not args.repository or not args.repository.is_dir():
        parser.error("provide a trace or session ID and repository directory, or use --demo")
    root = args.repository.resolve()
    try:
        if args.opencode:
            session_id = str(args.trace)
            events, skipped = import_session(session_id, root)
            if not args.prompts and os.environ.get("FOLIO_PROMPT_DIR"):
                snapshots = Path(os.environ["FOLIO_PROMPT_DIR"]) / (session_id + ".prompts.jsonl")
                if snapshots.is_file():
                    args.prompts = snapshots
        else:
            events, skipped = import_trace(args.trace, root)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError):
        parser.error("could not load the session. Check the trace path or OpenCode CLI and session ID.")
    try:
        prompts = load_prompts(args.prompts, events, allow_filtered=args.opencode) if args.prompts else {}
        app = App(load(root, events), skipped, prompts)
    except ValueError:
        parser.error("invalid prompt snapshot or unknown call ID")
    except (OSError, UnicodeError):
        parser.error("could not read prompts or repository")
    if args.summary:
        print(json.dumps(dict(reads=app.reads, new_bytes=app.new, repeat_bytes=app.repeat,
                              unseen_edits=app.blind, evidence_gaps=app.gaps, skipped=skipped)))
    elif not sys.stdout.isatty() or not sys.stdin.isatty():
        parser.error("interactive terminal required. Use --summary for JSON.")
    else:
        curses.wrapper(terminal, app)
