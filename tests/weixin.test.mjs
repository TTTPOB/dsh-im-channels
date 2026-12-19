import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Satori, { Status, h } from '@deepseek-ai/cordis-plugin-im-core'
import { MessageItemType, MessageType, WeChatBot } from '@wechatbot/wechatbot'
import * as weixin from '../src/weixin/index.js'

const peer = 'same-user@im.wechat'
const access = { users: [peer], chats: [], writable: true }

async function mount(t, request) {
  const storageDir = await mkdtemp(join(tmpdir(), 'im-weixin-test-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(storageDir, { recursive: true, force: true })
  })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { hostname, pathname } = new URL(url)
    const path = pathname.split('/').at(-1)
    if (['notifystart', 'notifystop', 'getconfig', 'sendtyping'].includes(path)) return Response.json({})
    const result = await request(hostname.split('.')[0], path, init.body && JSON.parse(init.body), init.signal)
    return Response.json(result)
  })
  await ctx.plugin(Satori).await()
  const platforms = new Map()
  ctx.provide('imConnector', { registerPlatform(platform) {
    platforms.set(platform.id, platform)
    return () => platforms.delete(platform.id)
  } })
  const fiber = ctx.plugin(weixin, { storageDir })
  await fiber.await()
  const platform = platforms.get('weixin')
  async function start(id) {
    const appId = `${id}@im.bot`
    const credentials = { accountId: appId, userId: peer, token: id, baseUrl: `https://${id}.invalid` }
    const config = platform.adapterConfig({ id, appId, access }, {}, JSON.stringify(credentials))
    const run = ctx.plugin(platform.adapter, config)
    await run.await()
    const bot = ctx.bots.find(bot => bot.id === platform.satoriId(appId))
    assert.ok(bot)
    return { bot, run }
  }
  return { ctx, start, platform, fiber, platforms }
}

function wire(account, id = '1', more = []) {
  return {
    message_type: MessageType.USER, message_id: id, create_time_ms: 1234,
    from_user_id: peer, to_user_id: `${account}@im.bot`, context_token: `context-${account}-${id}`,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: '/new' } }, ...more],
  }
}

function pending(signal) {
  return new Promise((_, reject) => {
    signal.throwIfAborted()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

test('QR pairing binds the scanned account and rejects mismatched credentials or open access', async t => {
  const account = 'paired@im.bot'
  const url = 'https://example.invalid/qrcode'
  const { platform, fiber, platforms } = await mount(t, (_, path) => {
    if (path === 'get_bot_qrcode') return { qrcode: 'qr', qrcode_img_content: url }
    assert.equal(path, 'get_qrcode_status')
    return { status: 'confirmed', ilink_bot_id: account, ilink_user_id: peer, bot_token: 'synthetic' }
  })
  const notices = []
  const paired = await platform.provision({ signal: new AbortController().signal, notify: notice => notices.push(notice) })
  assert.equal(notices[0].url, url)
  assert.equal(paired.owner, peer)
  assert.equal(paired.appId, account)
  const bot = { id: 'pair', appId: paired.appId, access }
  assert.throws(() => platform.adapterConfig({ ...bot, appId: 'other' }, {}, paired.secret))
  assert.throws(() => platform.adapterConfig({ ...bot, access: {} }, {}, paired.secret))
  await fiber.dispose()
  assert.equal(platforms.size, 0)
})

test('two accounts keep distinct cursors and reply to the exact message, including after restart', { timeout: 6000 }, async t => {
  const calls = []
  const sent = []
  const ready = Promise.withResolvers()
  const resumed = Promise.withResolvers()
  const { ctx, start } = await mount(t, (account, path, body, signal) => {
    if (path === 'sendmessage') {
      sent.push({ account, ...body.msg })
      return { message_id: 'out' }
    }
    assert.equal(path, 'getupdates')
    calls.push([account, body.get_updates_buf])
    if (calls.length === 5) resumed.resolve()
    if (!body.get_updates_buf) return { msgs: [wire(account), wire(account, '2')], get_updates_buf: account }
    if (calls.length === 4) ready.resolve()
    return pending(signal)
  })
  const messages = new Map()
  ctx.on('satori/receive', session => {
    if (session.message.id === '1') messages.set(session.bot.id, session.message)
  })
  const a = await start('a')
  const b = await start('b')
  await ready.promise
  const first = messages.get(a.bot.id)
  assert.equal(first.content.children[0].attrs.content, '/new')
  assert.equal(first.chat.id, peer)
  assert.equal(first.sender.id, peer)
  assert.ok(!JSON.stringify(first).includes(wire('a').context_token))
  await a.run.dispose()
  const again = await start('a')
  await resumed.promise
  assert.deepEqual(calls.at(-1), ['a', 'a'])
  await assert.rejects(b.bot.send(first, 'wrong account'))
  await assert.rejects(b.bot.send({ chat: first.chat }, 'no context'))
  await assert.rejects(again.bot.send({ ...first, chat: { id: 'other', type: 'direct' } }, 'wrong user'))
  for (const bot of [again.bot, b.bot]) {
    const { chat, referrer } = messages.get(bot.id)
    await bot.send({ chat, referrer }, [h('quote', { id: '1' }), 'reply'])
  }
  assert.deepEqual(sent.map(msg => [msg.account, msg.to_user_id, msg.context_token]),
    ['a', 'b'].map(account => [account, peer, wire(account).context_token]))
})

test('the SDK retries a rejected durable receive without advancing the cursor and stops on expiration', { timeout: 6000 }, async t => {
  const cursors = []
  const received = []
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let qrRequested = false
  const { ctx, start } = await mount(t, (_, path, body) => {
    if (path !== 'getupdates') { qrRequested = true; return { errcode: -14 } }
    cursors.push(body.get_updates_buf)
    return cursors.length > 2 ? { errcode: -14 } : { msgs: [wire('a')], get_updates_buf: 'accepted' }
  })
  ctx.on('satori/receive', async session => {
    received.push(session.message.id)
    if (received.length === 1) {
      entered.resolve()
      await release.promise
      throw new Error('durable intake failed')
    }
  })
  const { bot } = await start('a')
  await entered.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cursors, [''])
  release.resolve()
  await bot.poll
  assert.deepEqual(received, ['1', '1'])
  assert.deepEqual(cursors, ['', '', 'accepted'])
  assert.equal(qrRequested, false)
  assert.equal(bot.status, Status.OFFLINE)
})

test('all attachments have independent, lazy, account-scoped media routes without CDN secrets', { timeout: 6000 }, async t => {
  const parts = ['image', 'file', 'image', 'voice', 'video'].map((kind, i) => ({
    type: MessageItemType[kind.toUpperCase()],
    [`${kind}_item`]: { media: { encrypt_query_param: `private-${i}` }, file_name: `${i}.bin` },
  }))
  const delivered = Promise.withResolvers()
  const sent = []
  const { ctx, start } = await mount(t, (_, path, body, signal) => {
    if (path === 'sendmessage') {
      sent.push(body.msg)
      return { message_id: String(sent.length) }
    }
    assert.equal(path, 'getupdates')
    if (body.get_updates_buf) return pending(signal)
    return { msgs: [wire('a', '1', parts)], get_updates_buf: 'ok' }
  })
  const downloads = t.mock.method(WeChatBot.prototype, 'downloadRaw', async media => Buffer.from(media.encrypt_query_param))
  ctx.on('satori/receive', session => delivered.resolve(session.message))
  const { bot } = await start('a')
  const message = await delivered.promise
  assert.equal(downloads.mock.callCount(), 0)
  assert.ok(!JSON.stringify(message).includes('private-'))
  const attachments = message.content.children.slice(1)
  assert.deepEqual(attachments.map(el => el.type), ['img', 'file', 'img', 'audio', 'video'])
  for (const [index, el] of attachments.entries()) {
    const response = await ctx.satori.handleInternalRoute(new Request(el.attrs.src))
    assert.equal(await response.text(), `private-${index}`)
  }
  t.mock.method(WeChatBot.prototype, 'upload', async ({ data, userId }) => {
    assert.equal(userId, peer)
    return { media: { encrypt_query_param: data.toString() }, encryptedFileSize: data.length }
  })
  await bot.send({ chat: message.chat, referrer: message.referrer }, [
    h('img', { src: 'data:image/png,first' }), h('file', { src: 'data:text/plain,second', name: 'doc.txt' }),
  ])
  assert.equal(sent[0].item_list[0].image_item.media.encrypt_query_param, 'first')
  assert.equal(sent[1].item_list[0].file_item.media.encrypt_query_param, 'second')
  assert.ok(sent.every(msg => msg.context_token === wire('a').context_token))
})
