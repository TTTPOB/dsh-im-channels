import { accessError } from './access.js'
import { transportFor } from './transports.js'

export const name = 'connector-policy'
export const inject = ['im']

export function apply(ctx) {
  ctx.provide('imConnectorPolicy', createConnectorPolicy(ctx))
}

export function createConnectorPolicy(ctx) {
  return {
    capabilities: {
      async: true, asyncCommandsAsText: true, notify: true, modelCommands: true, collect: true,
      commands: ['new', 'stop', 'help', 'status', 'clear', 'compact'],
    },
    async admit({ message, source, phase, collecting }) {
      const { chat } = message
      const transport = transportFor(ctx, chat.bot)
      if (transport.inbox?.(source, chat)) return true
      const reserved = transport.inboxKey?.(chat.key)
      if (reserved && ctx.im.sources.get(reserved)?.id === reserved) return false
      if (accessError(source, chat.bot.split(':', 1)[0])) return false
      return phase === 'flush' || message.addressed || (!message.command && collecting === true)
    },
    async command() { return false },
    async beforeDeliver() {},
  }
}
