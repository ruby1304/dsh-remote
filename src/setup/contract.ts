import { z } from 'zod'

const hostnameSchema = z.string().trim().toLowerCase().min(1).max(253).refine(value => {
  if (!/^[a-z0-9.-]+$/.test(value) || value.startsWith('.') || value.endsWith('.') || value.includes('..')) return false
  return value.split('.').every(label => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
}, 'Enter a valid ASCII hostname')

const emailSchema = z.string().trim().toLowerCase().email().max(320)
const accountIdSchema = z.string().trim().regex(/^[a-f0-9]{32}$/).optional()
const tokenSchema = z.string().trim().min(20).max(4096)

const targetShape = {
  hostname: hostnameSchema,
  email: emailSchema,
  accountId: accountIdSchema,
}

export const requestCredentialSchema = z.object({
  credentialSource: z.literal('request'),
  token: tokenSchema,
}).strict()

export const keychainCredentialSchema = z.object({
  credentialSource: z.literal('keychain'),
}).strict()

export const setupCredentialSchema = z.discriminatedUnion('credentialSource', [
  requestCredentialSchema,
  keychainCredentialSchema,
])

export const setupPlanRequestSchema = z.discriminatedUnion('credentialSource', [
  z.object({ ...targetShape, credentialSource: z.literal('request'), token: tokenSchema }).strict(),
  z.object({ ...targetShape, credentialSource: z.literal('keychain') }).strict(),
])

export const setupApplyRequestSchema = z.discriminatedUnion('credentialSource', [
  z.object({
    ...targetShape,
    credentialSource: z.literal('request'),
    token: tokenSchema,
    confirmation: hostnameSchema,
  }).strict(),
  z.object({
    ...targetShape,
    credentialSource: z.literal('keychain'),
    confirmation: hostnameSchema,
  }).strict(),
])

export const setupRollbackRequestSchema = setupCredentialSchema
export const setupVerifyRequestSchema = z.object({}).strict()

export type SetupCredential = z.infer<typeof setupCredentialSchema>
export type SetupPlanRequest = z.infer<typeof setupPlanRequestSchema>
export type SetupApplyRequest = z.infer<typeof setupApplyRequestSchema>

export const CLOUDFLARE_TOKEN_PERMISSIONS = [
  'Account: Cloudflare Tunnel Write',
  'Account: Access Apps and Policies Write',
  'Account: Access Organizations, Identity Providers, and Groups Write',
  'Zone: Zone Read',
  'Zone: DNS Write',
] as const
