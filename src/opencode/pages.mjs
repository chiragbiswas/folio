// Only the numbered body is evidence. Incomplete pages can contribute a
// verified prefix to the viewer, but must pass the full check for deduplication.
export function readPage(text) {
  if (typeof text !== "string") return
  const rows = text.split("\n")
  const header = /^Read file (.+), lines (\d+)-(\d+)$/.exec(rows[0])
  if (!header) return
  const [, file, first, last] = header
  const start = Number(first)
  const end = Number(last)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return
  const page = []
  for (let i = 1; i < rows.length && start + i - 1 <= end; i++) {
    const row = rows[i]
    if (!row.startsWith((start + i - 1) + ": ") || row.endsWith("... (line truncated to 2000 chars)")) break
    page.push(row)
  }
  return { file, start, page, rows, complete: page.length === end - start + 1 }
}
