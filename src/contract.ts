import { z } from 'zod'

const idSchema = z.string().trim().min(1).max(256)
const rpcIdSchema = z.string().trim().min(1).max(256)

export const pairRequestSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  deviceName: z.string().trim().min(1).max(64).optional(),
}).strict()

const listCallSchema = z.object({
  method: z.literal('session.list'),
  payload: z.object({}).strict(),
}).strict()

const createCallSchema = z.object({
  method: z.literal('session.create'),
  payload: z.object({}).strict(),
}).strict()

const historyCallSchema = z.object({
  method: z.literal('session.history'),
  payload: z.object({
    sessionId: idSchema,
    beforeSeq: z.number().int().nonnegative().optional(),
    maxMessages: z.number().int().min(1).max(100).optional(),
  }).strict(),
}).strict()

const promptCallSchema = z.object({
  method: z.literal('session.prompt'),
  payload: z.object({
    sessionId: idSchema,
    mode: z.enum(['queue', 'steer']),
    text: z.string(),
    clientTimeZone: z.string().trim().min(1).max(100).optional(),
  }).strict(),
}).strict()

const cancelCallSchema = z.object({
  method: z.literal('session.cancel'),
  payload: z.object({ sessionId: idSchema }).strict(),
}).strict()

export const mobileCallSchema = z.discriminatedUnion('method', [
  listCallSchema,
  createCallSchema,
  historyCallSchema,
  promptCallSchema,
  cancelCallSchema,
])

const answerItemSchema = z.object({
  id: idSchema,
  selected: z.array(z.string().max(500)).max(100),
  custom: z.string().trim().min(1).max(10_000).optional(),
}).strict()

export const mobileResponseSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('approval'),
    rpcId: rpcIdSchema,
    sessionId: idSchema,
    approvalId: idSchema,
    outcome: z.enum(['allowed-once', 'rejected']),
  }).strict(),
  z.object({
    kind: z.literal('question'),
    rpcId: rpcIdSchema,
    sessionId: idSchema,
    answers: z.array(answerItemSchema).min(1).max(100),
  }).strict(),
])

export const revokeDeviceSchema = z.object({ deviceId: idSchema }).strict()
export const emptyObjectSchema = z.object({}).strict()

export type MobileCall = z.infer<typeof mobileCallSchema>
export type MobileResponse = z.infer<typeof mobileResponseSchema>
