# Folio

Folio maps what coding agents read, how much they reread, and which lines they edit before seeing them. In OpenCode, use `/folio` to inspect reads and control deduplication during a session. The standalone terminal viewer replays Codex and OpenCode traces.

![OpenCode sidebar and /folio panel during a prompt history edit](demo/folio-opencode-task.gif)

In this session, Codex used OpenCode through a local bridge to remove copy-count captions from Folio. The pink band marks lines 35–52 of `src/history.py`, which the agent reread before editing. Open `/folio` to see the two returned ranges.

## Source layout

- [`src/cli.py`](src/cli.py) handles CLI arguments and loads the demo. [`src/tui.py`](src/tui.py) renders the terminal interface.
- [`src/codex.py`](src/codex.py) imports traces into [observations](src/observations.py). [`src/engine.py`](src/engine.py) reconstructs file versions and calculates metrics.
- [`src/heatmap.py`](src/heatmap.py) compares session reads with captured prompt evidence. [`src/history.py`](src/history.py) shows how those reads persist across requests.
- [`.opencode/plugins/folio/tui.tsx`](.opencode/plugins/folio/tui.tsx) renders the OpenCode sidebar and `/folio` panel. [`src/opencode/live.mjs`](src/opencode/live.mjs) builds the heatmap from session reads.
- [`src/opencode/unread.mjs`](src/opencode/unread.mjs) checks live session coverage. [`src/opencode/prompts.mjs`](src/opencode/prompts.mjs) captures prompt evidence and [`src/opencode_trace.py`](src/opencode_trace.py) imports sessions.

## OpenCode · Live session

Start `opencode --standalone` in this repository with OpenCode 2.6.7. The sidebar shows the most recently read file. Open **`/folio`** in a session to inspect the heatmap and returned ranges.

- **↑ ↓** switch files. **PgUp/PgDn** scroll through the selected file's reads. **Esc** closes the panel.
- **d** toggles deduplication for the next request in this session. The override lasts until the server restarts. Other sessions use their own settings.

The [TUI plugin](.opencode/plugins/folio/tui.tsx) reads completed tool results from OpenCode's session view. Teal marks returned lines, pink marks repeated identical lines, and dots mark gaps. Each block represents a range when the file is wider than the panel. The strip ends at the highest returned line. Partial results contribute only the numbered rows that arrived. Edits reset repeat detection for the affected file.

## OpenCode · `folio_unread`

OpenCode discovers [the plugin](.opencode/plugins/folio.js) when you start it in this repository. To use it in another project, copy `.opencode/plugins/folio.js` and `src/opencode/` into the same relative paths in that project, then restart OpenCode. For the live panel on OpenCode 2, also copy `.opencode/plugins/folio/tui.tsx`. The read tool supports OpenCode 1.19.6 and 2.6.7.

Try asking the agent to read the first six lines of `demo/repo/src/engine/router.py`, then call `folio_unread` on that file. The tool accepts an absolute or project-relative `filePath`, an optional 1-based `offset`, and an optional `limit` in lines. By default it checks the entire file.

```text
Lines 1-16 of 16 | 6/16 confirmed
Confirmed: 1-6
Unread: 7-16
Suggested read: offset=7 limit=10
```

The agent can use those arguments with OpenCode's built-in `read` tool. Folio leaves that tool's behavior intact. It requests normal read permission and returns only ranges and counts. It reads local UTF-8 files up to 4 MiB inside the worktree.

- **Confirmed** means the numbered line in a completed `read` result matches the current file. Folio uses session history, so coverage can survive a restart.
- **Unread** means Folio found no matching full line for this version. It follows unchanged lines through `edit` and `apply_patch` diffs. A full `write` resets coverage.
- **Uncertain** marks missing, incomplete, or compacted results. A normal cutoff confirms only the rows actually returned.

The tool tracks OpenCode's built-in `read` calls. OpenCode 2 supplies active session history, which can omit older reads after compaction. The replay uses the full session export. Shell output, search snippets, and other sessions are outside this measurement.

To run the plugin tests with Node.js 22+ after OpenCode has installed the plugin SDK in `.opencode/node_modules`:

```sh
node --test opencode/folio.test.mjs
```

## Optional prompt deduplication

On OpenCode 2, press **d** in `/folio` to enable deduplication for one session. To enable it by default for the process, launch `FOLIO_DEDUP=1 opencode --standalone` in this repository.

If two reads of the same file overlap, Folio replaces repeated, identical numbered lines in the later result with a reference such as `4-6: see earlier read`. It checks each outgoing prompt independently, so a read can supply the full text again after the earlier result drops out. Edits, writes and shell calls reset the comparison. OpenCode keeps the original results in its session history.

Deduplication takes precedence over `FOLIO_PROMPT_DIR`. Folio skips prompt capture while deduplication is enabled for the session.

## Capture a live OpenCode session

Set `FOLIO_PROMPT_DIR` before launching OpenCode in this checkout. Use an absolute path outside the repository. On OpenCode 2, use `--standalone` so the plugin inherits the capture directory from your shell. Ask the agent to read two overlapping ranges of the same file. Exit the session and use the session list to find its ID.

```sh
export FOLIO_PROMPT_DIR="$(mktemp -d)"
opencode --standalone
opencode session list --standalone
python3 -B folio.py --opencode SESSION_ID .
```

For OpenCode 1, omit `--standalone`. Select the file, press **m**, then **Tab**. Each read has a snapshot of the earlier read results OpenCode included when preparing that request. The plugin records only call IDs in `$FOLIO_PROMPT_DIR/SESSION_ID.prompts.jsonl`. The CLI reads the session export in memory. Use `--prompts` to point to a snapshot file from another shell.

The hook observes OpenCode's messages after history filtering and before provider conversion. Later plugins or the provider adapter can change the final request. Folio labels this evidence **Captured input**. If OpenCode has already discarded the original text of a result, Folio marks that read as missing. Capture is opt-in and starts with the next primary request after the plugin loads.

## Codex · terminal replay

Use Python 3.9+ with curses in a terminal at least 78 columns wide and 18 rows tall. Folio uses the Python standard library.

```sh
python3 -B folio.py --demo
python3 -B folio.py path/to/session.jsonl path/to/repository
python3 -B folio.py --demo --summary
```

Use the repository snapshot from the end of the session. Folio reads local files, parses tool results, and never runs commands from the trace. The interface shows paths, line numbers and metrics. It omits source text and conversation content.

## Controls

| Key | Action |
| --- | --- |
| ↑ ↓ | Move through the tree or through lines in a file |
| Enter | Toggle a directory or inspect a file |
| 1 / 2 / 3 | Switch between reads, coverage and repeated bytes |
| ← → | Fold or expand a directory, or select a call in the file view |
| m | Open the line heatmap for the selected file or call |
| p | Open prompt history for the selected file |
| Tab | Switch between Session and In prompt in the heatmap |
| ← → / ↑ ↓ | Select a line or move between calls in the heatmap |
| Esc | Return to the previous view |
| q | Quit |

## Prompt history

Press **p** on a file to see how long copies of each line stayed in the model input. Move left and right between requests and up and down between lines. Pink cells show multiple copies of the same line version. The selected line shows the contributing reads and the consecutive span of requests with duplicates.

With `FOLIO_PROMPT_DIR` set, the plugin saves one `{"request":true,"visible":[...]}` record per primary agent request, including requests that lead to other tools or a final answer. The existing `before` records still link reads to their prompt. Older captures with only `before` records support the original heatmap. Start a fresh capture for the full timeline.

The counts cover confirmed lines from the built-in `read` tool. The hook observes OpenCode's prepared messages before provider conversion. A duplicate that persists through the last column was still present at the end of the capture. The counts describe prompt occupancy, independent of token billing.

## Session and prompt heatmaps

In the demo, select `router.py` in the tree and press `m`. The map opens just before the last read. Press Tab to switch views or ↑ to step back to the previous call.

**Session** colors each line by how many times its current version appeared in earlier tool results. **In prompt** highlights the lines present verbatim in the selected prompt snapshot. Pink marks earlier reads missing from that prompt. Each position represents a line in the final repository snapshot. For long files, a position spans a range and shows its highest read count or whether any line in that range is visible. Selected line details and coverage totals use exact counts.

The [demo snapshots](demo/prompts.jsonl) simulate compaction. Before the sixth call, all 16 lines have been read and only lines 9–16 remain in the prompt. Ordinary Codex traces lack complete prompt evidence. Folio shows **Prompt unavailable** when a snapshot is missing.

To supply captured evidence, run `python3 -B folio.py session.jsonl repo --prompts prompts.jsonl`. Each JSONL record names the upcoming tool call and lists the earlier tool results included in full, using the trace's original call IDs. The last demo record looks like this.

```json
{"before": "10", "visible": ["8"], "simulated": true}
```

Use `"visible": []` for a known empty set. Omit the record if the prompt is unknown or contains partial results. The optional `simulated` flag labels demo data. The snapshot file contains only IDs and flags.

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
