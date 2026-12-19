import { h } from '@deepseek-ai/satori-element'

function content({ text, buttons }) {
  return [h.text(text), ...buttons.map(({ label, id }) => h('button', { type: 'action', id }, label))]
}

export async function sendMenu(event, view) {
  return event.reply(content(view))
}

export function installCallbacks(ctx, onClick) {
  return ctx.on('interaction/button', async ({ button }) => {
    if (button?.bot.platform !== 'telegram' || !button.id.startsWith('imsel:')) return
    // Satori emits this event without awaiting listeners. Claim the answer before the first await.
    button.defer()
    const { bot, chat, user, id, message } = button
    try {
      const hint = await onClick({
        bot, chatId: chat.id, senderId: user.id, id,
        edit(view) {
          // Match ConnectorTelegramBot.sendPayload: IM indexes by scoped ID, MTProto edits by raw ID.
          const handle = bot.handleOf(message, 'text', 'text')
          handle.parts[0].id = `${chat.id}:${message.id}`
          handle.parts[0].raw = { chat: chat.id, ids: [Number(message.id)] }
          return bot.edit(handle, content(view), { strategy: 'in-place' })
        },
      })
      await button.respond(hint ? { toast: { content: hint } } : {})
    } catch (error) {
      ctx.logger.warn('Telegram menu callback failed: %s', String(error))
      await button.respond({ toast: { type: 'error', content: '菜单操作失败，请重新打开菜单。' } })
    }
  })
}
