# Folio

An OpenCode plugin and terminal viewer for studying how coding agents read source code.

Folio asks how much of an agent’s reading budget goes toward code it has already seen. It tracks the lines each tool call actually returned and distinguishes repeated reads from reads of a new file version.

The `/folio` panel shows where reads overlap. The `folio_unread` tool helps agents find gaps in their coverage. An optional setting replaces repeated, unchanged lines in the next prompt with a reference to the earlier read.

![Folio’s Redis Streams team heatmap during an OpenCode coding task](demo/folio-redis-team.gif)

Two OpenCode sessions investigate and fix a Codex importer bug while Folio tracks their reads. The pink band shows their shared line ranges. Codex drove both sessions through a local bridge.

## Run locally

Start OpenCode 2.6.7 from the repository root.

```sh
opencode --standalone
```

The sidebar shows the most recently read file. Open **`/folio`** in a session. Use **Tab** to switch between Session reads and Prompt, **↑ ↓** to switch files, **PgUp/PgDn** to page through ranges, and **Esc** to close the panel.

**Session reads** shows returned lines in teal and repeated lines in pink. The list below the strip shows the exact ranges in chronological order.

**Prompt** shows which lines appeared in the latest request prepared by OpenCode, after Folio's deduplication and before provider conversion. Teal marks lines in the request. Pink marks earlier reads that are absent. Amber marks new or replaced lines identified by an edit. Dots mark unknown ranges. The list below the strip shows each range and its status.

The server keeps only call IDs and ranges for the latest request in each of the 32 most recently active sessions. This view works with deduplication enabled and requires no capture directory. If the server has restarted or lacks a snapshot, Folio reports that prompt evidence is unavailable. For a timeline of requests, enable [prompt history capture](#capture-prompt-history).

To install Folio in another project, copy [the server plugin](.opencode/plugins/folio.js), [the TUI plugin](.opencode/plugins/folio/tui.tsx), and [`src/opencode/`](src/opencode/) into the same relative paths. Restart OpenCode. For OpenCode 1.19.6, use the server plugin and `src/opencode/` for the read tool and prompt capture.

## Live team heatmap

OpenCode 2 sessions in the same checkout can share a Redis stream. Install the Node client with `npm ci --ignore-scripts` and start a local Redis server in one terminal.

```sh
room="$(mktemp -d /tmp/folio.XXXXXXXX)"
echo "$room/redis.sock"
redis-server --port 0 --unixsocket "$room/redis.sock" --unixsocketperm 600 \
  --dir "$room" --save "" --appendonly no
```

In two other terminals, use the printed socket path. Launch both sessions from the same repository root, giving each a distinct label.

```sh
export FOLIO_REDIS_SOCKET=/tmp/folio.XXXXXXXX/redis.sock
FOLIO_AGENT_NAME=Parser opencode --standalone
# In the second terminal, with the same socket exported
FOLIO_AGENT_NAME=Reviewer opencode --standalone
```

Open **`/folio`** and press **a** to switch between the session and team views. Use **↑ ↓** for files and **PgUp/PgDn** for agents. Each row represents one session. The combined strip highlights shared lines in pink, and the list below it gives exact overlaps. A second read within one session does not count as a shared read.

Folio publishes completed read ranges and edit locations with session and call IDs, agent labels, and repository-relative paths. The stream contains no source text, diffs or conversation. A successful edit or write resets the affected file's team coverage. Amber marks changed ranges when a patch identifies them. The display tracks reported tool activity, so changes outside these tools can leave coverage stale.

Each checkout has its own stream of up to 2,048 events. Reopening the panel replays retained events. The panel resumes from the last Redis ID after a disconnect and rebuilds from retained events if that ID has expired. The example server keeps data in memory until it stops. Run `node --test opencode/team.test.mjs` with the socket exported to exercise Redis replay and project isolation.

## Find unread lines

Ask the agent to read lines 1–6 of [`router.py`](demo/repo/src/engine/router.py), then call `folio_unread` on that file. The tool suggests the next range to read.

```text
Lines 1-16 of 16 | 6/16 confirmed
Confirmed: 1-6
Unread: 7-16
Suggested read: offset=7 limit=10
```

The tool accepts `filePath` and optional `offset` and `limit` arguments. Offsets start at 1. Folio requests read permission and checks UTF-8 files up to 4 MiB inside the worktree.

A line is **confirmed** when a completed OpenCode `read` returned the full line and its text matches the current file. Folio follows unchanged lines through patches. A full write resets coverage. Missing or incomplete results can leave lines **uncertain**. OpenCode 2 may drop earlier reads from active history during compaction.

## Deduplicate reads

Press **d** in `/folio` to toggle deduplication for the next request. The setting applies to the current session until the server restarts. To enable it by default for the process, start OpenCode with `FOLIO_DEDUP=1 opencode --standalone`.

If a second read repeats lines 4–6 of the same file, Folio can replace those rows with `4-6: see earlier read`. It checks each outgoing prompt independently. When the earlier result drops out, the later read can supply the full text again. Edits, writes and shell calls reset the comparison. OpenCode retains the original tool results in session history.

## Capture prompt history

To study which earlier reads remain available to the agent, start a fresh session with capture enabled. Folio skips capture while deduplication is active.

```sh
export FOLIO_PROMPT_DIR="$(mktemp -d)"
opencode --standalone
```

Ask the agent to read overlapping ranges of one file. Exit OpenCode, find the session ID, and replay the session in the same shell.

```sh
opencode session list --standalone
python3 -B folio.py --opencode SESSION_ID .
```

On OpenCode 1, omit `--standalone`. The plugin records call IDs in `$FOLIO_PROMPT_DIR/SESSION_ID.prompts.jsonl`. Use `--prompts PATH` to load the file from another shell.

Each column in prompt history represents a request. Pink cells mark multiple appearances of the same line version. Select a line to see the contributing reads and the consecutive requests in which the duplication persisted.

Folio observes OpenCode’s prepared messages after history filtering and before provider conversion. Later plugins and the provider adapter can change the final request. Folio labels these snapshots **Captured input**.

## Replay a session

The standalone viewer uses Python 3.9+ with curses and a terminal of at least 78 × 18 cells. Use the repository snapshot from the end of the session.

```sh
python3 -B folio.py --demo
python3 -B folio.py path/to/session.jsonl path/to/repository
python3 -B folio.py --opencode SESSION_ID path/to/repository
```

Folio parses tool results locally and reads OpenCode exports in memory. The viewer displays paths, line numbers and metrics. It omits conversation and source text and never executes commands from a trace.

| Key | Action |
| --- | --- |
| ↑ ↓ | Move through the tree or select a line |
| Enter | Expand a directory or inspect a file |
| 1 / 2 / 3 | Switch between reads, coverage and repeated bytes |
| ← → | Fold or expand a directory, or select a call in the file view |
| m | Open the heatmap for the selected file or call |
| Tab | Switch between session and prompt evidence in the heatmap |
| p | Open prompt history for the selected file |
| Esc / q | Go back or quit |

In the heatmap, use **← →** to select a line and **↑ ↓** to move between calls. In prompt history, use **← →** to move between requests and **↑ ↓** to select a line.

## Evidence and metrics

- **Reads** counts recognized read requests, including requests with missing output.
- **Coverage** is the fraction of lines in the final snapshot returned for their current version.
- **Repeated bytes** is the fraction of confirmed source bytes returned again for the same line version. Each matched row contributes its UTF-8 length plus one newline byte.
- **Unseen edits** count replaced or removed lines with no confirmed prior read. A replacement starts with a fresh read count.

A truncated result contributes only matched lines. Inferred ranges stay outside coverage and byte totals. The Codex importer handles selected literal shell reads and patches. Complex commands, ambiguous matches and edits outside the trace can leave gaps.

The session heatmap shows earlier reads. The prompt heatmap shows which of those results were present before the selected call. Ordinary Codex traces lack complete prompt evidence. Folio displays **Prompt unavailable** when a snapshot is missing.

To supply snapshots, pass `--prompts prompts.jsonl`. Each record pairs an upcoming call with the IDs of earlier reads included in full. Use an empty list for a known empty set. Omit the record for unknown or partial evidence. The [demo snapshots](demo/prompts.jsonl) illustrate the format.

## Verify the implementation

Run the plugin checks with Node.js 22+ after OpenCode has installed its SDK in `.opencode/node_modules`.

```sh
node --test opencode/folio.test.mjs
python3 -B demo/verify.py
python3 -B folio.py --demo --summary
```

The [synthetic trace](demo/session.jsonl) contains 918 confirmed source bytes, of which 450 (49.0%) are repeats. The third read requests an entire file and returns six lines. The next call edits line 14 before its first confirmed read. Regenerate the trace and simulated prompt snapshots with `python3 -B demo/generate.py`.

## Source layout

- [OpenCode server](.opencode/plugins/folio.js) and [TUI](.opencode/plugins/folio/tui.tsx) register the tools, sidebar and panel.
- [`src/opencode/`](src/opencode/) handles live reads, prompt capture and deduplication.
- [`stream.mjs`](src/opencode/stream.mjs) publishes and replays Redis events. [`team.mjs`](src/opencode/team.mjs) merges ranges by session and computes exact overlaps.
- [Codex](src/codex.py) and [OpenCode](src/opencode_trace.py) importers translate sessions into [observations](src/observations.py).
- [`src/engine.py`](src/engine.py) reconstructs file versions and computes metrics.
- [`src/cli.py`](src/cli.py) loads sessions for the [terminal viewer](src/tui.py), [heatmap](src/heatmap.py) and [prompt history](src/history.py).
