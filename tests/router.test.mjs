import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include, { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { h } from '@deepseek-ai/cordis-plugin-im-core'

const tg = 'telegram:42'
const bots = [tg, 'weixin:first', 'weixin:second'].map(id => ({ id, selfId: id.split(':')[1] }))

async function run(root, check, model = 'mock') {
  const ctx = new Context()
  try {
    ctx.baseUrl = pathToFileURL(root).href + '/'
    for (const [key, value] of Object.entries({
      agents: { get() {} }, sessions: {}, sessionPersistence: { async stat() {} },
      attachments: {}, commands: {}, credentials: { async modifyRecord() {} }, satori: { bots }, bots,
    })) ctx.provide(key, value)
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    Object.defineProperty(ctx.loader, 'internal', { value: { version: 'v2', import: id => import(id) } })
    const path = join(root, 'cordis.yml')
    await writeFile(path, JSON.stringify([
      { name: '@deepseek-ai/dsh-storage' },
      { name: '@deepseek-ai/dsh-storage-json', config: { root } },
      { name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } },
      { name: '@deepseek-ai/dsh-im' },
      { name: '@deepseek-ai/dsh-im-connector' },
      { id: 'im-session-commands', name: '@deepseek-ai/dsh-im-session-commands' },
    ]))
    const example = await readFile(new URL('../examples/cordis.patch.yml', import.meta.url), 'utf8')
    const patches = parseEntryYaml(example.replace('<MODEL>', model).replaceAll('/srv/im', root)
      .replace('<BOT_ID>', bots[0].selfId).replace('<USER_ID>', 'a').replace('<SECOND_USER_ID>', 'b')
      .replace('<PRIVATE_CHAT_ID>', 'a').replace('<GROUP_CHAT_ID>', 'group'))
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href, patches } })
    await ctx.loader.await()
    const im = ctx.im
    const deliveries = [], replies = []
    im.sessions.deliver = async (target, input) => deliveries.push({ target, input })
    im.send = async (chat, text) => replies.push({ chat, text })
    // Already-mounted fake bots supply the transport; Connector still owns durable access and sources.
    const connector = ctx.imConnector
    assert.deepEqual(connector.platforms().sort(), ['telegram', 'weixin'])
    if (connector.list().length === 1) {
      for (const { id, selfId } of bots.slice(1)) {
        await connector.create({ platform: 'weixin', appId: selfId, secret: 'fixture', label: id,
          access: { writable: true, users: ['a', 'b'], chats: [] } })
      }
    }
    im.intake.release()
    async function send(id, chat, sender = 'a', text = '@ExampleBot hello', bot = bots[0], media = []) {
      const message = { id, chat: { id: chat, type: chat === 'group' ? 'group' : 'direct' },
        sender: { id: sender }, time: Date.now(), mentions: { self: text === '/new' || text.startsWith('@ExampleBot'), users: [] },
        content: h('message', h.text(text), ...media) }
      await im.intake.receive({ type: 'message', message, bot, event: { id } })
      await im.intake.idle()
      assert.equal(im.store.pending().length, 0)
    }
    await check({ send, deliveries, replies, connector, im })
  } finally {
    await ctx.fiber.dispose()
  }
}

test('Loader: chat isolation, command scope and durable restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-channels-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  let dm, group, fresh
  await run(root, async ({ send, deliveries, replies, connector, im }) => {
    await send('quiet', 'group', 'a', 'hello')
    const images = ['a', 'b'].map(src => h('img', { src }))
    await send('photo', 'group', 'a', '', bots[0], images.slice(0, 1))
    await send('album', 'group', 'b', '', bots[0], images)
    await send('file', 'group', 'a', '', bots[0], [h('file', { name: 'part.step', src: 'c' })])
    assert.equal(im.sessions.list().length, 0)
    assert.equal(deliveries.length, 0)
    const history = im.history.after(`${tg}|group`, 0, 10)
    assert.deepEqual(history.map(m => m.content.children.filter(el => el.type !== 'text').map(el => el.attrs.src)),
      [[], ['a'], ['a', 'b'], ['c']])
    await send('1', 'a')
    await send('2', 'group')
    await send('3', 'group', 'b')
    await send('4', 'a')
    await send('5', 'unknown')
    await send('6', 'group', 'unknown')
    await send('4', 'a')
    const ids = deliveries.map(d => d.target)
    ;[dm, group] = ids
    assert.notEqual(dm, group)
    assert.deepEqual(ids, [dm, group, group, dm])
    assert.equal(deliveries[2].input.content[0].sender.id, 'b')
    assert.equal(deliveries[2].input.media, true)
    for (const bot of bots.slice(1)) await send('1', 'a', 'a', 'hello', bot)
    assert.equal(new Set(deliveries.map(d => d.target)).size, 4)
    await send('7', 'group', 'b', '/new')
    assert.equal(replies.length, 1)
    await send('8', 'group')
    assert.equal(deliveries.length, 7)
    fresh = deliveries.at(-1).target
    assert.notEqual(fresh, group)
    const bot = connector.list().find(b => b.satoriId === tg)
    await connector.update(bot.id, { access: { ...bot.access, users: [] } })
    await send('9', 'group', 'other', '/new')
    await send('10', 'a')
    assert.equal(replies.length, 1)
    assert.equal(deliveries.length, 7)
    await connector.update(bot.id, { access: { ...bot.access, chats: [] } })
    await send('unrestricted', 'group', 'a', '/new')
    await send('open', 'unlisted')
    assert.equal(replies.length, 1)
    assert.equal(deliveries.length, 7)
    await connector.update(bot.id, { access: bot.access })
  })
  delete process.env.TELEGRAM_BOT_TOKEN
  await run(root, async ({ send, deliveries }) => {
    await send('11', 'group')
    await send('12', 'a')
    assert.deepEqual(deliveries.map(d => d.target), [fresh, dm])
  })
  await run(root, async ({ send, deliveries }) => {
    await send('13', 'a')
    assert.notEqual(deliveries[0].target, dm)
  }, 'other')
})
