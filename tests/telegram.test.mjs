import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { accountId, decodeMessages } from '@deepseek-ai/cordis-plugin-im-adapter-telegram'
import * as telegram from '../src/telegram/index.js'

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import Http from '@deepseek-ai/cordis-plugin-http'
import { createResourceFetcher } from '@deepseek-ai/cordis-plugin-im-core'

async function mount(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Http).await()
  const platforms = new Map()
  ctx.provide('telegram-store', {})
  ctx.provide('imConnector', {
    registerPlatform(platform) {
      platforms.set(platform.id, platform)
      return () => platforms.delete(platform.id)
    },
  })
  const fiber = ctx.plugin(telegram)
  await fiber.await()
  return { platform: platforms.get('telegram'), fiber, platforms, ctx }
}

test('local STEP reaches MTProto intact, with and without a quote', async t => {
  const { platform, ctx } = await mount(t)
  const dir = await mkdtemp(join(tmpdir(), 'im-upload-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const name = '零件 A.step'
  const data = Buffer.alloc(2801436, 0x35)
  data.write('ISO-10303-21;')
  await writeFile(join(dir, name), data)
  const src = pathToFileURL(join(dir, name)).href
  const fetch = createResourceFetcher(ctx)
  const signal = new AbortController().signal
  const sent = []
  const adapter = { client: {
    async uploadMedia(media) {
      assert.equal(media.fileName, name)
      assert.equal(media.fileSize, data.length)
      assert.equal(media.type, 'document')
      assert.ok(data.equals(media.file))
      return { fileId: 'uploaded-document' }
    },
    async sendMedia(peer, payload, options) {
      sent.push([peer, payload.file, options.replyTo])
      return { id: 8, date: new Date() }
    },
  } }
  const api = platform.adapter.prototype
  const resource = await api.upload.call(adapter, { kind: 'file', src, meta: { name } }, 'account', { fetch, signal })
  const payload = { kind: 'media', media: { type: resource.extra.type, file: resource.key }, callbacks: {}, text: '', entities: [] }
  const chat = { id: '123', type: 'direct' }
  for (const quote of ['123:7', undefined]) {
    await api.sendPayload.call(adapter, payload, { chat }, { quote, options: {} })
  }
  assert.deepEqual(sent, [[123, 'uploaded-document', 7], [123, 'uploaded-document', undefined]])
  await assert.rejects(ctx.http.post(src), /Method Not Allowed/)
})

const bot = { appId: '123', access: { users: ['1'], chats: ['1'], writable: true } }
const token = `${bot.appId}:synthetic`

test('Connector credentials select the same identity as the adapter and unload with the plugin', async t => {
  const env = { TELEGRAM_API_ID: '431', TELEGRAM_API_HASH: 'synthetic-hash' }
  t.mock.property(process, 'env', env)
  const { platform, fiber, platforms } = await mount(t)
  const config = platform.adapter.Config(platform.adapterConfig(bot, platform.options({}), token))
  assert.equal(config.apiId, Number(env.TELEGRAM_API_ID))
  assert.equal(config.apiHash, env.TELEGRAM_API_HASH)
  assert.equal(config.account.token, token)
  assert.equal(accountId(config.account), platform.satoriId(bot.appId))
  await fiber.dispose()
  assert.equal(platforms.size, 0)
})

test('managed bot imports the token once and updates grants without re-enabling it', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const records = []
  const connector = {
    registerPlatform: () => () => {},
    list: () => records,
    async create(input) {
      assert.equal(input.secret, token)
      records.push({ id: 'one', satoriId: `telegram:${input.appId}`, access: input.access, enabled: false })
    },
    async update(id, patch) { Object.assign(records.find(b => b.id === id), patch) },
  }
  ctx.provide('imConnector', connector)
  ctx.provide('telegram-store', {})
  t.mock.property(process, 'env', { TELEGRAM_API_ID: '431', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: token })
  const managed = { appId: bot.appId, users: ['1'], chats: ['1'] }
  const first = ctx.plugin(telegram, { bot: managed })
  await first.await()
  assert.deepEqual(records[0].access.chats, managed.chats)
  await first.dispose()
  delete process.env.TELEGRAM_BOT_TOKEN
  const chats = ['-123']
  await ctx.plugin(telegram, { bot: { ...managed, chats } }).await()
  assert.equal(records.length, 1)
  assert.equal(records[0].enabled, false)
  assert.deepEqual(records[0].access.chats, chats)
})

test('a bot cannot start with open access, mismatched credentials or missing MTProto settings', async t => {
  const env = { TELEGRAM_API_ID: '431', TELEGRAM_API_HASH: 'synthetic-hash' }
  t.mock.property(process, 'env', env)
  const { platform } = await mount(t)
  assert.throws(() => platform.satoriId('not-a-bot'))
  assert.throws(() => platform.adapterConfig({ ...bot, access: {} }, {}, token))
  assert.throws(() => platform.adapterConfig({ ...bot, appId: '456' }, {}, token), /bot ID/)
  env.TELEGRAM_API_ID = '1e2'
  assert.throws(() => platform.adapterConfig(bot, {}, token), /TELEGRAM_API_ID/)
  env.TELEGRAM_API_ID = '431'
  delete env.TELEGRAM_API_HASH
  assert.throws(() => platform.adapterConfig(bot, {}, token), /TELEGRAM_API_HASH/)
})

async function intake(t, inboxChannelId) {
  const { platform } = await mount(t)
  const received = []
  const adapter = {
    username: 'ExampleBot', selfId: bot.appId, id: `telegram:${bot.appId}`,
    ctx: { get: () => ({ sources: { get: id => id === `telegram-inbox:telegram:${bot.appId}|${inboxChannelId}` } }) },
    context: { parallel(session) { received.push(session.message) } },
    dispatch() {},
    fileUrl: id => `satori:telegram/${bot.appId}/file/${id}`,
  }
  return async (text, media = [null], type = 'chat', chatId = -42, reply = false, sender) => {
    const entities = text.startsWith('/')
      ? [{ _: 'messageEntityBotCommand', offset: 0, length: text.split(' ')[0].length }]
      : []
    if (text.startsWith('@')) entities.push({ _: 'messageEntityMention', offset: 0, length: text.split(' ')[0].length })
    const message = decodeMessages(adapter, media.map((item, index) => ({
      sender, isMention: false, replyToMessage: reply ? { id: 7, sender: { type: 'user', id: 123 } } : undefined,
      id: index + 1, chat: { type, id: chatId }, date: new Date(), media: item,
      text, textWithEntities: { text, entities },
    })))
    await platform.adapter.prototype.receive.call(adapter, { type: 'message', message })
    return received.pop()
  }
}

test('marked channel peers preserve anonymous authors, channel senders and slash text for other bots', async t => {
  const channel = -1000000000000 - 1234567890
  const receive = await intake(t, String(channel))
  for (const sender of [null, { type: 'anonymous', displayName: 'anonymous' }, { type: 'chat', id: channel }]) {
    const post = await receive('/new@OtherBot', [null], 'chat', channel, false, sender)
    assert.equal(post.chat.id, String(channel))
    assert.equal(post.chat.type, 'group')
    assert.equal(post.sender.id, sender?.id ? String(channel) : '')
    assert.equal(post.id, `${channel}:1`)
    assert.equal(post.content.children[0].children[0].attrs.content, '/new@OtherBot')
  }
  assert.equal(await receive('/new@OtherBot'), undefined)
})

test('only a distinct marked channel can be configured for anonymous admission', async () => {
  const ctx = new Context()
  try {
    for (const inboxChannelId of ['1234567890', '-42', '-1001234567890']) {
      await assert.rejects(telegram.apply(ctx, { bot: { appId: '123', users: ['1'], chats: ['-1001234567890'], inboxChannelId } }), /marked Telegram channel/)
    }
  } finally { await ctx.fiber.dispose() }
})

test('Telegram addresses direct replies and mentions, but not ordinary group messages', async t => {
  const receive = await intake(t)
  assert.equal((await receive('hello')).mentions.self, false)
  assert.equal((await receive('reply', [null], 'chat', -42, true)).mentions.self, true)
  assert.equal((await receive('@OtherBot hi')).mentions.self, false)
  assert.equal((await receive('@EXAMPLEBot hi')).mentions.self, true)
  assert.equal((await receive('hi', [null], 'user', 123)).mentions.self, true)
})

test('only commands for this Telegram bot reach IM as top-level slash commands', async t => {
  const receive = await intake(t)
  assert.equal(await receive('/new@OtherBot'), undefined)
  const group = await receive('/new@EXAMPLEbot keep args')
  assert.equal(group.mentions.self, true)
  assert.equal(group.content.children[0].attrs.content, '/new keep args')
  const direct = await receive('/new', [null], 'user')
  assert.equal(direct.content.children[0].attrs.content, '/new')
})

test('two chats can reuse a number and a reply still quotes the native Telegram ID', async t => {
  const receive = await intake(t)
  const group = await receive('group')
  const dm = await receive('private', [null], 'user', 123)
  assert.notEqual(group.id, dm.id)
  const { platform } = await mount(t)
  const sent = []
  const adapter = { config: {}, client: { async sendText(peer, _, { replyTo }) {
    sent.push([peer, replyTo])
    return { id: 7, date: new Date() }
  } } }
  const reply = (chat, quote) => platform.adapter.prototype.sendPayload.call(adapter,
    { kind: 'text', text: 'answer', callbacks: {}, entities: [] }, { chat }, { quote, options: {} })
  const a = await reply(group.chat, group.id)
  const b = await reply(dm.chat, dm.id)
  assert.notEqual(a.id, b.id)
  await assert.rejects(reply(dm.chat, group.id), /different chat/)
  assert.deepEqual(sent, [[Number(group.chat.id), 1], [Number(dm.chat.id), 1]])
})

test('Telegram albums and documents keep their caption, ordered downloads and filename', async t => {
  const receive = await intake(t)
  const photos = ['first', 'second'].map(fileId => ({ type: 'photo', fileId }))
  const album = await receive('/new@ExampleBot', photos)
  const [command, ...images] = album.content.children
  assert.equal(command.attrs.content, '/new')
  assert.deepEqual(images.map(image => image.attrs.src.split('/').pop()), photos.map(item => item.fileId))
  const file = { type: 'document', fileId: 'document', fileName: 'notes.pdf', fileSize: 100 }
  const document = await receive('read this', [file])
  const [caption, attachment] = document.content.children
  assert.equal(caption.children[0].attrs.content, 'read this')
  assert.equal(attachment.attrs.name, file.fileName)
  assert.equal(attachment.attrs.size, file.fileSize)
})
