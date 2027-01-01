/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { heatmap, promptRanges, promptStates, sessionReads } from "../../../src/opencode/live.mjs"
import { streamLimit, teamFiles, teamMap } from "../../../src/opencode/team.mjs"

const teal = "#69c7bb"
const pink = "#ef8ea6"
const amber = "#f1bf79"
const muted = "#9da5b2"
const promptColors = [muted, pink, teal, amber]
const agentColors = ["#94b2fa", "#c0dd94", "#c39eea", "#f3ad85"]

function Blocks(props) {
  const blocks = createMemo(() => {
    const runs = []
    for (const count of props.cells) {
      const color = props.color(count)
      if (runs.at(-1)?.color !== color) runs.push({ color, text: "" })
      runs.at(-1).text += count ? "█" : "·"
    }
    return runs
  })
  return <box flexDirection="row">{blocks().map(run =>
    <text fg={run.color}>{run.text}</text>
  )}</box>
}

function Strip(props) {
  return <Blocks cells={heatmap(props.rows, props.width)}
    color={count => props.prompt ? promptColors[count] : count > 1 ? pink : count ? teal : muted} />
}

function TeamPanel(props) {
  const { ui, keymap } = props.ctx
  const [events, setEvents] = createSignal([])
  const [error, setError] = createSignal(false)
  const [index, select] = createSignal(0)
  const [page, scroll] = createSignal(0)
  const files = createMemo(() => teamFiles(events()))
  const file = () => files()[Math.min(index(), files().length - 1)]
  const width = () => Math.max(12, Math.min(props.width - 25, 100))
  const map = createMemo(() => file() && teamMap(file(), width()))
  const limit = () => Math.max(1, props.ctx.renderer.height - 16)
  let cursor = ""
  let disposed = false
  let timer
  async function refresh() {
    let delay = 500
    try {
      const { output } = await props.rpc("events", cursor ? { cursor } : {}, "folio-team")
      if (disposed) return
      if (output.reset || output.events.length) {
        const previous = output.reset ? [] : events()
        setEvents([...previous, ...output.events].slice(-streamLimit))
      }
      cursor = output.cursor
      setError(false)
      if (output.more) delay = 0
    } catch {
      setError(true)
      delay = 2000
    }
    if (!disposed) timer = setTimeout(refresh, delay)
  }
  void refresh()
  onCleanup(() => {
    disposed = true
    clearTimeout(timer)
  })
  function move(delta) {
    select(Math.max(0, Math.min(index() + delta, files().length - 1)))
    scroll(0)
  }
  function row(label, cells, color) {
    return <box flexDirection="row">
      <text fg={muted}>{label.slice(0, 18).padEnd(20)}</text>
      <Blocks cells={cells} color={color} />
    </box>
  }
  keymap.layer(() => ({
    mode: "global", priority: 100, enabled: () => props.focused && ui.panel.current()?.name === "team",
    commands: [
      { bind: "up", run: () => move(-1) },
      { bind: "down", run: () => move(1) },
      { bind: "pageup", run: () => scroll(Math.max(0, page() - limit())) },
      { bind: "pagedown", run: () => scroll(Math.min(page() + limit(), Math.max(0, map()?.agents.length - limit()))) },
      { bind: "escape", run: props.close },
      { bind: "a", run: props.open },
    ],
  }))
  return <box padding={2} flexDirection="column" gap={1}>
    <text>Folio  /  Team reads    ·    Redis Streams</text>
    <text fg={muted}>↑↓ file   PgUp/PgDn agents   a session   Esc close</text>
    {error() && <text fg={amber}>Stream unavailable · check FOLIO_REDIS_SOCKET and Redis</text>}
    {file() ? <>
      <text>{Math.min(index() + 1, files().length)}/{files().length}  {file().file}  ·  {map().agents.length} {map().agents.length === 1 ? "session" : "sessions"}</text>
      <box flexDirection="column">
        {row("Combined", map().combined, count => [muted, teal, pink, amber][count])}
        {map().agents.slice(page(), page() + limit()).map((member, i) =>
          row(member.agent.slice(0, 12) + " " + member.session.slice(-4), member.cells,
            hit => hit ? agentColors[(i + page()) % agentColors.length] : muted)
        )}
      </box>
      <box flexDirection="row">
        <text fg={muted}>{file().last ? "1–" + file().last : "Range unknown"}   </text>
        <text fg={teal}>■ One session   </text>
        <text fg={pink}>■ Shared reads   </text>
        <text fg={amber}>■ Edited   </text>
        <text fg={muted}>· No read</text>
      </box>
      <text fg={pink}>Shared lines  {map().overlap.map(([a, b]) => a === b ? a : a + "–" + b).join(", ") || "—"}</text>
    </> : <text fg={muted}>Waiting for repository reads</text>}
  </box>
}

export default Plugin.define({
  id: "folio-tui",
  setup(ctx) {
    const { ui, data, keymap } = ctx
    const [status, setStatus] = createSignal({})
    const [selected, select] = createSignal(0)
    const [offset, scroll] = createSignal(0)
    const [pending, busy] = createSignal(false)
    const [prompt, setPrompt] = createSignal(false)
    const active = () => ui.panel.current()?.name === "reads"
    const view = (id, snapshot) => sessionReads(data.session.message.list(id), ctx.location?.directory, snapshot)

    function rpc(method, input, rpcID = "folio") {
      return ctx.client.rpc.call({
        rpcID, method, input,
        location: ctx.location && { directory: ctx.location.directory },
      })
    }

    function openTeam() {
      ui.panel.open("team", { presentation: "fullscreen" })
    }

    async function setting(sessionID, enabled) {
      if (pending()) return
      busy(true)
      try {
        const { output } = await rpc("dedup", enabled === undefined ? { sessionID } : { sessionID, enabled })
        setStatus({ sessionID, enabled: output })
      } catch {
        setStatus({ sessionID, error: true })
      } finally {
        busy(false)
      }
    }

    function open() {
      const route = ui.router.current()
      if (route.type !== "session") return
      select(0)
      scroll(0)
      setPrompt(false)
      ui.panel.open("reads", { presentation: "fullscreen" })
      void setting(route.sessionID)
    }

    function Sidebar(props) {
      const history = createMemo(() => view(props.sessionID))
      const file = () => history().files[0]
      return <box flexDirection="column" paddingTop={1}>
        <text>Folio  /folio</text>
        {file() ? <>
          <text fg={muted}>{file().file.split("/").pop()}</text>
          <Strip rows={file().rows} width={24} />
        </> : <text fg={muted}>Waiting for reads</text>}
      </box>
    }

    function Panel(props) {
      const [snapshot, setSnapshot] = createSignal()
      let disposed = false
      let loading = false
      async function refresh() {
        if (loading || !prompt() || !active()) return
        const sessionID = props.sessionID
        loading = true
        try {
          const { output } = await rpc("prompt", { sessionID })
          if (!disposed && sessionID === props.sessionID) setSnapshot(output)
        } catch {
          if (!disposed) setSnapshot({ available: false })
        } finally {
          loading = false
        }
      }
      const timer = setInterval(() => {
        if (prompt() && data.session.status(props.sessionID) === "running") void refresh()
      }, 1000)
      const stop = data.on("session.idle", event => {
        if (event.data.sessionID === props.sessionID) void refresh()
      })
      onCleanup(() => {
        disposed = true
        clearInterval(timer)
        stop()
      })
      const history = createMemo(() => view(props.sessionID, snapshot()))
      const files = () => history().files
      const index = () => Math.min(selected(), files().length - 1)
      const file = () => files()[index()]
      const mode = () => status().sessionID === props.sessionID ? status() : {}
      const width = () => Math.max(12, Math.min(props.width - 8, 100))
      const limit = () => Math.max(1, ctx.renderer.height - 15)
      const rows = createMemo(() => !file() ? [] : prompt() ? promptRanges(file()) : file().reads)
      const first = () => Math.min(offset(), Math.max(0, rows().length - limit()))
      function move(delta) {
        select(Math.max(0, Math.min(index() + delta, files().length - 1)))
        scroll(0)
      }
      const controls = [
        ["up", () => move(-1)], ["down", () => move(1)],
        ["pageup", () => scroll(Math.max(0, first() - limit()))],
        ["pagedown", () => scroll(first() + limit())],
        ["escape", () => props.close()],
        ["a", openTeam],
        ["tab", () => {
          setPrompt(!prompt())
          scroll(0)
          void refresh()
        }],
        ["d", () => {
          if (typeof mode().enabled === "boolean") void setting(props.sessionID, !mode().enabled)
          else void setting(props.sessionID)
        }],
      ]
      keymap.layer(() => ({
        mode: "global", priority: 100, enabled: () => props.focused && active(),
        commands: controls.map(([bind, run]) => ({ bind, run })),
      }))
      return <box flexDirection="column" padding={2} gap={1}>
        <text>Folio  /  {prompt() ? "Prompt" : "Session reads"}   ·   Tab {prompt() ? "Session" : "Prompt"}   ·   a Team</text>
        <box flexDirection="row">
          <text fg={muted}>Deduplication  </text>
          <text fg={mode().enabled ? teal : amber}>
            {pending() ? "Checking…" : mode().error ? "Unavailable" : mode().enabled ? "On" : "Off"}
          </text>
          <text fg={muted}>  ·  {mode().error ? "d retry" : "d toggle for this session"}  ·  Esc close</text>
        </box>
        {history().missing > 0 &&
          <text fg={amber}>{history().missing} read results without usable rows</text>
        }
        {file() ? <>
          <box flexDirection="column">
            <text>↑↓  {index() + 1}/{files().length}  {file().file}</text>
            <Strip rows={prompt() ? file().prompt : file().rows} width={width()} prompt={prompt()} />
            {prompt() ? <box flexDirection="row">
              <text fg={muted}>{file().promptLast ? "1–" + file().promptLast : "—"}  </text>
              <text fg={teal}>■ In prompt  </text>
              <text fg={pink}>■ Read earlier  </text>
              <text fg={amber}>■ Changed  </text>
              <text fg={muted}>· Unknown</text>
            </box> : <box flexDirection="row">
              <text fg={muted}>1–{file().last}  </text>
              <text fg={teal}>■ Read  </text>
              <text fg={pink}>■ Reread  </text>
              <text fg={muted}>· No evidence</text>
            </box>}
          </box>
          <box flexDirection="column">
            <text fg={muted}>{prompt() ? "Latest prepared request" : "Tool results"}  ·  PgUp/PgDn</text>
            {prompt() && !snapshot()?.available ? <text fg={amber}>Prompt evidence unavailable</text> :
              rows().slice(first(), first() + limit()).map((read, i) => prompt() ?
              <text fg={promptColors[read.status]}>
                Lines {read.start}–{read.end}  ·  {promptStates[read.status]}
              </text> :
              <text fg={read.cut ? amber : undefined}>
                #{first() + i + 1}   Lines {read.start}–{read.end}{read.cut ? "  ·  Partial" : ""}
              </text>
            )}
          </box>
        </> : <text fg={muted}>No numbered file reads yet.</text>}
      </box>
    }

    ui.slot({ append: "sidebar.content", render: props => <Sidebar sessionID={props.sessionID} /> })
    ui.slot({ append: "session.panel", render: props => props.name === "team" &&
      <TeamPanel ctx={ctx} rpc={rpc} open={open} width={props.width} focused={props.focused} close={props.close} /> })
    ui.slot({ append: "session.panel", render: props => props.name === "reads" && <Panel sessionID={props.sessionID} width={props.width} focused={props.focused} close={props.close} /> })
    keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "folio.open", title: "Folio: Session reads", palette: true,
        slash: { name: "folio" }, enabled: () => ui.router.current().type === "session", run: open,
      }],
    }))
  },
})
