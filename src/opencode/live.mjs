import path from "node:path"
import { readPage } from "./pages.mjs"

function projectPath(name, root) {
  if (typeof name !== "string" || !name || /[\p{Cc}\p{Cf}]/u.test(name)) return
  const file = root ? path.relative(root, path.resolve(root, name)) : path.normalize(name)
  if (!file || path.isAbsolute(file) || file === ".." || file.startsWith("../")) return
  return file
}

// Use the TUI's own session data. Keep only ranges and counts in the view.
// A write invalidates earlier rows, even if a later read has identical text.
export function sessionReads(messages, root) {
  const files = new Map()
  const versions = new Map()
  let missing = 0
  const calls = messages.flatMap(message => message.type === "assistant" && Array.isArray(message.content)
    ? message.content.filter(part => part.type === "tool" && part.state.status === "completed")
    : [])
  calls.sort((a, b) => (a.time?.completed ?? 0) - (b.time?.completed ?? 0))
  for (const { name, state } of calls) {
    const file = projectPath(state.input.path ?? state.input.filePath, root)
    if (name === "edit" || name === "write" || name === "apply_patch") {
      const changes = state.metadata?.files
      if (Array.isArray(changes)) {
        for (const change of changes) {
          versions.delete(projectPath(change.filePath ?? change.file, root))
          versions.delete(projectPath(change.movePath, root))
        }
      } else if (file) versions.delete(file)
      else versions.clear()
      continue
    }
    if (name !== "read") continue
    const result = readPage(state.content?.find(block => block.type === "text")?.text)
    if (!file || !result?.page.length || projectPath(result.file, root) !== file) {
      missing++
      continue
    }
    const entry = files.get(file) ?? { file, rows: new Map(), reads: [], last: 0 }
    files.delete(file)
    files.set(file, entry)
    const previous = versions.get(file) ?? new Map()
    versions.set(file, previous)
    const { start, page, complete, rows } = result
    const end = start + page.length - 1
    entry.last = Math.max(entry.last, end)
    const cut = !complete || rows.slice(page.length + 1).some(row => row.startsWith("[Output truncated"))
    entry.reads.push({ start, end, cut })
    for (const [i, row] of page.entries()) {
      const line = start + i
      const count = previous.get(line) === row ? entry.rows.get(line) + 1 : 1
      previous.set(line, row)
      entry.rows.set(line, count)
    }
  }
  return { files: [...files.values()].reverse(), missing }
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
