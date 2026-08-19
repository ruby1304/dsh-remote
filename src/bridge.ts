import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  RpcId,
  type ApiProxy,
  type ClientResponse,
  type HostFrame,
  type MuxFrame,
  type RpcReceipt,
} from '@deepseek-ai/dsh-host-apiproxy/api'
import type { MobileCall, MobileResponse } from './contract.js'
import type { DeviceView, PairingService } from './pairing.js'
import { HttpError } from './http.js'

type PendingApproval = {
  kind: 'approval'
  sessionId: string
  approvalId: string
}

type PendingQuestion = {
  kind: 'question'
  sessionId: string
  questions: Extract<MuxFrame, { type: 'question/requested' }>['questions']
}

type PendingInteraction = PendingApproval | PendingQuestion

function newRpcId(): ReturnType<typeof RpcId> {
  return RpcId(`dsh-remote-${randomUUID()}`)
}

function validateQuestionAnswer(pending: PendingQuestion, input: Extract<MobileResponse, { kind: 'question' }>): void {
  if (input.sessionId !== pending.sessionId) {
    throw new HttpError(409, 'interaction-mismatch', 'The question does not belong to this session')
  }
  if (input.answers.length !== pending.questions.length) {
    throw new HttpError(400, 'question-incomplete', 'Answer every question in the batch')
  }
  const answers = new Map(input.answers.map(answer => [answer.id, answer]))
  if (answers.size !== input.answers.length) {
    throw new HttpError(400, 'question-duplicate', 'A question may be answered only once')
  }
  for (const question of pending.questions) {
    const answer = answers.get(question.id)
    if (answer === undefined) throw new HttpError(400, 'question-incomplete', 'Answer every question in the batch')
    const allowed = new Set((question.options ?? []).map(option => option.label))
    if (new Set(answer.selected).size !== answer.selected.length) {
      throw new HttpError(400, 'question-selection-invalid', 'Selected options must be unique')
    }
    if (answer.selected.some(label => !allowed.has(label))) {
      throw new HttpError(400, 'question-selection-invalid', 'An answer selected an unknown option')
    }
    if (question.multiSelect !== true && answer.selected.length > 1) {
      throw new HttpError(400, 'question-selection-invalid', 'This question accepts one option')
    }
    const custom = answer.custom?.trim()
    if (question.multiSelect !== true && answer.selected.length > 0 && custom !== undefined) {
      throw new HttpError(400, 'question-selection-invalid', 'A single-choice answer cannot combine an option with custom text')
    }
    if (answer.selected.length === 0 && custom === undefined) {
      throw new HttpError(400, 'question-answer-empty', 'Each question needs an option or custom text')
    }
  }
}

export class InteractionRegistry {
  readonly #pending = new Map<string, PendingInteraction>()

  observe(rpcId: string, frame: MuxFrame): void {
    if (frame.type === 'approval/requested') {
      this.#pending.set(rpcId, {
        kind: 'approval',
        sessionId: frame.sessionId,
        approvalId: frame.approvalId,
      })
      return
    }
    if (frame.type === 'question/requested') {
      this.#pending.set(rpcId, {
        kind: 'question',
        sessionId: frame.sessionId,
        questions: frame.questions,
      })
      return
    }
    if (frame.type === 'approval/resolved') {
      for (const [id, pending] of this.#pending) {
        if (pending.kind === 'approval' && pending.approvalId === frame.approvalId) this.#pending.delete(id)
      }
      return
    }
    if (frame.type === 'question/resolved') this.#pending.delete(frame.questionRpcId)
  }

  prepare(input: MobileResponse): ClientResponse {
    const pending = this.#pending.get(input.rpcId)
    if (pending === undefined || pending.kind !== input.kind) {
      throw new HttpError(409, 'interaction-not-pending', 'This interaction is no longer pending')
    }
    if (input.kind === 'approval') {
      if (pending.kind !== 'approval' || input.sessionId !== pending.sessionId || input.approvalId !== pending.approvalId) {
        throw new HttpError(409, 'interaction-mismatch', 'The approval does not match the pending Host request')
      }
      return {
        type: 'client-response',
        rpcId: RpcId(input.rpcId),
        result: {
          ok: true,
          value: {
            sessionId: input.sessionId,
            approvalId: input.approvalId,
            outcome: input.outcome,
          },
        },
      }
    }
    if (pending.kind !== 'question') {
      throw new HttpError(409, 'interaction-mismatch', 'The question does not match the pending Host request')
    }
    validateQuestionAnswer(pending, input)
    return {
      type: 'client-response',
      rpcId: RpcId(input.rpcId),
      result: {
        ok: true,
        value: {
          sessionId: input.sessionId,
          answer: { answers: input.answers },
        },
      },
    }
  }

  settle(rpcId: string, receipt: RpcReceipt): void {
    if (receipt.accepted || receipt.reason === 'not-pending') this.#pending.delete(rpcId)
  }
}

export class MobileBridge {
  readonly #api: ApiProxy
  readonly #maxPromptChars: number
  readonly interactions = new InteractionRegistry()

  constructor(api: ApiProxy, maxPromptChars: number) {
    this.#api = api
    this.#maxPromptChars = maxPromptChars
  }

  async call(input: MobileCall): Promise<unknown> {
    const rpcId = newRpcId()
    switch (input.method) {
      case 'session.list': {
        const response = await this.#api.sessions.list({ rpcId, payload: {} })
        if (!response.result.ok) return response
        return {
          ...response,
          result: {
            ok: true,
            value: { items: response.result.value.items.filter(item => !item.blank) },
          },
        }
      }
      case 'session.create':
        return this.#api.sessions.create({ rpcId, payload: {} })
      case 'session.history':
        return this.#api.sessions.history({
          rpcId,
          payload: {
            sessionId: input.payload.sessionId as never,
            maxMessages: input.payload.maxMessages ?? 60,
            ...(input.payload.beforeSeq === undefined ? {} : { beforeSeq: input.payload.beforeSeq }),
          },
        })
      case 'session.prompt': {
        const text = input.payload.text.trim()
        if (text.length === 0) throw new HttpError(400, 'prompt-empty', 'Prompt text is empty')
        if (text.length > this.#maxPromptChars) {
          throw new HttpError(400, 'prompt-too-long', `Prompt text exceeds ${this.#maxPromptChars} characters`)
        }
        if (text.startsWith('/')) throw new HttpError(400, 'slash-command-disabled', 'Slash commands are disabled on phone')
        return this.#api.sessions.prompt({
          rpcId,
          payload: {
            sessionId: input.payload.sessionId as never,
            mode: input.payload.mode,
            content: [{ type: 'text', text }],
            ...(input.payload.clientTimeZone === undefined ? {} : { clientTimeZone: input.payload.clientTimeZone }),
          },
        })
      }
      case 'session.cancel':
        return this.#api.sessions.cancel({ rpcId, payload: { sessionId: input.payload.sessionId as never } })
    }
  }

  async respond(input: MobileResponse): Promise<RpcReceipt> {
    const message = this.interactions.prepare(input)
    const receipt = await this.#api.respond(message)
    this.interactions.settle(input.rpcId, receipt)
    return receipt
  }

  async stream(
    req: IncomingMessage,
    res: ServerResponse,
    pairing: PairingService,
    device: DeviceView,
  ): Promise<void> {
    const registered = pairing.registerStream(device.id)
    const disconnected = new AbortController()
    const signal = AbortSignal.any([registered.signal, disconnected.signal])
    req.once('close', () => disconnected.abort('client-disconnected'))

    res.writeHead(200, {
      'cache-control': 'no-store, no-transform',
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    })
    res.write(': connected\n\n')

    let writes = Promise.resolve()
    const enqueue = (source: 'mux' | 'host' | 'system', rpcId: string, frame: MuxFrame | HostFrame | object) => {
      writes = writes.then(async () => {
        if (signal.aborted || res.writableEnded) return
        const line = `event: frame\ndata: ${JSON.stringify({ source, rpcId, frame })}\n\n`
        if (!res.write(line)) await once(res, 'drain')
      })
      return writes
    }

    const heartbeat = setInterval(() => {
      if (!signal.aborted && !res.writableEnded) res.write(': heartbeat\n\n')
    }, 15_000)
    heartbeat.unref()

    const mux = async () => {
      for await (const request of this.#api.events.mux({ rpcId: newRpcId(), payload: {} }, signal)) {
        this.interactions.observe(request.rpcId, request.payload)
        await enqueue('mux', request.rpcId, request.payload)
      }
    }
    const host = async () => {
      for await (const request of this.#api.events.host({ rpcId: newRpcId(), payload: {} }, signal)) {
        await enqueue('host', request.rpcId, request.payload)
      }
    }

    try {
      const results = await Promise.allSettled([mux(), host()])
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected' && !signal.aborted) {
        await enqueue('system', newRpcId(), { type: 'bridge/error', message: 'The DSH event stream stopped' })
      }
    } finally {
      clearInterval(heartbeat)
      registered.dispose()
      disconnected.abort('stream-finished')
      await writes.catch(() => undefined)
      if (!res.writableEnded) res.end()
    }
  }
}
