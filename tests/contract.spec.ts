import { describe, expect, it } from 'vitest'
import { mobileCallSchema, mobileResponseSchema } from '../src/contract.js'

describe('phone contract', () => {
  it('accepts only the five phone methods', () => {
    expect(mobileCallSchema.parse({ method: 'session.list', payload: {} }).method).toBe('session.list')
    expect(() => mobileCallSchema.parse({ method: 'settings.update', payload: {} })).toThrow()
    expect(() => mobileCallSchema.parse({ method: 'session.models', payload: {} })).toThrow()
  })

  it('does not let a phone choose cwd, permissions, images, or unbounded history', () => {
    expect(() => mobileCallSchema.parse({ method: 'session.create', payload: { cwd: '/' } })).toThrow()
    expect(() => mobileCallSchema.parse({
      method: 'session.prompt',
      payload: { sessionId: 's1', mode: 'queue', text: 'hello', permission: 'danger-full-access' },
    })).toThrow()
    expect(() => mobileCallSchema.parse({
      method: 'session.prompt',
      payload: { sessionId: 's1', mode: 'queue', text: 'hello', content: [{ type: 'image', data: 'x' }] },
    })).toThrow()
    expect(() => mobileCallSchema.parse({
      method: 'session.history',
      payload: { sessionId: 's1', maxMessages: 1_000_000 },
    })).toThrow()
  })

  it('limits approval answers to allow-once or reject and requires a stable rpcId', () => {
    expect(mobileResponseSchema.parse({
      kind: 'approval',
      rpcId: 'rpc-1',
      sessionId: 's1',
      approvalId: 'a1',
      outcome: 'allowed-once',
    }).kind).toBe('approval')
    expect(() => mobileResponseSchema.parse({
      kind: 'approval',
      rpcId: 'rpc-1',
      sessionId: 's1',
      approvalId: 'a1',
      outcome: 'allowed-always',
    })).toThrow()
  })
})
