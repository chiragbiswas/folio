import { createHash } from "node:crypto"
import path from "node:path"
import { projectPath } from "./live.mjs"
import { readPage } from "./pages.mjs"
import { streamLimit } from "./team.mjs"

const batchSize = 256
const safeLabel = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value)

// Only changed positions cross the socket. Never publish diff bodies or tool inputs.
function changes(patch) {
  const ranges = []
  let line
  if (typeof patch !== "string") return ranges
  for (const row of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (header) {
      line = Number(header[1])
      if (header[2] === "0") line++
    } else if (line !== undefined && row.startsWith(" ")) {
      line++
    } else if (line !== undefined && row.startsWith("+")) {
      if (ranges.at(-1)?.[1] === line - 1) ranges.at(-1)[1] = line
      else ranges.push([line, line])
      line++
    }
  }
  return ranges
}

export function toolEvents(call, root, label) {
  if (call.status !== "completed" || !safeLabel(call.sessionID) || !safeLabel(call.id)) return []
  const agent = safeLabel(label) ? label : safeLabel(call.agent) ? call.agent : "agent"
  const common = { session: call.sessionID, agent, call: call.id }
  const file = projectPath(call.input?.path ?? call.input?.filePath, root)
  if (call.tool === "read") {
    const content = call.result?.content
    const text = typeof content === "string" ? content : content?.find(part => part.type === "text")?.text
    const result = readPage(text)
    if (!file || !result?.page.length || projectPath(result.file, root) !== file) return []
    return [{ ...common, file, kind: "read", ranges: [[result.start, result.start + result.page.length - 1]] }]
  }
  if (!["edit", "apply_patch", "write"].includes(call.tool)) return []
  const metadata = call.result?.metadata
  const files = metadata?.files ?? [{ file, patch: metadata?.filediff?.patch ?? metadata?.diff }]
  if (!Array.isArray(files)) return []
  return files.flatMap(change => {
    const target = projectPath(change.file ?? change.filePath, root)
    if (!target) return []
    const ranges = call.tool === "write" ? [] : changes(change.patch)
    return [{ ...common, file: target, kind: "edit", ranges }]
  })
}

// Redis stream IDs are the cursor. A missing cursor means the server restarted
// or trimmed the stream. Rebuild from retained events in either case.
export async function readStream(client, key, cursor) {
  const reset = !cursor || !(await client.xRange(key, cursor, cursor, { COUNT: 1 })).length
  const entries = await client.xRange(key, reset ? "-" : "(" + cursor, "+", { COUNT: batchSize })
  const events = []
  for (const { id, message } of entries) {
    try {
      const value = JSON.parse(message.event)
      if (!safeLabel(value.session) || !safeLabel(value.call) || !safeLabel(value.agent)) continue
      if (!projectPath(value.file) || !["read", "edit"].includes(value.kind)) continue
      if (!Array.isArray(value.ranges) || !value.ranges.every(range =>
        Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger) &&
        range[0] > 0 && range[0] <= range[1])) continue
      events.push({ id, session: value.session, agent: value.agent, call: value.call,
        file: projectPath(value.file), kind: value.kind, ranges: value.ranges })
    } catch {
      // A corrupt record must not prevent subsequent events from being replayed.
    }
  }
  return { reset, cursor: entries.at(-1)?.id ?? (reset ? "" : cursor), events, more: entries.length === batchSize }
}

export async function registerTeam(ctx, socket, label) {
  if (!socket || !ctx.rpc) return
  const root = ctx.location.project.directory
  if (!path.isAbsolute(socket)) return
  const key = "folio:team:" + createHash("sha256").update(path.resolve(root)).digest("hex")
  let client
  let connecting
  async function connection() {
    if (client?.isReady) return client
    if (!connecting) {
      connecting = (async () => {
        const { createClient } = await import("@redis/client")
        const next = createClient({
          socket: { path: socket, connectTimeout: 600, reconnectStrategy: false },
          disableOfflineQueue: true,
        })
        next.on("error", () => {})
        await next.connect()
        client = next
        return next
      })().finally(() => { connecting = undefined })
    }
    return connecting
  }
  await ctx.rpc.register({
    id: "folio-team",
    methods: {
      events: {
        input: { type: "object", properties: { cursor: { type: "string" } }, additionalProperties: false },
        output: { type: "object", properties: {
          reset: { type: "boolean" }, cursor: { type: "string" }, more: { type: "boolean" },
          events: { type: "array", items: { type: "object", additionalProperties: true } },
        } },
      },
    },
    events: {},
  }, {
    async events({ cursor }) {
      if (cursor && !/^\d+-\d+$/.test(cursor)) throw new Error("Invalid stream cursor")
      return readStream(await connection(), key, cursor)
    },
  })
  await ctx.tool.hook("execute.after", async call => {
    const events = toolEvents(call, root, label)
    if (!events.length) return
    try {
      const redis = await connection()
      for (const event of events) {
        await redis.xAdd(key, "*", { event: JSON.stringify(event) }, {
          TRIM: { strategy: "MAXLEN", threshold: streamLimit },
        })
      }
    } catch {
      // A disconnected observer must never fail the agent's tool call.
      console.warn("Folio could not publish to the local Redis stream.")
    }
  })
  return () => { if (client?.isOpen) client.destroy() }
}
