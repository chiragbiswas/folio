import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

// OpenCode filters the active history before this hook. The provider adapter
// runs afterwards, so these are harness snapshots, not HTTP request bodies.
function capture(directory) {
  const snapshots = new Map()
  const writes = new Map()
  return {
    remember(sessionID, visible) {
      snapshots.set(sessionID, visible)
    },
    async save({ sessionID, callID, tool }) {
      if (tool !== "read" || !snapshots.has(sessionID)) return
      if (!/^ses_[a-zA-Z0-9_-]+$/.test(sessionID)) return
      const file = path.join(directory, sessionID + ".prompts.jsonl")
      const record = JSON.stringify({ before: callID, visible: snapshots.get(sessionID) }) + "\n"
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
  const { remember, save, forget } = capture(directory)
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
      remember(sessionID, visible)
    },
    "tool.execute.before": save,
    async event({ event }) {
      if (event.type === "session.idle") forget(event.properties.sessionID)
      if (event.type === "session.deleted") forget(event.properties.info.id)
    },
  }
}

export async function registerPromptCapture(ctx, directory) {
  if (!directory) return
  const { remember, save } = capture(directory)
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
    remember(sessionID, visible)
  })
  await ctx.tool.hook("execute.before", ({ sessionID, id, tool }) => save({ sessionID, callID: id, tool }))
}
