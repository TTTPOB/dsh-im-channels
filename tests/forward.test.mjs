import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import TelegramBot from '@deepseek-ai/cordis-plugin-im-adapter-telegram'
import { Context } from '@deepseek-ai/cordis'
import * as telegram from 'dsh-im-channels/telegram'

const requireAdapter = createRequire(import.meta.resolve('@deepseek-ai/cordis-plugin-im-adapter-telegram'))
const { Message } = requireAdapter('@mtcute/core')

function native(id, message, fwdFrom, chatId = 42) {
  return new Message({
    _: 'message', id, message, date: 1800000000, fwdFrom,
    peerId: { _: 'peerChat', chatId }, fromId: { _: 'peerUser', userId: 1 },
  }, {
    user: id => ({ _: 'user', id, firstName: 'Alice' }),
    chat: id => ({ _: id === chatId ? 'chat' : 'channel', id, title: `News ${id}` }),
  })
}

function emitter() {
  const listeners = []
  return { add(fn) { listeners.push(fn) }, emit(value) { for (const fn of listeners) fn(value) } }
}

// Keep the adapter's real connect, subscription queue, decoding and receive paths offline.
async function mount(t) {
  let Adapter
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('telegram-store', {})
  ctx.provide('imConnector', { registerPlatform(platform) { Adapter = platform.adapter; return () => {} } })
  await ctx.plugin(telegram)
  t.mock.method(TelegramBot.prototype, 'createClient', () => ({
    onNewMessage: emitter(), onMessageGroup: emitter(), onConnectionState: emitter(),
    onCallbackQuery: emitter(), onError: emitter(),
    async start() { return { id: 123, username: 'ExampleBot' } }, async destroy() {},
  }))
  const received = []
  const errors = []
  const bot = Object.create(Adapter.prototype)
  const fields = {
    id: 'telegram:123', config: { account: { type: 'bot' } },
    storage: { async load() {}, async flush() {} },
    ctx: { get() {}, logger: { warn(...args) { errors.push(args) } } },
    session: data => data, online() {}, dispatch() {}, fileUrl: id => `satori:telegram/${id}`,
    context: { parallel(session) { received.push(session.message) } },
  }
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(bot, key, { value })
  await bot.connect()
  t.after(async () => {
    await bot.disconnect()
    assert.deepEqual(errors, [])
  })
  return { bot, received }
}

test('raw command and channel origin survive decoding without crossing chats or trusting pasted text', async t => {
  const { bot, received } = await mount(t)
  const text = '/new@ExampleBot  <test>\n '
  const date = 1700000000
  const post = native(7, text, { date, fromId: { _: 'peerChannel', channelId: 88 }, channelPost: 19 })
  const pasted = native(7, 'Forwarded from News 88', null, 43)
  bot.client.onNewMessage.emit(post)
  bot.client.onNewMessage.emit(pasted)
  await bot.run.intake
  const [first, second] = received
  assert.deepEqual(first.referrer.ingest, { text, forward: { name: 'News 88', date: date * 1000, messageId: 19 } })
  assert.equal(first.content.children[0].attrs.content, text.replace('@ExampleBot', '').trimEnd())
  assert.deepEqual(second.referrer.ingest, { text: pasted.text, forward: null })
})

test('album uses the first ID and first nonempty caption, preserving a private forward and media order', async t => {
  const { bot, received } = await mount(t)
  const messages = [native(11, '', { fromName: 'Hidden', date: 123 }), native(12, ' 📷\n  caption ')]
  const url = 'https://example.org/report?x=1&y=2'
  messages[1].raw.entities = [
    { _: 'messageEntityBold', offset: 1, length: 2 },
    { _: 'messageEntityTextUrl', offset: messages[1].text.indexOf('caption'), length: 7, url },
  ]
  for (const message of messages) Object.defineProperty(message, 'media', { value: { type: 'photo', fileId: String(message.id) } })
  bot.client.onMessageGroup.emit(messages)
  await bot.run.intake
  const [album] = received
  assert.equal(album.referrer.message, messages[0].id)
  assert.deepEqual(album.referrer.ingest, { text: messages[1].text, links: [url], forward: { name: 'Hidden', date: 123000 } })
  assert.deepEqual(album.content.children.slice(-2).map(node => node.attrs.src), messages.map(m => bot.fileUrl(m.media.fileId)))
})

test('reconnect isolates old callbacks; missing sender keeps available facts rather than guessing', async t => {
  const { bot, received } = await mount(t)
  const previous = bot.client
  await bot.disconnect()
  await bot.connect()
  const item = native(1, '', { date: 123, savedFromMsgId: 23 })
  Object.defineProperty(item, 'media', { value: { type: 'photo', fileId: '1' } })
  bot.client.onNewMessage.emit(item)
  previous.onNewMessage.emit(native(1, 'stale'))
  await bot.run.intake
  assert.deepEqual(received.map(m => m.referrer.ingest), [{ text: '', forward: { date: 123000, messageId: 23 } }])
})
