export type JsonRecord = Record<string, unknown>

export function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : undefined
}

export function eventFromEntry(value: unknown): JsonRecord | undefined {
  return asRecord(asRecord(value)?.event)
}

export function eventSeq(value: unknown): number | undefined {
  const seq = eventFromEntry(value)?.seq
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined
}

export function mergeHistoryEntries(left: unknown[], right: unknown[], limit = 600): unknown[] {
  const bySeq = new Map<number, unknown>()
  const unsequenced: unknown[] = []
  for (const entry of [...left, ...right]) {
    const seq = eventSeq(entry)
    if (seq === undefined) unsequenced.push(entry)
    else bySeq.set(seq, entry)
  }
  const sequenced = [...bySeq.entries()].sort(([a], [b]) => a - b).map(([, entry]) => entry)
  return [...unsequenced, ...sequenced].slice(-limit)
}

export function foldVisibleSurface(entries: unknown[]): JsonRecord[] {
  const nodes: JsonRecord[] = []
  const eligible = new Set(['user/message', 'assistant/message', 'tool/result'])
  for (const entry of entries) {
    const event = eventFromEntry(entry)
    if (event === undefined || typeof event.type !== 'string' || !eligible.has(event.type)) continue
    const operation = event.surfaceOp
    if (operation === 'append') {
      nodes.push(event)
      continue
    }
    const replace = asRecord(operation)
    if (replace?.op !== 'replace' || typeof replace.start !== 'number' || typeof replace.end !== 'number') continue
    const start = replace.start
    const end = replace.end
    const first = nodes.findIndex(node => typeof node.seq === 'number' && node.seq >= start)
    const after = nodes.findIndex(node => typeof node.seq === 'number' && node.seq > end)
    const insertAt = first < 0 ? nodes.length : first
    const deleteUntil = after < 0 ? nodes.length : after
    nodes.splice(insertAt, Math.max(0, deleteUntil - insertAt), event)
  }
  return nodes
}
