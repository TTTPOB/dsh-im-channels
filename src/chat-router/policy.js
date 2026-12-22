import { createHash } from 'node:crypto'
import { symbols } from '@deepseek-ai/cordis'

// Cordis may return a fresh context-bound proxy on each lookup. Only unwrap for identity checks.
export const policyInstance = value => value?.[symbols.original] ?? value

export function policyFor(policies, message, source) {
  const { chat, sender } = message
  if (sender.self || source.dispatch !== undefined || chat.source !== source.id ||
      (source.bot !== '*' && source.bot !== chat.bot)) return
  const platform = chat.bot.split(':', 1)[0]
  return policies.find(p => p.platform === platform && p.source === source.id)
}

export function policyService(ctx, spec) {
  if (!spec) return
  const service = ctx.get(spec.service)
  if (typeof service?.admit === 'function' && typeof service.command === 'function' &&
      typeof service.beforeDeliver === 'function') return service
}

// IM intake checks these lists before persisting the message. Access can change while it waits.
export async function admitMessage(policy, message, source, phase) {
  if (source.users?.length && !source.users.includes(message.sender.id)) return false
  if (source.chats?.length && !source.chats.includes(message.chat.ref.id)) return false
  return await policy.admit({ message, source, phase }) === true
}

export async function approveBatch(policies, spec, policy, content, source) {
  for (const message of content) {
    if (policyFor(policies, message, source) !== spec) return false
    if (!await admitMessage(policy, message, source, 'flush')) return false
  }
  return true
}

// Mirrors the private deliveryMessageId in @deepseek-ai/dsh-im (src/sessions.ts).
export function policyDelivery(sessionId, content, source) {
  const id = content[0].key
  const messageId = `im-${createHash('sha256').update(`${sessionId}|${id}`).digest('hex').slice(0, 32)}`
  return { sessionId, id, messageId, content, source }
}
