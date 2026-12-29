#!/usr/bin/env python3
"""Run Folio from a repository checkout."""
from src.cli import main
from src.codex import import_trace
from src.engine import load
from src.tui import App, Screen, terminal

__all__ = ["App", "Screen", "import_trace", "load", "main", "terminal"]


if __name__ == "__main__":
    main()
