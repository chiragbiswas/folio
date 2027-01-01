import path from "node:path"
import { readPage } from "./pages.mjs"
import { afterPatch } from "./unread.mjs"

export const promptStates = ["Unknown", "Read earlier", "In prompt", "Changed"]

export function projectPath(name, root) {
  if (typeof name !== "string" || !name || /[\p{Cc}\p{Cf}]/u.test(name)) return
  const file = root ? path.relative(root, path.resolve(root, name)) : path.normalize(name)
  if (!file || path.isAbsolute(file) || file === ".." || file.startsWith("../")) return
  return file
}

// Use the TUI's own session data. Keep only ranges and counts in the view.
// A write invalidates earlier rows, even if a later read has identical text.
export function sessionReads(messages, root, snapshot) {
  const files = new Map()
  const versions = new Map()
  const evidence = new Map(snapshot?.reads)
  let missing = 0

  function update(file, patch) {
    versions.delete(file)
    const entry = files.get(file)
    if (!entry) return
    const mapped = afterPatch(entry.prompt, patch, 3)
    if (mapped.size === 0 && !patch) {
      for (const line of entry.prompt.keys()) mapped.set(line, 0)
    }
    entry.prompt = mapped
    entry.promptLast = 0
    for (const line of entry.prompt.keys()) entry.promptLast = Math.max(entry.promptLast, line)
  }

  const calls = messages.flatMap(message => message.type === "assistant" && Array.isArray(message.content)
    ? message.content.filter(part => part.type === "tool" && part.state.status === "completed")
    : [])
  calls.sort((a, b) => (a.time?.completed ?? 0) - (b.time?.completed ?? 0))
  for (const { name, state, id } of calls) {
    const file = projectPath(state.input.path ?? state.input.filePath, root)
    if (name === "edit" || name === "write" || name === "apply_patch") {
      const changes = state.metadata?.files
      if (Array.isArray(changes)) {
        for (const change of changes) {
          const modified = change.type === "update" || change.status === "modified"
          const target = projectPath(change.filePath ?? change.file, root)
          update(target, modified ? change.patch : undefined)
          update(projectPath(change.movePath, root))
        }
      } else if (file) {
        update(file, name === "edit" ? state.metadata?.filediff?.patch ?? state.metadata?.diff : undefined)
      } else {
        for (const key of files.keys()) update(key)
      }
      continue
    }
    if (name !== "read") continue
    const result = readPage(state.content?.find(block => block.type === "text")?.text)
    if (!file || !result?.page.length || projectPath(result.file, root) !== file) {
      missing++
      continue
    }
    const entry = files.get(file) ?? { file, rows: new Map(), reads: [], last: 0, prompt: new Map(), promptLast: 0 }
    files.delete(file)
    files.set(file, entry)
    const previous = versions.get(file) ?? new Map()
    versions.set(file, previous)
    const { start, page, complete, rows } = result
    const end = start + page.length - 1
    entry.last = Math.max(entry.last, end)
    entry.promptLast = Math.max(entry.promptLast, end)
    const cut = !complete || rows.slice(page.length + 1).some(row => row.startsWith("[Output truncated"))
    const ranges = evidence.get(id)
    entry.reads.push({ start, end, cut })
    for (const [i, row] of page.entries()) {
      const line = start + i
      const same = previous.get(line) === row
      const count = same ? entry.rows.get(line) + 1 : 1
      const present = ranges?.some(([a, b]) => a <= line && line <= b)
      const status = !snapshot?.available || !id ? 0 : present ? 2 : 1
      entry.prompt.set(line, same ? Math.max(entry.prompt.get(line) ?? 0, status) : status)
      previous.set(line, row)
      entry.rows.set(line, count)
    }
  }
  return { files: [...files.values()].reverse(), missing }
}

export function promptRanges(file) {
  const ranges = []
  let start = 1
  for (const [line, status] of [...file.prompt].sort(([a], [b]) => a - b)) {
    if (line > start) ranges.push({ start, end: line - 1, status: 0 })
    const last = ranges.at(-1)
    if (last?.status === status && last.end === line - 1) last.end = line
    else ranges.push({ start: line, end: line, status })
    start = line + 1
  }
  return ranges
}

export function heatmap(rows, width) {
  const cells = Array(width).fill(0)
  let last = 0
  for (const line of rows.keys()) last = Math.max(last, line)
  for (const [line, count] of rows) {
    const from = Math.floor((line - 1) * width / last)
    const to = Math.ceil(line * width / last)
    for (let i = from; i < to; i++) cells[i] = Math.max(cells[i], count)
  }
  return cells
}
