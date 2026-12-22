const host = 'imChannelRouter'
const empty = Object.freeze({})

// The transport service belongs to the platform. Interactive listeners require both plugins.
export function registerTransport(ctx, platform, capabilities) {
  if (!platform.trim() || platform.includes(':')) throw Error('Expected an IM platform name, not a bot ID')
  const buttons = capabilities.installCallbacks && capabilities.sendMenu
  ctx.provide(`imTransport:${platform}`, { ...capabilities, sendMenu: buttons })
  if (!capabilities.installCommands && !buttons) return
  ctx.inject([host, 'im', 'satori'], scope => {
    const { config, onClick, permissionsFor } = scope.get(host)
    capabilities.installCommands?.(scope, config, permissionsFor)
    if (buttons && onClick) capabilities.installCallbacks(scope, onClick)
  })
}

export function transportFor(ctx, bot) {
  return ctx.get(`imTransport:${bot.split(':', 1)[0]}`) ?? empty
}

export function installTransports(ctx, config, onClick, permissionsFor) {
  ctx.provide(host, { config: { commandLanguages: config.commandLanguages }, onClick, permissionsFor })
}
