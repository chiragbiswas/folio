/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal } from "solid-js"
import { heatmap, sessionReads } from "../../../src/opencode/live.mjs"

const teal = "#69c7bb"
const pink = "#ef8ea6"
const amber = "#f1bf79"
const muted = "#9da5b2"

function Strip(props) {
  const blocks = createMemo(() => {
    const runs = []
    for (const count of heatmap(props.rows, props.width)) {
      const color = count > 1 ? pink : count ? teal : muted
      if (runs.at(-1)?.color !== color) runs.push({ color, text: "" })
      runs.at(-1).text += count ? "█" : "·"
    }
    return runs
  })
  return <box flexDirection="row">{blocks().map(run =>
    <text fg={run.color}>{run.text}</text>
  )}</box>
}

export default Plugin.define({
  id: "folio-tui",
  setup(ctx) {
    const { ui, data, keymap } = ctx
    const [status, setStatus] = createSignal({})
    const [selected, select] = createSignal(0)
    const [offset, scroll] = createSignal(0)
    const [pending, busy] = createSignal(false)
    const active = () => ui.panel.current()?.name === "reads"
    const view = id => sessionReads(data.session.message.list(id), ctx.location?.directory)

    async function setting(sessionID, enabled) {
      if (pending()) return
      busy(true)
      try {
        const { output } = await ctx.client.rpc.call({
          rpcID: "folio", method: "dedup", input: enabled === undefined ? { sessionID } : { sessionID, enabled },
          location: ctx.location && { directory: ctx.location.directory },
        })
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
      const history = createMemo(() => view(props.sessionID))
      const files = () => history().files
      const index = () => Math.min(selected(), files().length - 1)
      const file = () => files()[index()]
      const mode = () => status().sessionID === props.sessionID ? status() : {}
      const width = () => Math.max(12, Math.min(props.width - 8, 100))
      const limit = () => Math.max(1, ctx.renderer.height - 15)
      const first = () => Math.min(offset(), Math.max(0, (file()?.reads.length ?? 0) - limit()))
      function move(delta) {
        select(Math.max(0, Math.min(index() + delta, files().length - 1)))
        scroll(0)
      }
      const controls = [
        ["up", () => move(-1)], ["down", () => move(1)],
        ["pageup", () => scroll(Math.max(0, first() - limit()))],
        ["pagedown", () => scroll(first() + limit())],
        ["escape", () => props.close()],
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
        <text>Folio  /  Session reads</text>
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
            <Strip rows={file().rows} width={width()} />
            <box flexDirection="row">
              <text fg={muted}>1–{file().last}  </text>
              <text fg={teal}>■ Read  </text>
              <text fg={pink}>■ Reread  </text>
              <text fg={muted}>· No evidence</text>
            </box>
          </box>
          <box flexDirection="column">
            <text fg={muted}>Tool results  ·  PgUp/PgDn</text>
            {file().reads.slice(first(), first() + limit()).map((read, i) =>
              <text fg={read.cut ? amber : undefined}>
                #{first() + i + 1}   Lines {read.start}–{read.end}{read.cut ? "  ·  Partial" : ""}
              </text>
            )}
          </box>
        </> : <text fg={muted}>No numbered file reads yet.</text>}
      </box>
    }

    ui.slot({ append: "sidebar.content", render: props => <Sidebar sessionID={props.sessionID} /> })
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
