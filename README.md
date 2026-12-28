# Folio

Folio is a local TUI that maps what coding agents read, how much they reread, and which lines they edit before seeing them.

![Folio demo showing the repository heatmap, a truncated read, an unseen edit, and the repeats heatmap](demo.gif)

## Try it

Use Python 3.9+ with curses in a terminal at least 78 columns wide and 18 rows tall. Folio uses the Python standard library.

```sh
python3 -B folio.py --demo
python3 -B folio.py path/to/session.jsonl path/to/repository
python3 -B folio.py --demo --summary
```

The current importer supports Codex JSONL traces. Use the repository snapshot from the end of the session. Folio reads local files, parses tool results, and never runs commands from the trace. The interface shows paths, line numbers and metrics. It omits source text and conversation content.

## Controls

| Key | Action |
| --- | --- |
| ↑ ↓ | Move through the tree or through lines in a file |
| Enter | Toggle a directory or inspect a file |
| 1 / 2 / 3 | Switch between reads, coverage and repeated bytes |
| ← → | Fold or expand a directory, or select a call in the file view |
| Esc | Return to the tree |
| q | Quit |

## What the numbers mean

- **Reads** counts recognized requests, including those with missing output.
- **Coverage** is the share of lines in the final snapshot that appeared in a confirmed result for that version.
- **Repeated bytes** measures the share of confirmed source bytes returned again for the same line version. Each matched row contributes its UTF-8 length plus one newline byte. This measures reading across a session, independent of what remained in the model's context.
- **Unseen edits** count replaced or removed lines with no confirmed prior read. A later read of the replacement starts a fresh count.

Folio matches output against source lines and reconstructs earlier versions from unambiguous patches. A truncated result contributes only matched lines. Missing results can mark inferred ranges, which stay outside the byte totals and coverage. Unsupported calls are skipped. The importer handles selected literal shell reads and patches. Complex commands, ambiguous matches and edits outside the trace can leave gaps.

## Reproduce the demo

```sh
python3 -B demo/generate.py
python3 -B demo/verify.py
```

The synthetic session returns 918 confirmed bytes, of which 450 (49.0%) are repeats. In `router.py`, the third call requests the entire file and returns six lines. The next call edits line 14 before its first confirmed read. The verifier checks these ranges, the byte totals, missing evidence, and line identity across edits.
