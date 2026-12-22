
export function inboxId(chatKey) {
  return `telegram-inbox:${chatKey}`
}

export function matchesInbox(source, chat) {
  return source.id === inboxId(chat.key) && source.bot === chat.bot && chat.bot.startsWith('telegram:') &&
    chat.ref.type === 'group' && source.chats?.length === 1 && source.chats[0] === chat.ref.id &&
    source.writable === false && !source.dispatch
}

export function assertInboxChannel(channel, chats) {
  // mtcute exposes a marked peer id, not the bare channel number in a t.me/c link.
  if (!/^-100\d{10}$/.test(channel) || Number(channel) >= -1000000000000 || chats.includes(channel)) {
    throw new Error('Use a marked Telegram channel ID outside the interactive chat list.')
  }
}

export function installInbox(ctx, bot, channel) {
  const key = `${bot}|${channel}`
  ctx.inject(['im'], scope => {
    // Channel authors can be anonymous. Only this exact bot and peer admit posts without a sender list.
    scope.effect(() => scope.im.sources.provide({ id: inboxId(key), bot, chats: [channel], writable: false, store: 'all' }))
    scope.on('im/before-send', async (draft, next) => {
      if (draft.chat !== key) return next()
      draft.drop = 'Collection inbox is read-only.'
    }, { prepend: true })
  })
}