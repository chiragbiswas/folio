import { open, realpath, stat } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import path from "node:path"

const MAX_FILE_BYTES = 4 * 1024 * 1024
const READ_LIMIT = 2000

// Trust only numbered rows in the returned content. The preview and footer
// can describe lines that never reached the agent.
function recordRead(state, seen, lineCount) {
  const start = state.input.offset || 1
  const end = Math.min(lineCount, start + (state.input.limit ?? READ_LIMIT) - 1)
  const text = state.output ?? state.content?.find(block => block.type === "text")?.text
  const body = text?.match(/(?:^|\n)<content>\r?\n([\s\S]*)/)
  const page = text?.match(/^Read file .+, lines (\d+)-(\d+)[^\n]*\n([\s\S]*)/)
  let next = start
  let hasFooter = false
  if ((body || page) && !state.time?.compacted) {
    const content = page ? page[3] : body[1]
    if (page) next = Number(page[1])
    for (const row of content.split(/\r?\n/)) {
      const match = /^(\d+): (.*)$/.exec(row)
      if (!match || Number(match[1]) !== next || next > end) {
        if (row === "") continue
        hasFooter = /^\((?:Showing lines |Output capped |End of file - )/.test(row)
        break
      }
      if (match[2].endsWith("... (line truncated to 2000 chars)")) {
        if (!seen.has(next)) seen.set(next, null)
      } else {
        seen.set(next, match[2])
      }
      next++
    }
    if (page) hasFooter = next === Number(page[2]) + 1
  }
  // An interrupted result leaves the requested suffix uncertain. A normal
  // OpenCode cutoff explicitly tells us where the returned range ended.
  if (!hasFooter) {
    for (let i = next; i <= end; i++) {
      if (!seen.has(i)) seen.set(i, null)
    }
  }
}

// Translate surviving line numbers using a unified diff. Removed rows lose
// their evidence, even when identical text is later inserted at that position.
export function afterPatch(seen, patch, changed) {
  if (typeof patch !== "string" || !seen.size) return new Map()
  const mapped = new Map()
  const hunks = []
  let old = 0
  let current = 0
  let oldEnd = 0
  let newEnd = 0
  for (const row of patch.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row)
    if (header) {
      if (old !== oldEnd || current !== newEnd) return new Map()
      const oldCount = Number(header[2] ?? 1)
      const newCount = Number(header[4] ?? 1)
      old = Number(header[1]) + (oldCount === 0 ? 1 : 0)
      current = Number(header[3]) + (newCount === 0 ? 1 : 0)
      if (old < oldEnd || old - oldEnd !== current - newEnd) return new Map()
      oldEnd = old + oldCount
      newEnd = current + newCount
      hunks.push({ start: old, end: oldEnd, delta: newEnd - oldEnd })
    } else if (hunks.length && row[0] !== "\\" && row !== "") {
      if (row[0] === "-") old++
      else if (row[0] === "+") {
        if (changed !== undefined) mapped.set(current, changed)
        current++
      }
      else if (row[0] === " ") {
        if (seen.has(old)) mapped.set(current, seen.get(old))
        old++
        current++
      } else return new Map()
    }
  }
  if (!hunks.length || old !== oldEnd || current !== newEnd) return new Map()
  // Rows outside the hunks shift by the net change of the preceding hunk.
  let index = 0
  for (const line of [...seen.keys()].sort((a, b) => a - b)) {
    while (index < hunks.length && hunks[index].start <= line) index++
    const preceding = hunks[index - 1]
    const value = seen.get(line)
    if (!preceding || line >= preceding.end) mapped.set(line + (preceding?.delta ?? 0), value)
  }
  return mapped
}

async function sessionHistory(client, ctx, file) {
  if (!client.session.context) {
    const response = await client.session.messages({
      path: { id: ctx.sessionID },
      query: { directory: ctx.directory },
      signal: ctx.abort,
    })
    return response.data
  }

  // OpenCode 2 can execute several calls from one response concurrently.
  // Only earlier reads in this response can contribute to this query.
  const getContext = () => client.session.context({ sessionID: ctx.sessionID }, { signal: ctx.abort })
  let messages = await getContext()
  const deadline = Date.now() + 1000
  let interval = 10
  while (true) {
    const turn = messages.find(message => message.id === ctx.messageID)
    const index = turn?.content?.findIndex(part => part.id === ctx.callID)
    if (index === undefined || index < 0) return messages
    const earlier = turn.content.slice(0, index)
    const pending = earlier.some(part => part.type === "tool" && part.name === "read"
      && part.state.status === "running" && typeof part.state.input?.path === "string"
      && path.resolve(ctx.directory, part.state.input.path) === file)
    if (!pending || Date.now() >= deadline) {
      return messages.map(message => message === turn ? { ...turn, content: earlier } : message)
    }
    await delay(interval, undefined, { signal: ctx.abort })
    interval = Math.min(interval * 2, 100)
    messages = await getContext()
  }
}

function evidence(messages, sessionID, directory, file, lineCount) {
  const matches = name => typeof name === "string" && path.resolve(directory, name) === file
  const calls = []
  for (const message of messages) {
    for (const part of message.parts ?? message.content ?? []) {
      if (part.type !== "tool") continue
      if (part.sessionID && part.sessionID !== sessionID) continue
      const name = part.tool ?? part.name
      // A read still running at the deadline is uncertain, never confirmed.
      if (part.state.status === "running" && name === "read") {
        calls.push({ name, state: { input: part.state.input }, end: Infinity })
        continue
      }
      if (part.state.status !== "completed") continue
      if (["read", "edit", "write", "apply_patch"].includes(name)) {
        calls.push({ name, state: part.state, end: part.time?.completed ?? part.state.time?.end ?? 0 })
      }
    }
  }
  calls.sort((a, b) => a.end - b.end)
  let seen = new Map()
  for (const { name, state } of calls) {
    const metadata = state.metadata ?? {}
    if (name === "apply_patch" || (name === "edit" && metadata.files)) {
      for (const change of metadata.files ?? []) {
        if (matches(change.movePath)) seen.clear()
        if (!matches(change.filePath ?? change.file)) continue
        if (change.type === "update" || change.status === "modified") seen = afterPatch(seen, change.patch)
        else seen.clear()
      }
    } else if (matches(state.input?.filePath ?? state.input?.path)) {
      if (name === "read") recordRead(state, seen, lineCount)
      if (name === "edit") seen = afterPatch(seen, metadata.filediff?.patch ?? metadata.diff)
      if (name === "write") seen.clear()
    }
  }
  return seen
}

function describe(lines, seen, offset, limit) {
  if (!lines.length) return "Empty file. No lines to read."
  if (offset > lines.length) return "Offset is beyond the last line (" + lines.length + ")."
  const end = Math.min(lines.length, offset + (limit ?? lines.length) - 1)
  const groups = { Confirmed: [], Unread: [], Uncertain: [] }
  let confirmed = 0
  for (let n = offset; n <= end; n++) {
    const value = seen.get(n)
    const status = value === lines[n - 1] ? "Confirmed" : value === null ? "Uncertain" : "Unread"
    if (status === "Confirmed") confirmed++
    const ranges = groups[status]
    const last = ranges.at(-1)
    if (last && last.end === n - 1) last.end = n
    else ranges.push({ start: n, end: n })
  }

  const range = "Lines " + offset + "-" + end + " of " + lines.length
  const output = [range + " | " + confirmed + "/" + (end - offset + 1) + " confirmed"]
  for (const [label, ranges] of Object.entries(groups)) {
    if (!ranges.length) continue
    const text = ranges.slice(0, 12).map(({ start, end }) => start === end ? start : start + "-" + end)
    if (ranges.length > text.length) text.push("+" + (ranges.length - text.length) + " more ranges")
    output.push(label + ": " + text.join(", "))
  }
  const gaps = [...groups.Unread, ...groups.Uncertain].sort((a, b) => a.start - b.start)
  if (gaps.length) {
    const suggestions = gaps.slice(0, 3).map(({ start, end }) =>
      "offset=" + start + " limit=" + Math.min(READ_LIMIT, end - start + 1))
    output.push("Suggested read: " + suggestions.join("; "))
  } else {
    output.push("All requested lines have been read in this session.")
  }
  return output.join("\n")
}

async function snapshot(file, signal) {
  // Avoid opening a pipe or device, which can block even before the first read.
  if (!(await stat(file)).isFile()) return
  const handle = await open(file, "r")
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size > MAX_FILE_BYTES) return
    const data = Buffer.alloc(before.size)
    const { bytesRead } = await handle.read({ buffer: data, position: 0, length: before.size })
    signal?.throwIfAborted()
    const after = await handle.stat()
    if (bytesRead !== before.size || data.includes(0) || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data)
    if (!text) return []
    const lines = text.split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    return lines
  } finally {
    await handle.close()
  }
}

export async function unread(client, { filePath, offset = 1, limit }, ctx) {
  const file = path.resolve(ctx.directory, filePath)
  const root = ctx.worktree && ctx.worktree !== path.parse(ctx.worktree).root ? ctx.worktree : ctx.directory
  const relative = path.relative(root, file)
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    return "Choose a file inside the current worktree."
  }
  await ctx.ask({ permission: "read", patterns: [relative], always: ["*"], metadata: {} })

  let lines
  try {
    if (await realpath(file) !== path.join(await realpath(root), relative)) {
      return "Choose a direct file path inside the current worktree."
    }
    lines = await snapshot(file, ctx.abort)
  } catch {
    return "Could not inspect this file. Check the path and use a UTF-8 text file."
  }
  if (!lines) return "Expected a stable UTF-8 text file of at most 4 MiB."

  try {
    const messages = await sessionHistory(client, ctx, file)
    if (!Array.isArray(messages)) return "Session history unavailable. Read coverage is unknown."
    const seen = evidence(messages, ctx.sessionID, ctx.directory, file, lines.length)
    return describe(lines, seen, offset, limit)
  } catch {
    return "Session history unavailable. Read coverage is unknown."
  }
}
