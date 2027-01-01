import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import Folio from "../.opencode/plugins/folio.js"
import { deduplicateReads, promptHooks, registerPromptHooks } from "../src/opencode/prompts.mjs"
import { heatmap, sessionReads, promptRanges } from "../src/opencode/live.mjs"

const filePath = "sample.txt"
const rows = Array.from({ length: 16 }, (_, i) => "line " + (i + 1))

function resultMessage(name, value) {
  return { role: "tool", content: [{ type: "tool-result", name, result: { type: "text", value } }] }
}

test("the live heatmap uses actual rows, ignores outside paths and resets repeats after writes", () => {
  const call = (name, text, path = "a") => ({
    type: "tool", name, state: { status: "completed", input: { path }, content: [{ type: "text", text }] },
  })
  const content = [
    call("read", "Read file a, lines 1-2\n1: secret\n2: two"),
    call("read", "Read file a, lines 2-5\n2: two\n3: three"),
    call("read", "Read file ../other, lines 1-1\n1: private", "../other"),
  ]
  const view = () => sessionReads([{ type: "assistant", content }], "/repo")
  const { files, missing } = view()
  assert.equal(missing, 1)
  assert.equal(files.length, 1)
  assert.equal(files[0].reads[1].cut, true)
  assert.deepEqual(heatmap(files[0].rows, 3), [1, 2, 1])
  assert.deepEqual(heatmap(files[0].rows, 1), [2])
  assert.doesNotMatch(JSON.stringify(files), /secret|private/)
  content.push(call("write", ""), content[0])
  assert.deepEqual(heatmap(view().files[0].rows, 3), [1, 1, 1])
})

test("prompt evidence follows the outgoing tool blocks and survives line shifts", async () => {
  let handlers, hook
  await registerPromptHooks({
    location: { project: { id: "repo" } },
    rpc: { register: (_, methods) => { handlers = methods } },
    session: {
      get: async () => ({ projectID: "repo" }),
      hook: (_, fn) => { hook = fn },
    },
  }, undefined, true)
  const sessionID = "ses_a"
  const read = (id, text) => {
    const message = resultMessage("read", text)
    message.content[0].id = id
    return message
  }
  const a = read("a", "Read file sample.txt, lines 1-2\n1: private\n2: two")
  const b = read("b", "Read file sample.txt, lines 2-3\n2: two\n3: three")
  const event = { sessionID, messages: [a, b] }
  hook(event)
  const snapshot = await handlers.prompt({ sessionID })
  assert.deepEqual(snapshot.reads, [["a", [[1, 2]]], ["b", [[3, 3]]]])
  assert.doesNotMatch(JSON.stringify(snapshot), /private|sample.txt/)
  assert.equal((await handlers.prompt({ sessionID: "ses_b" })).available, false)
  const content = [a, b].map(({ content: [part] }) => ({
    id: part.id, name: "read", type: "tool",
    state: { status: "completed", input: { path: filePath }, content: [{type: "text", text: part.result.value}] },
  }))
  const view = data => sessionReads([{ type: "assistant", content }], "/repo", data).files[0]
  assert.deepEqual(promptRanges(view(snapshot)), [{start: 1, end: 3, status: 2}])
  hook({ sessionID, messages: [b] })
  const compacted = await handlers.prompt({ sessionID })
  assert.deepEqual(heatmap(view(compacted).prompt, 3), [1, 2, 2])
  content.push({
    name: "edit", type: "tool",
    state: { status: "completed", input: { path: filePath }, metadata: {
      files: [{file: filePath, status: "modified", patch: "@@ -2,1 +2,2 @@\n-two\n+new\n+inserted"}],
    } },
  })
  assert.deepEqual(heatmap(view(compacted).prompt, 4), [1, 3, 3, 2])
  assert.deepEqual(heatmap(view().prompt, 4), [0, 3, 3, 0])
})

test("the TUI dedup switch changes future requests only for its own session", async () => {
  let toggle, hook
  await registerPromptHooks({
    location: { project: { id: "project" } },
    rpc: { register: (_, handlers) => { toggle = handlers.dedup } },
    session: {
      get: async ({ sessionID }) => ({ projectID: sessionID === "ses_other" ? "outside" : "project" }),
      hook: (_, fn) => { hook = fn },
    },
  })
  const messages = [resultMessage("read", "Read file a, lines 1-1\n1: one")]
  messages.push(messages[0])
  const request = sessionID => {
    const event = { sessionID, messages }
    hook(event)
    return event.messages[1].content[0].result.value
  }
  assert.equal(await toggle({ sessionID: "ses_a" }), false)
  await toggle({ sessionID: "ses_a", enabled: true })
  assert.match(request("ses_a"), /see earlier read/)
  assert.match(request("ses_b"), /1: one/)
  await assert.rejects(toggle({ sessionID: "ses_other", enabled: true }))
  await toggle({ sessionID: "ses_a", enabled: false })
  assert.match(request("ses_a"), /1: one/)
})

test("prompt deduplication is opt-in and preserves original results", async () => {
  const first = resultMessage("read", "Read file a, lines 1-2\n1: one\n2: two")
  const second = resultMessage("read", "Read file a, lines 2-3\n2: two\n3: three")
  let hook
  const ctx = { session: { hook: (name, fn) => { hook = fn } } }
  await registerPromptHooks(ctx)
  assert.equal(hook, undefined)
  await registerPromptHooks(ctx, undefined, true)
  const event = { messages: [first, second] }
  hook(event)
  assert.deepEqual(event.messages[0], first)
  assert.equal(event.messages[1].content[0].result.value,
    "Read file a, lines 2-3\n2: see earlier read\n3: three")
  assert.match(second.content[0].result.value, /2: two/)
  assert.deepEqual(deduplicateReads([second]), [second])
})

test("deduplication respects file identity, edits, and incomplete output", () => {
  const first = resultMessage("read", "Read file a, lines 1-2\n1: one\n2: two")
  const changed = resultMessage("read", "Read file a, lines 1-2\n1: new\n2: two")
  const other = resultMessage("read", "Read file b, lines 1-2\n1: one\n2: two")
  const partial = resultMessage("read", "Read file a, lines 1-2\n1: one")
  const history = [first, other, partial, changed, resultMessage("edit", "edited"), first]
  const filtered = deduplicateReads(history)
  assert.deepEqual(filtered.slice(0, 3), history.slice(0, 3))
  assert.match(filtered[3].content[0].result.value, /1: new\n2: see earlier read/)
  assert.deepEqual(filtered[5], first)
})

test("OpenCode 2 registers folio_unread and checks the current tool content", async t => {
  const { file, ctx } = await fixture(t)
  const sessionID = "ses_test"
  const messages = [{ type: "assistant", content: [{
    type: "tool", name: "read", id: "call_1",
    state: {
      status: "completed", input: { path: filePath, limit: 2 },
      content: [{ type: "text", text: "Read file sample.txt, lines 1-2\n1: line 1\n2: line 2\n[Output truncated. Continue reading with offset: 3]" }],
    },
  }] }]
  let registered
  let checked = false
  await Folio.setup({
    location: { directory: ctx.directory, project: { directory: ctx.directory } },
    tool: { transform: fn => fn({ add: def => { registered = def } }) },
    permission: { assert: request => {
      assert.equal(request.action, "read")
      assert.deepEqual(request.resources, [filePath])
      checked = true
    } },
    session: { context: async input => {
      assert.equal(input.sessionID, sessionID)
      return messages
    } },
  })
  assert.equal(registered.name, "folio_unread")
  const result = await registered.execute({ filePath: file }, { sessionID, id: "call_2", messageID: "msg_test" })
  assert.equal(checked, true)
  assert.match(result.content, /Confirmed: 1-2\nUnread: 3-16/)
})

test("a parallel query waits for an earlier read and excludes later calls", async t => {
  const { ctx } = await fixture(t)
  const read = {
    type: "tool", name: "read", id: "call_1",
    state: { status: "running", input: { path: filePath, limit: 6 } },
  }
  const turn = { id: "msg_test", type: "assistant", content: [
    read,
    { type: "tool", name: "folio_unread", id: "call_2", state: { status: "running" } },
    { type: "tool", name: "read", id: "call_3", state: {
      status: "completed", input: { path: filePath, offset: 7, limit: 1 },
      content: [{ type: "text", text: "Read file sample.txt, lines 7-7\n7: line 7" }],
    } },
  ] }
  let calls = 0
  let registered
  await Folio.setup({
    location: { directory: ctx.directory, project: { directory: ctx.directory } },
    tool: { transform: fn => fn({ add: def => { registered = def } }) },
    permission: { assert: async () => {} },
    session: { context: async () => {
      if (++calls === 2) {
        const page = rows.slice(0, 6).map((value, i) => (i + 1) + ": " + value)
        read.state.status = "completed"
        read.state.content = [{ type: "text", text: "Read file sample.txt, lines 1-6\n" + page.join("\n") }]
      }
      return [turn]
    } },
  })
  const result = await registered.execute({ filePath }, { sessionID: "ses_test", id: "call_2", messageID: turn.id })
  assert.match(result.content, /Confirmed: 1-6\nUnread: 7-16/)
})

test("prompt capture stores only IDs and excludes compacted results", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "folio-prompts-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  assert.deepEqual(promptHooks(), {})
  const hooks = promptHooks(directory)
  const sessionID = "ses_test"
  const read = (callID, time) => ({
    type: "tool", tool: "read", callID,
    state: { status: "completed", time, output: "<content>\n1: confidential\n</content>" },
  })
  const messages = [{ info: { sessionID }, parts: [
    { type: "text", text: "private conversation" },
    read("call_1", { compacted: 1 }), read("call_2", {}),
  ] }]
  await hooks["experimental.chat.messages.transform"]({}, { messages })
  await hooks["tool.execute.before"]({ sessionID: "ses_other", callID: "call_3", tool: "read" })
  await hooks["tool.execute.before"]({ sessionID, callID: "call_4", tool: "read" })
  const data = await readFile(path.join(directory, "ses_test.prompts.jsonl"), "utf8")
  assert.deepEqual(data.trim().split("\n").map(JSON.parse), [
    { request: true, visible: ["call_2"] },
    { before: "call_4", visible: ["call_2"] },
  ])
})

async function fixture(t, lines = rows) {
  const directory = await mkdtemp(path.join(tmpdir(), "folio-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, filePath)
  await writeFile(file, lines.join("\n") + "\n")
  const parts = []
  const ctx = {
    directory, worktree: directory, sessionID: "session",
    async ask(request) {
      assert.equal(request.permission, "read")
      assert.deepEqual(request.patterns, [filePath])
    },
  }
  const client = {
    session: {
      async messages({ path, query }) {
        assert.equal(path.id, ctx.sessionID)
        assert.equal(query.directory, directory)
        return { data: [{ parts }] }
      },
    },
  }
  const { tool: { folio_unread } } = await Folio.server({ client })
  const check = (options = {}) => folio_unread.execute({ filePath, ...options }, ctx)
  function call(tool, input, output, metadata = {}) {
    const state = { status: "completed", input, output, metadata, time: { end: parts.length + 1 } }
    const part = { type: "tool", tool, sessionID: ctx.sessionID, state }
    parts.push(part)
    return part
  }
  function read(start, count, content = lines) {
    const result = content.slice(start - 1, start - 1 + count)
    const numbered = result.map((text, i) => (start + i) + ": " + text).join("\n")
    const footer = start + count <= content.length ? "(Showing lines 1-6 of 16.)" : "(End of file - total 16 lines)"
    return call("read", { filePath: file, offset: start }, "<content>\n" + numbered + "\n\n" + footer + "\n</content>")
  }
  return { check, call, read, file, ctx, client }
}

test("only returned rows count, even with a full-file request and a misleading preview", async t => {
  const { read, check } = await fixture(t)
  read(1, 6).state.metadata = { display: { text: rows.join("\n"), lineEnd: 16 } }
  assert.match(await check(), /Unread: 7-16/)
  read(4, 9)
  assert.equal(await check(), [
    "Lines 1-16 of 16 | 12/16 confirmed",
    "Confirmed: 1-12",
    "Unread: 13-16",
    "Suggested read: offset=13 limit=4",
  ].join("\n"))
  assert.match(await check({ offset: 10, limit: 4 }), /Confirmed: 10-12\nUnread: 13\nSuggested read: offset=13 limit=1/)
})

test("an edit invalidates the replaced row and preserves shifted context", async t => {
  const { read, check, call, file } = await fixture(t)
  read(1, 12)
  const changed = [...rows]
  changed.splice(3, 1, "new", "inserted")
  await writeFile(file, changed.join("\n"))
  const patch = "@@ -3,3 +3,4 @@\n line 3\n-line 4\n+new\n+inserted\n line 5\n"
  call("edit", { filePath }, "", { filediff: { patch } })
  assert.match(await check(), /Confirmed: 1-3, 6-13\nUnread: 4-5, 14-17/)
  read(4, 2, changed)
  assert.match(await check({ limit: 13 }), /13\/13 confirmed/)
})

test("reverting a patch does not restore coverage of an older version", async t => {
  const { read, check, call } = await fixture(t)
  read(1, 16)
  for (const [old, replacement] of [["line 7", "changed"], ["changed", "line 7"]]) {
    const patch = "@@ -7 +7 @@\n-" + old + "\n+" + replacement + "\n"
    call("apply_patch", {}, "", { files: [{ filePath, type: "update", patch }] })
  }
  assert.match(await check(), /Unread: 7\n/)
  call("write", { filePath }, "success")
  assert.match(await check(), /0\/16 confirmed/)
})

test("missing, interrupted and partial results are marked uncertain", async t => {
  const { check, call } = await fixture(t)
  call("read", { filePath, limit: 2 }, "")
  call("read", { filePath, offset: 3, limit: 3 }, "<content>\n3: line 3\n4: line... (line truncated to 2000 chars)")
  assert.match(await check(), /Confirmed: 3\nUnread: 6-16\nUncertain: 1-2, 4-5/)
})

test("session isolation, failed calls, and file changes outside OpenCode", async t => {
  const { read, check, file } = await fixture(t)
  read(1, 16).sessionID = "different"
  read(1, 16).state.status = "error"
  assert.match(await check(), /0\/16 confirmed/)
  read(1, 16)
  await writeFile(file, rows.join("\n").replace("line 2\n", "sensitive\n"))
  const output = await check()
  assert.match(output, /Unread: 2\n/)
  assert.doesNotMatch(output, /sensitive|line 1|sample\.txt/)
})

test("respect read permissions and reject paths outside the worktree", async t => {
  const { check, ctx, file } = await fixture(t)
  assert.match(await check({ filePath: "../outside" }), /inside the current worktree/)
  ctx.ask = async () => { throw new Error("denied") }
  await assert.rejects(check(), /denied/)
  ctx.ask = async () => {}
  await symlink(path.dirname(ctx.directory), path.join(ctx.directory, "link"))
  assert.match(await check({ filePath: "link/" + path.basename(ctx.directory) + "/" + filePath }), /direct file path/)
  await writeFile(file, Buffer.from([0, 1, 2]))
  assert.match(await check(), /UTF-8/)
})

test("a failed history lookup never reports the whole file as unread", async t => {
  const { check, client } = await fixture(t)
  client.session.messages = async () => { throw new Error("private data") }
  assert.equal(await check(), "Session history unavailable. Read coverage is unknown.")
})
