import { createHash } from 'node:crypto'
import { symbols } from '@deepseek-ai/cordis'
import { transportFor } from '../transports.js'

// Cordis may return a fresh context-bound proxy on each lookup. Only unwrap for identity checks.
const instance = value => value?.[symbols.original] ?? value

// Undefined leaves the source to other routers; null denies an unmatched source inside an owned scope.
export function createPolicies(ctx, config) {
  return function resolve(bot, source) {
    const platform = bot.split(':', 1)[0]
    const scope = (config.policies ?? []).filter(p => p.platform === platform && (!p.bot || p.bot === bot))
    const spec = scope.find(p => p.bot === bot && p.source === source.id) ?? scope.find(p => !p.bot && p.source === source.id)
    if (!spec && scope.length) return null
    const transport = transportFor(ctx, bot)
    const service = spec?.service ?? config.defaults?.find(p => p.platform === platform && source.id.startsWith(p.sourcePrefix))?.service
    if (!service) return
    if (source.dispatch !== undefined || (source.bot !== '*' && source.bot !== bot)) return null
    const policy = ctx.get(service)
    if (typeof policy?.admit !== 'function' || typeof policy.command !== 'function' ||
        typeof policy.beforeDeliver !== 'function') return { service }
    const caps = policy.capabilities ?? {}
    const active = () => ctx.im.sources.get(source.id) === source &&
      instance(ctx.get(service)) === instance(policy)
    return { service, policy, source, transport, active, caps, commands: caps.commands ?? ['new', 'stop'] }
  }
}

export function allowed(message, source) {
  if (message.sender.self || (message.chat.source !== undefined && message.chat.source !== source.id)) return false
  if (source.users?.length && !source.users.includes(message.sender.id)) return false
  return !source.chats?.length || source.chats.includes(message.chat.ref.id)
}

export async function admitMessage(binding, message, phase, collecting = false) {
  const { policy, source } = binding
  return allowed(message, source) && await policy.admit({ message, source, phase, ...(collecting && { collecting }) }) === true
}

// Mirrors the private deliveryMessageId in @deepseek-ai/dsh-im (src/sessions.ts).
function policyDelivery(sessionId, id, content, source) {
  const messageId = `im-${createHash('sha256').update(`${sessionId}|${id}`).digest('hex').slice(0, 32)}`
  return { sessionId, id, messageId, content, source }
}

// A false result retains the durable batch. Keep the original id even if the first message is revoked.
export async function deliverBatch({ binding, record, id, messages, prior, approvedKeys, active, prepare, send, remember }) {
  const { policy, source } = binding
  if (prior && prior !== record.sessionId) return true
  const content = []
  for (const message of messages) {
    if (approvedKeys && !approvedKeys.includes(message.key)) continue
    if (prior || await admitMessage(binding, message, 'flush')) {
      content.push(message)
    }
  }
  if (!content.length) return true
  const event = policyDelivery(record.sessionId, id, content, source)
  if (!prior) {
    if (!active()) return false
    if (content.length !== (approvedKeys?.length ?? messages.length)) await remember(content.map(m => m.key))
    const input = await prepare(content)
    if (!active()) return false
    const replacement = await policy.beforeDeliver(event)
    const delivery = replacement === undefined ? input : {
      id, mode: 'followup', content: replacement.content, trigger: content.at(-1),
    }
    if (!active()) return false
    if (!await send(delivery, content)) return true
  }
  await policy.afterDeliver?.(event)
  return true
}
