import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApiProxy, MuxFrame } from '@deepseek-ai/dsh-host-apiproxy/api'
import { describe, expect, it, vi } from 'vitest'
import { InteractionRegistry, MobileBridge } from '../src/bridge.js'
import { PairingService } from '../src/pairing.js'

function fakeApi() {
  const calls: Array<{ method: string; payload: unknown }> = []
  const respond = vi.fn(async () => ({ accepted: true as const }))
  const api = {
    sessions: {
      list: vi.fn(async request => {
        calls.push({ method: 'session.list', payload: request.payload })
        return {
          rpcId: request.rpcId,
          result: {
            ok: true as const,
            value: {
              items: [
                { sessionId: 'visible', updatedAt: 2, running: false, blank: false },
                { sessionId: 'blank', updatedAt: 1, running: false, blank: true },
              ],
            },
          },
        }
      }),
      create: vi.fn(async request => {
        calls.push({ method: 'session.create', payload: request.payload })
        return { rpcId: request.rpcId, result: { ok: true as const, value: { sessionId: 'created' } } }
      }),
      history: vi.fn(async request => {
        calls.push({ method: 'session.history', payload: request.payload })
        return { rpcId: request.rpcId, result: { ok: true as const, value: { events: [], hasMore: false } } }
      }),
      prompt: vi.fn(async request => {
        calls.push({ method: 'session.prompt', payload: request.payload })
        return { rpcId: request.rpcId, result: { ok: true as const, value: { accepted: true as const } } }
      }),
      cancel: vi.fn(async request => {
        calls.push({ method: 'session.cancel', payload: request.payload })
        return { rpcId: request.rpcId, result: { ok: true as const, value: { accepted: true as const } } }
      }),
    },
    respond,
  } as unknown as ApiProxy
  return { api, calls, respond }
}

describe('mobile bridge', () => {
  it('filters blank sessions and creates only with the Host defaults', async () => {
    const fake = fakeApi()
    const bridge = new MobileBridge(fake.api, 100)
    const listed = await bridge.call({ method: 'session.list', payload: {} }) as any
    expect(listed.result.value.items.map((item: any) => item.sessionId)).toEqual(['visible'])
    await bridge.call({ method: 'session.create', payload: {} })
    expect(fake.calls.at(-1)).toEqual({ method: 'session.create', payload: {} })
  })

  it('passes a bounded text prompt and rejects slash commands or overlong input', async () => {
    const fake = fakeApi()
    const bridge = new MobileBridge(fake.api, 20)
    await bridge.call({
      method: 'session.prompt',
      payload: { sessionId: 's1', mode: 'queue', text: ' hello ', clientTimeZone: 'Asia/Singapore' },
    })
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'session.prompt',
      payload: { sessionId: 's1', mode: 'queue', content: [{ type: 'text', text: 'hello' }] },
    })
    await expect(bridge.call({ method: 'session.prompt', payload: { sessionId: 's1', mode: 'queue', text: '/plugin list' } }))
      .rejects.toMatchObject({ code: 'slash-command-disabled' })
    await expect(bridge.call({ method: 'session.prompt', payload: { sessionId: 's1', mode: 'queue', text: 'x'.repeat(21) } }))
      .rejects.toMatchObject({ code: 'prompt-too-long' })
  })

  it('binds approvals and complete question batches to the Host rpcId', async () => {
    const registry = new InteractionRegistry()
    registry.observe('approval-rpc', {
      type: 'approval/requested',
      sessionId: 's1',
      approvalId: 'a1',
      toolName: 'Bash',
    } as MuxFrame)
    expect(registry.prepare({
      kind: 'approval',
      rpcId: 'approval-rpc',
      sessionId: 's1',
      approvalId: 'a1',
      outcome: 'allowed-once',
    })).toMatchObject({ type: 'client-response', rpcId: 'approval-rpc', result: { ok: true } })
    expect(() => registry.prepare({
      kind: 'approval',
      rpcId: 'approval-rpc',
      sessionId: 'other',
      approvalId: 'a1',
      outcome: 'rejected',
    })).toThrow()

    registry.observe('question-rpc', {
      type: 'question/requested',
      sessionId: 's1',
      questions: [
        { id: 'q1', question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q2', question: 'Why?' },
      ],
    } as MuxFrame)
    expect(registry.prepare({
      kind: 'question',
      rpcId: 'question-rpc',
      sessionId: 's1',
      answers: [
        { id: 'q1', selected: ['A'] },
        { id: 'q2', selected: [], custom: 'Because' },
      ],
    })).toMatchObject({ rpcId: 'question-rpc', result: { ok: true } })
    expect(() => registry.prepare({
      kind: 'question',
      rpcId: 'question-rpc',
      sessionId: 's1',
      answers: [{ id: 'q1', selected: ['not-an-option'] }],
    })).toThrow()
  })

  it('settles the interaction only after the Host accepts the response', async () => {
    const fake = fakeApi()
    const bridge = new MobileBridge(fake.api, 100)
    bridge.interactions.observe('approval-rpc', {
      type: 'approval/requested',
      sessionId: 's1',
      approvalId: 'a1',
      toolName: 'Bash',
    } as MuxFrame)
    expect(await bridge.respond({
      kind: 'approval',
      rpcId: 'approval-rpc',
      sessionId: 's1',
      approvalId: 'a1',
      outcome: 'rejected',
    })).toEqual({ accepted: true })
    expect(fake.respond).toHaveBeenCalledWith(expect.objectContaining({ rpcId: 'approval-rpc' }))
    await expect(bridge.respond({
      kind: 'approval',
      rpcId: 'approval-rpc',
      sessionId: 's1',
      approvalId: 'a1',
      outcome: 'rejected',
    })).rejects.toMatchObject({ code: 'interaction-not-pending' })
  })

  it('streams the full Host rpcId envelope and ends when that phone is revoked', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-stream-'))
    const pairing = new PairingService({
      storePath: join(root, 'devices.json'),
      pairingTtlMs: 60_000,
      deviceTtlMs: 60_000,
    })
    await pairing.start()
    try {
      const token = new URLSearchParams(new URL(pairing.issue(new URL('https://remote.example.test')).url).hash.slice(1)).get('pair')!
      const paired = await pairing.pair(token, 'Stream phone')
      async function* mux(_request: unknown, signal: AbortSignal) {
        yield {
          rpcId: 'approval-rpc',
          payload: {
            type: 'approval/requested',
            sessionId: 's1',
            approvalId: 'a1',
            toolName: 'Bash',
          },
        }
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      async function* host(_request: unknown, signal: AbortSignal) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      const api = {
        events: { mux, host },
        respond: vi.fn(async () => ({ accepted: true as const })),
      } as unknown as ApiProxy
      const bridge = new MobileBridge(api, 100)
      const req = new EventEmitter() as IncomingMessage
      const chunks: string[] = []
      const response = Object.assign(new EventEmitter(), {
        writableEnded: false,
        writeHead: vi.fn(),
        write(value: string) { chunks.push(value); return true },
        end() { this.writableEnded = true },
      }) as unknown as ServerResponse
      const streaming = bridge.stream(req, response, pairing, paired.device)
      await vi.waitFor(() => expect(chunks.join('')).toContain('approval-rpc'))
      expect(chunks.join('')).toContain('"source":"mux"')
      expect(chunks.join('')).toContain('"type":"approval/requested"')
      await pairing.revoke(paired.device.id)
      await streaming
      expect(response.writableEnded).toBe(true)
    } finally {
      await pairing.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})
