import * as commands from '@deepseek-ai/dsh-im-session-commands'

// The upstream plugin exposes its command handler only by registering an im/message listener.
// Capture that listener locally so unowned messages can continue to other routers without running it.
export async function sessionCommands(ctx, owner) {
  let handle
  const local = Object.create(ctx, { on: { value(event, listener, ...options) {
    if (event !== 'im/message') return ctx.on(event, listener, ...options)
    handle = listener
  } } })
  await commands.apply(local, commands.Config({ resettable: ['dispatcher', owner] }))
  if (!handle) throw Error('IM session command listener unavailable')
  return (event, rights) => {
    const input = { ...event, message: { ...event.message, addressed: true } }
    return withHelp(input, () => handle(input, async () => ({ kind: 'ignored' })), rights)
  }
}

export const builtins = {
  new: '开启新会话', stop: '停止当前任务', status: '查看会话状态', help: '查看可用命令',
  clear: '重置当前会话', compact: '压缩会话上下文',
}
export const models = { model: '选择提供方和模型', effort: '调整思考强度' }
export const collections = { collect: '开始收集消息', done: '提交收集内容，可附说明', cancel: '取消收集' }

export function custom(rights) {
  return { ...(rights.modelCommands === true && models), ...(rights.collect === true && collections) }
}

async function withHelp(event, next, rights) {
  if (event.message.command?.name !== 'help') return next()
  const reply = event.reply
  const extra = Object.entries(custom(rights)).map(([key, text]) => `/${key} — ${text}`)
  event.reply = (text, options) => {
    const lines = text.split('\n').filter(line => !line.startsWith('/') || rights.commands.includes(line.slice(1).split(' ')[0]))
    return reply([...lines, ...extra].join('\n'), options)
  }
  try { return await next() } finally { event.reply = reply }
}
