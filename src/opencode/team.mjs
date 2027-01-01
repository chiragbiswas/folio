export const streamLimit = 2048

// Aggregate only the retained stream. A duplicate delivery of the same tool
// call must not turn a single read into a reread.
export function teamFiles(events) {
  const files = new Map()
  const seen = new Set()
  for (const event of events) {
    const { session, agent, call, file, kind, ranges } = event
    const identity = JSON.stringify([session, call, file])
    if (seen.has(identity)) continue
    seen.add(identity)
    const entry = files.get(file) ?? { file, agents: new Map(), changed: [], last: 0 }
    files.delete(file)
    files.set(file, entry)
    if (kind === "edit") {
      // A patch can shift line numbers. Begin a new generation for this file.
      entry.agents.clear()
      entry.changed = ranges
      entry.last = 0
    } else {
      const member = entry.agents.get(session) ?? { session, agent, ranges: [] }
      member.ranges.push(...ranges)
      entry.agents.set(session, member)
    }
    for (const [, end] of ranges) entry.last = Math.max(entry.last, end)
  }
  return [...files.values()].reverse()
}

// Exact per-session unions first, then an interval sweep across sessions.
// A single agent rereading a line cannot create a cross-agent overlap.
function union(ranges) {
  const result = []
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1)
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else result.push([start, end])
  }
  return result
}

export function teamMap(file, width) {
  const deltas = new Map()
  const agents = []
  const display = ranges => {
    const cells = Array(width).fill(false)
    for (const [start, end] of ranges) {
      const first = Math.floor((start - 1) * width / file.last)
      const stop = Math.ceil(end * width / file.last)
      cells.fill(true, first, stop)
    }
    return cells
  }
  for (const member of file.agents.values()) {
    const ranges = union(member.ranges)
    agents.push({ ...member, cells: display(ranges) })
    for (const [start, end] of ranges) {
      deltas.set(start, (deltas.get(start) ?? 0) + 1)
      deltas.set(end + 1, (deltas.get(end + 1) ?? 0) - 1)
    }
  }
  let count = 0
  let start = 0
  const overlap = []
  for (const [line, delta] of [...deltas].sort(([a], [b]) => a - b)) {
    if (count < 2 && count + delta >= 2) start = line
    if (count >= 2 && count + delta < 2) overlap.push([start, line - 1])
    count += delta
  }
  const shared = display(overlap)
  const edited = display(file.changed)
  const combined = shared.map((both, i) => both ? 2 : agents.some(a => a.cells[i]) ? 1 : edited[i] ? 3 : 0)
  return { agents, combined, overlap }
}
