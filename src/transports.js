import { inboxId, matchesInbox } from './telegram/inbox.js'
import { installCallbacks, sendMenu } from './telegram/menu.js'
import { installCommands } from './telegram/commands.js'
import { accessError } from './access.js'

const transports = {
  telegram: {
    label: 'Telegram', sendMenu, installCallbacks, installCommands,
    inboxKey: inboxId,
    inbox: matchesInbox,
    privateId: id => /^[1-9]\d*$/.test(id),
    privateSource: (source, id) => source.id.startsWith('im-connector:') && source.writable && !accessError(source) &&
      source.chats.includes(id) && source.users.includes(id),
  },
  weixin: { label: '微信' },
}

export function transportFor(bot) {
  const platform = bot.split(':', 1)[0]
  return Object.hasOwn(transports, platform) ? transports[platform] : { label: platform }
}

export function installTransports(ctx, config, onClick, permissionsFor) {
  for (const transport of Object.values(transports)) {
    transport.installCommands?.(ctx, config, permissionsFor)
    if (onClick) transport.installCallbacks?.(ctx, onClick)
  }
}
