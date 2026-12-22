import { Status } from '@deepseek-ai/cordis-plugin-im-core'
import { accessError } from '../access.js'

import { builtins, collections, custom, models } from '../chat-router/commands.js'

// Keep unrelated commands in their original order, including inherited BotFather entries.
function merge(existing, rights) {
  const offered = Object.entries(builtins).filter(([key]) => rights.commands.includes(key))
  const descriptions = { ...Object.fromEntries(offered), ...custom(rights) }
  const result = []
  for (const item of existing) {
    if (Object.hasOwn(descriptions, item.command)) {
      result.push({ ...item, description: descriptions[item.command] })
      delete descriptions[item.command]
    } else if (!Object.hasOwn(builtins, item.command) && !Object.hasOwn(models, item.command) && !Object.hasOwn(collections, item.command)) result.push(item)
  }
  for (const [command, description] of Object.entries(descriptions)) result.push({ _: 'botCommand', command, description })
  return result
}

export async function syncCommands(client, source, rights, languages, active, warn) {
  const reads = new Map()
  let updated = 0
  function read(scope, langCode) {
    const key = JSON.stringify([scope, langCode])
    if (!reads.has(key)) reads.set(key, client.getMyCommands({ scope, langCode }))
    return reads.get(key)
  }
  async function sync(scope, peer, existingOnly) {
    const langs = [...new Set(['', ...languages])]
    const menus = []
    for (const langCode of langs) {
      if (!active()) return
      const current = await read(scope, langCode)
      if (existingOnly && !current.length) continue
      let base = current
      if (!current.length) {
        const category = { _: peer < 0 ? 'botCommandScopeChats' : 'botCommandScopeUsers' }
        for (const fallback of [category, { _: 'botCommandScopeDefault' }]) {
          base = await read(fallback, langCode)
          if (base.length) break
          if (langCode && (await read(fallback, '')).length) break
        }
        if (langCode && (!base.length || (await read(scope, '')).length)) continue
      }
      const commands = merge(base, rights)
      if (commands.length > 100) { warn('Telegram command menu exceeds 100 entries'); continue }
      if (commands.length === current.length && commands.every((item, i) =>
        item.command === current[i].command && item.description === current[i].description)) continue
      menus.push({ scope, langCode, commands })
    }
    // Read language overrides before writing the fallback menu.
    for (const menu of menus) {
      if (!active()) return
      await client.setMyCommands(menu)
      const saved = await client.getMyCommands({ scope, langCode: menu.langCode })
      if (saved.length !== menu.commands.length || saved.some((item, index) =>
        item.command !== menu.commands[index].command || item.description !== menu.commands[index].description)) {
        warn(`Telegram ${scope.type} command verification failed`)
      } else updated++
    }
  }
  for (const id of new Set(source.chats)) {
    const peer = Number(id)
    if (!Number.isSafeInteger(peer) || !peer || (peer > 0 && !source.users.includes(id))) continue
    const scopes = [{ type: 'peer', peer }]
    if (peer < 0) {
      scopes.push({ type: 'peer_admins', peer })
      for (const user of source.users.map(Number)) if (Number.isSafeInteger(user) && user > 0) {
        scopes.push({ type: 'member', chat: peer, user })
      }
    }
    for (const scope of scopes) {
      if (!active()) return
      try { await sync(scope, peer, scope.type !== 'peer') }
      catch (error) { warn(`Telegram ${scope.type} command sync failed: ${error.name}`) }
    }
  }
  return updated
}

export function installCommands(ctx, config, permissionsFor) {
  const running = new Map()
  let disposed = false
  function online(bot) {
    if (bot.platform !== 'telegram' || bot.status !== Status.ONLINE || running.has(bot)) return
    const source = ctx.im.sources.list().find(s => s.bot === bot.id && s.id.startsWith('im-connector:'))
    if (!source?.writable || accessError(source)) return
    const active = () => !disposed && bot.status === Status.ONLINE && ctx.im.sources.get(source.id) === source
    const warn = text => ctx.logger.warn(text)
    const rights = permissionsFor(bot.id, source)
    if (!rights) return
    const task = syncCommands(bot.client, source, rights, config.commandLanguages, active, warn)
      .then(count => { if (count) ctx.logger.info('Telegram command menus updated and verified: %d', count) })
      .catch(error => warn(`Telegram command sync failed: ${error.name}`)).finally(() => running.delete(bot))
    running.set(bot, task)
  }
  ctx.effect(() => () => { disposed = true })
  ctx.on('login-updated', ({ bot }) => online(bot))
  for (const bot of ctx.satori.bots) online(bot)
}