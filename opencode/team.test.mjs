import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { registerTeam, toolEvents } from "../src/opencode/stream.mjs"
import { teamFiles, teamMap } from "../src/opencode/team.mjs"

function read(sessionID, id, start, end) {
  const rows = Array.from({ length: end - start + 1 }, (_, i) => (start + i) + ": private")
  return {
    sessionID, id, agent: "build", status: "completed", tool: "read", input: { path: "a.py" },
    result: { content: [{ type: "text", text: ["Read file a.py, lines " + start + "-" + end, ...rows].join("\n") }] },
  }
}

test("team events contain only confirmed ranges and project-relative paths", () => {
  const call = read("ses_a", "one", 4, 8)
  call.result.content[0].text = "Read file a.py, lines 4-8\n4: private\n5: private\n[Output truncated]"
  const events = toolEvents(call, "/repo", "Parser")
  assert.deepEqual(events[0].ranges, [[4, 5]])
  assert.doesNotMatch(JSON.stringify(events), /private|\/repo/)
  assert.deepEqual(toolEvents({ ...call, status: "error" }, "/repo"), [])
  assert.deepEqual(toolEvents({ ...call, input: { path: "../a.py" } }, "/repo"), [])
  const edit = {
    ...call, tool: "edit", id: "two",
    result: { metadata: { files: [{ file: "a.py", patch: "@@ -5,2 +5,3 @@\n context\n-old\n+new\n+extra" }] } },
  }
  const changed = toolEvents(edit, "/repo")
  assert.deepEqual(changed[0].ranges, [[6, 7]])
  assert.doesNotMatch(JSON.stringify(changed), /context|old|new|extra/)
})

test("only distinct sessions create overlap, even when the strip is compressed", () => {
  const a = toolEvents(read("ses_a", "one", 1, 5), "/repo")
  const b = toolEvents(read("ses_b", "one", 6, 10), "/repo")
  const more = toolEvents(read("ses_a", "two", 3, 8), "/repo")
  const view = events => teamMap(teamFiles(events)[0], 1)
  assert.deepEqual(view([...a, ...a, ...b]).overlap, [])
  assert.deepEqual(view([...a, ...b, ...more]).overlap, [[6, 8]])
  const edit = { ...a[0], kind: "edit", call: "three", ranges: [[7, 7]] }
  const edited = view([...a, ...b, ...more, edit])
  assert.deepEqual(edited.combined, [3])
  assert.deepEqual(edited.overlap, [])
})

test("Redis Streams replay across independent publishers and recover a trimmed cursor", {
  skip: !process.env.FOLIO_REDIS_SOCKET,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "folio-stream-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function plugin(directory, label) {
    let publish, events
    const close = await registerTeam({
      location: { project: { directory } },
      rpc: { register: (_, handlers) => { events = handlers.events } },
      tool: { hook: (_, fn) => { publish = fn } },
    }, process.env.FOLIO_REDIS_SOCKET, label)
    t.after(close)
    return { publish, events }
  }
  const a = await plugin(root, "Parser")
  const b = await plugin(root, "Reviewer")
  const other = await plugin(path.join(root, "other"), "Other")
  await a.publish(read("ses_a", "one", 1, 5))
  const first = await b.events({})
  assert.equal(first.events.length, 1)
  assert.equal(first.events[0].agent, "Parser")
  assert.equal((await other.events({})).events.length, 0)
  await b.publish(read("ses_b", "one", 3, 7))
  const next = await a.events({ cursor: first.cursor })
  assert.equal(next.events.length, 1)
  assert.equal(next.events[0].agent, "Reviewer")
  assert.equal((await b.events({ cursor: next.cursor })).events.length, 0)
  const replay = await a.events({ cursor: "1-0" })
  assert.equal(replay.reset, true)
  assert.deepEqual(teamMap(teamFiles(replay.events)[0], 20).overlap, [[3, 5]])
})
