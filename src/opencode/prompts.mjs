import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

// OpenCode filters the active history before this hook. The provider adapter
// runs afterwards, so these are harness snapshots, not HTTP request bodies.
function capture(directory) {
  const snapshots = new Map()
  const writes = new Map()
  return {
    async remember(sessionID, visible) {
      snapshots.set(sessionID, visible)
      await this.write(sessionID, { request: true, visible })
    },
    async save({ sessionID, callID, tool }) {
      if (tool !== "read" || !snapshots.has(sessionID)) return
      await this.write(sessionID, { before: callID, visible: snapshots.get(sessionID) })
    },
    async write(sessionID, entry) {
      if (!/^ses_[a-zA-Z0-9_-]+$/.test(sessionID)) return
      const file = path.join(directory, sessionID + ".prompts.jsonl")
      const record = JSON.stringify(entry) + "\n"
      const previous = writes.get(sessionID) ?? Promise.resolve()
      const write = previous.then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await appendFile(file, record, { mode: 0o600 })
      }).catch(() => {
        console.warn("Folio could not write the prompt snapshot.")
      })
      writes.set(sessionID, write)
      await write
      if (writes.get(sessionID) === write) writes.delete(sessionID)
    },
    forget(sessionID) {
      snapshots.delete(sessionID)
    },
  }
}

export function promptHooks(directory) {
  if (!directory) return {}
  const log = capture(directory)
  return {
    async "experimental.chat.messages.transform"(_, { messages }) {
      const sessionID = messages.at(-1)?.info.sessionID
      if (!sessionID) return
      const visible = []
      for (const message of messages) {
        for (const part of message.parts) {
          if (part.type !== "tool" || part.tool !== "read" || part.state.status !== "completed") continue
          if (!part.state.time?.compacted && part.state.output?.includes("<content>\n")) {
            visible.push(part.callID)
          }
        }
      }
      await log.remember(sessionID, visible)
    },
    "tool.execute.before": call => log.save(call),
    async event({ event }) {
      if (event.type === "session.idle") log.forget(event.properties.sessionID)
      if (event.type === "session.deleted") log.forget(event.properties.info.id)
    },
  }
}

// Work on one outgoing prompt at a time. A compacted or missing original
// cannot justify omitting a line from a later result.
function shortenPage(text, files) {
  const rows = text.split("\n")
  const header = /^Read file (.+), lines (\d+)-(\d+)$/.exec(rows[0])
  if (!header) return text
  const [, file, first, last] = header
  const start = Number(first)
  const length = Number(last) - start + 1
  if (length < 1 || length >= rows.length) return text
  const page = rows.slice(1, length + 1)
  if (!page.every((row, i) => row.startsWith((start + i) + ": "))) return text

  const seen = files.get(file) ?? new Map()
  files.set(file, seen)
  const output = [rows[0]]
  let repeated = null
  for (let i = 0; i <= length; i++) {
    const line = start + i
    const row = page[i]
    if (i < length && seen.get(line) === row) {
      repeated ??= line
      continue
    }
    if (repeated !== null) {
      const range = repeated === line - 1 ? repeated : repeated + "-" + (line - 1)
      output.push(range + ": see earlier read")
      repeated = null
    }
    if (i < length) {
      output.push(row)
      seen.set(line, row)
    }
  }
  return output.concat(rows.slice(length + 1)).join("\n")
}

export function deduplicateReads(messages) {
  const files = new Map()
  return messages.map(message => {
    if (message.role !== "tool") return message
    const content = message.content.map(part => {
      if (part.type !== "tool-result" || part.running) return part
      if (["edit", "write", "apply_patch", "shell", "execute"].includes(part.name)) files.clear()
      if (part.name !== "read") return part
      const { type, value } = part.result
      if (type === "text" && typeof value === "string") {
        return { ...part, result: { ...part.result, value: shortenPage(value, files) } }
      }
      if (type === "content") {
        const blocks = value.map(block => block.type === "text"
          ? { ...block, text: shortenPage(block.text, files) } : block)
        return { ...part, result: { ...part.result, value: blocks } }
      }
      return part
    })
    return { ...message, content }
  })
}

export async function registerPromptHooks(ctx, directory, dedup = false) {
  if (dedup) {
    await ctx.session.hook("context", event => {
      event.messages = deduplicateReads(event.messages)
    })
    return
  }
  if (!directory) return
  const log = capture(directory)
  await ctx.session.hook("context", ({ sessionID, messages }) => {
    const visible = []
    for (const message of messages) {
      for (const part of message.content) {
        if (part.type !== "tool-result" || part.name !== "read" || part.running) continue
        const { type, value } = part.result
        if ((type === "text" && value?.startsWith?.("Read file ")) ||
            (type === "content" && value.some(block => block.text?.startsWith("Read file ")))) {
          visible.push(part.id)
        }
      }
    }
    return log.remember(sessionID, visible)
  })
  await ctx.tool.hook("execute.before", ({ sessionID, id, tool }) => log.save({ sessionID, callID: id, tool }))
}
