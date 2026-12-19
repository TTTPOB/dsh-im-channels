import { Status } from '@deepseek-ai/cordis-plugin-im-core'
import { accessError } from '../access.js'

const builtins = {
  new: '开启新会话', stop: '停止当前任务', status: '查看会话状态', help: '查看可用命令',
  clear: '重置当前会话', compact: '压缩会话上下文',
}
const models = { model: '选择提供方和模型', effort: '调整思考强度' }
const collections = { collect: '开始收集消息', done: '提交收集内容，可附说明', cancel: '取消收集' }

function custom(enabled) {
  return { ...(enabled && models), ...collections }
}

export async function withHelp(event, next, enabled) {
  if (event.message.command?.name !== 'help') return next()
  const reply = event.reply
  const extra = Object.entries(custom(enabled)).map(([key, text]) => `/${key} — ${text}`)
  event.reply = (text, options) => reply([text, ...extra].join('\n'), options)
  try { return await next() } finally { event.reply = reply }
}

// Keep unrelated commands in their original order, including inherited BotFather entries.
function merge(existing, enabled) {
  const descriptions = { ...builtins, ...custom(enabled) }
  const result = []
  for (const item of existing) {
    if (Object.hasOwn(descriptions, item.command)) {
      result.push({ ...item, description: descriptions[item.command] })
      delete descriptions[item.command]
    } else if (enabled || !Object.hasOwn(models, item.command)) result.push(item)
  }
  for (const [command, description] of Object.entries(descriptions)) result.push({ _: 'botCommand', command, description })
  return result
}

export async function syncCommands(client, source, enabled, languages, active, warn) {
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
      const commands = merge(base, enabled)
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

export function installCommands(ctx, config) {
  const running = new Map()
  let disposed = false
  function online(bot) {
    if (bot.platform !== 'telegram' || bot.status !== Status.ONLINE || running.has(bot)) return
    const source = ctx.im.sources.list().find(s => s.bot === bot.id && s.id.startsWith('im-connector:'))
    if (!source?.writable || accessError(source)) return
    const active = () => !disposed && bot.status === Status.ONLINE && ctx.im.sources.get(source.id) === source
    const warn = text => ctx.logger.warn(text)
    const task = syncCommands(bot.client, source, config.modelCommands, config.commandLanguages, active, warn)
      .then(count => { if (count) ctx.logger.info('Telegram command menus updated and verified: %d', count) })
      .catch(error => warn(`Telegram command sync failed: ${error.name}`)).finally(() => running.delete(bot))
    running.set(bot, task)
  }
  ctx.effect(() => () => { disposed = true })
  ctx.on('login-updated', ({ bot }) => online(bot))
  for (const bot of ctx.satori.bots) online(bot)
}