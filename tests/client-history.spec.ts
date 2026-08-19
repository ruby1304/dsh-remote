import { describe, expect, it } from 'vitest'
import { foldVisibleSurface, mergeHistoryEntries } from '../src/client/history.js'

function entry(seq: number, type: string, surfaceOp?: unknown) {
  return { event: { seq, time: seq, type, data: {}, ...(surfaceOp === undefined ? {} : { surfaceOp }) } }
}

describe('phone history surface', () => {
  it('renders append nodes and replaces the exact compacted surface range', () => {
    const visible = foldVisibleSurface([
      entry(1, 'user/message', 'append'),
      entry(2, 'assistant/message', 'append'),
      entry(3, 'tool/call'),
      entry(4, 'tool/result', 'append'),
      entry(7, 'user/message', { op: 'replace', start: 1, end: 4 }),
      entry(8, 'assistant/message', 'append'),
    ])
    expect(visible.map(event => event.seq)).toEqual([7, 8])
  })

  it('merges reconnect and older pages by sequence with a hard memory bound', () => {
    const merged = mergeHistoryEntries(
      [entry(2, 'assistant/message'), entry(3, 'user/message')],
      [entry(1, 'user/message'), entry(3, 'user/message'), entry(4, 'assistant/message')],
      3,
    )
    expect(merged.map(value => (value as any).event.seq)).toEqual([2, 3, 4])
  })
})
