import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { admitMessage, allowed } from './policy.js'

const expired = '菜单已失效，请重新发送 /model 或 /effort。'
const failed = '无法读取或应用模型选项，请重新打开菜单。'
const pageSize = 6
const keyOf = (bot, chat, sender) => JSON.stringify([bot, chat, sender])
const closed = text => ({ text, buttons: [] })
const label = item => item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id

// Each screen gets fresh callback IDs. The only durable state is the completed Agent selection.
function screen(menu) {
  const { title, items, page } = menu.stack.at(-1)
  const pages = Math.ceil(items.length / pageSize)
  const offset = page * pageSize
  const actions = items.slice(offset, offset + pageSize).map((item, i) => ({ number: i + 1, label: label(item), item }))
  if (page > 0) actions.push({ number: 7, label: '上一页', delta: -1 })
  if (page + 1 < pages) actions.push({ number: 8, label: '下一页', delta: 1 })
  if (menu.stack.length > 1) actions.push({ number: 9, label: '返回' })
  actions.push({ number: 0, label: '取消' })
  const token = randomUUID().slice(0, 12)
  menu.actions = actions.map(a => ({ ...a, id: `imsel:${token}:${a.number}` }))
  return { text: title + (pages > 1 ? ` · ${page + 1}/${pages}` : ''), buttons: menu.actions }
}

function numberedText(view) {
  if (!view.buttons.length) return view.text
  return [view.text, ...view.buttons.map(a => `${a.number}. ${a.label}`), '回复对应数字选择。'].join('\n')
}

export function createMenus(ctx, catalog, ttlMs) {
  const menus = new Map()
  const sessions = ctx.im.sessions
  function valid(menu) {
    const record = sessions.get(menu.record.key)
    const source = ctx.im.sources.get(menu.sourceId)
    return menus.get(menu.key) === menu && Date.now() < menu.expires &&
      record?.sessionId === menu.record.sessionId && record.generation === menu.record.generation &&
      source?.writable && source === menu.source && allowed(menu.message, source) &&
      menu.binding.active() && menu.binding.policy.capabilities?.modelCommands === true
  }

  function finish(menu, text) {
    if (menus.get(menu.key) === menu) menus.delete(menu.key)
    return closed(text)
  }

  async function commit(menu, selection) {
    if (!valid(menu)) return finish(menu, expired)
    const agent = await sessions.agent(menu.record.sessionId)
    const guard = async () => valid(menu) && await admitMessage(menu.binding, menu.message, 'intake') &&
      valid(menu) && (!menu.original || isDeepStrictEqual(menu.original, agent.model.current()))
    if (!await guard()) return finish(menu, expired)
    await catalog.selectModel(ctx, agent, selection, guard)
    return finish(menu, `已选择 ${selection.provider} / ${selection.model}` +
      (selection.reasoningEffort === undefined ? '' : ` · ${selection.reasoningEffort}`))
  }

  async function efforts(menu, route) {
    const items = await catalog.listEfforts(ctx, route)
    if (!items.length) return menu.original ? finish(menu, '当前模型没有可选的思考强度。') : commit(menu, route)
    menu.stack.push({ title: `选择思考强度 · ${route.provider} / ${route.model}`, route, items, page: 0 })
    return screen(menu)
  }

  async function advance(menu, action) {
    const step = menu.stack.at(-1)
    if (action.number === 0) return finish(menu, '已取消。')
    if (action.number === 9) menu.stack.pop()
    else if (action.delta) step.page += action.delta
    else if (step.route) return commit(menu, { ...step.route, reasoningEffort: action.item.id })
    else if (step.provider) return efforts(menu, { provider: step.provider, model: action.item.id })
    else menu.stack.push({ title: `选择模型 · ${action.item.id}`, provider: action.item.id, items: action.item.models, page: 0 })
    return screen(menu)
  }

  async function choose(menu, action, publish) {
    if (menu.busy) return '正在处理，请稍候。'
    menu.busy = true
    try {
      let view
      try { view = await advance(menu, action) }
      catch { view = finish(menu, failed) }
      if (view.buttons.length && !valid(menu)) view = finish(menu, expired)
      const result = await publish(view)
      if (result?.status === 'failed') menus.delete(menu.key)
    } finally { menu.busy = false }
  }

  async function onClick({ bot, chatId, senderId, id, edit }) {
    const menu = menus.get(keyOf(bot.id, chatId, senderId))
    if (!menu || !valid(menu) || !menu.buttons) return expired
    if (!await admitMessage(menu.binding, menu.message, 'intake')) return expired
    const action = menu.actions?.find(a => a.id === id)
    if (!action) return expired
    return choose(menu, action, edit)
  }

  async function handle(event, ensure, binding) {
    const { message, source } = event
    const { chat, sender, command } = message
    const buttons = binding.transport.sendMenu
    const key = keyOf(chat.bot, chat.ref.id, sender.id)
    const reply = view => event.reply(numberedText(view))
    if (command?.name !== 'model' && command?.name !== 'effort') {
      const menu = menus.get(key)
      if (!menu || buttons || source.id !== menu.sourceId || !valid(menu)) return false
      const children = message.content.children
      if (children.length !== 1 || children[0].type !== 'text') return false
      const action = menu.actions.find(a => String(a.number) === message.text.trim())
      if (!action) return false
      await choose(menu, action, reply)
      return true
    }
    if (!source.writable) return true
    for (const [k, item] of menus) if (Date.now() >= item.expires) menus.delete(k)
    const record = await ensure()
    const menu = { record, buttons, binding, source, message, key, sourceId: source.id,
      stack: [], expires: Date.now() + ttlMs }
    menus.set(key, menu)
    let view
    try {
      if (command.name === 'effort') {
        const agent = await sessions.agent(record.sessionId)
        menu.original = agent.model.current()
        const { provider, model } = menu.original
        view = await efforts(menu, { provider, model })
      } else {
        const items = await catalog.listProviders(ctx)
        menu.stack.push({ title: '选择提供方', items, page: 0 })
        view = items.length ? screen(menu) : finish(menu, '暂无可用的提供方。')
      }
    } catch { view = finish(menu, failed) }
    const result = buttons && view.buttons.length ? await buttons(event, view) : await reply(view)
    if (result?.status === 'failed') menus.delete(key)
    return true
  }
  return { handle, onClick }
}
