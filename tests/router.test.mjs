import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include, { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { AgentModel, modelSelectionProjectionDefinition as projection } from '@deepseek-ai/dsh-agent'
import { h } from '@deepseek-ai/cordis-plugin-im-core'

const tg = 'telegram:42'
const bots = [tg, 'weixin:first', 'weixin:second'].map(id => ({ id, selfId: id.split(':')[1] }))

async function run(root, check, model = 'mock', overrides = {}, inboxChannelId, connectorPolicy = true) {
  const ctx = new Context()
  const transports = overrides.policies ? [...bots, policyBot, sibling] : bots
  try {
    ctx.baseUrl = pathToFileURL(root).href + '/'
    for (const [key, value] of Object.entries({
      llm: {
        listProviders: () => [{ id: 'alt', name: 'Alternate' }],
        listModels: async () => [{ id: 'chat', name: 'Chat' }],
        resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'fast', name: 'Fast' }] } }),
        isModelInCatalog: async () => true,
        resolveCallConfig: async input => input,
      },
      sessionProjections: { getProjections: s => ({ values: { modelSelection: projection.wire.view(s.state) } }) },
      agents: { get() {} }, sessions: {}, sessionPersistence: { async stat() {} },
      attachments: {}, commands: {}, credentials: { async modifyRecord() {} }, satori: { bots: transports }, bots: transports,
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
    if (!connectorPolicy) {
      for (const patch of patches) if (patch.insert) patch.insert = patch.insert.filter(row => row.id !== 'im-connector-policy')
    }
    const route = patches.flatMap(p => p.insert ?? []).find(row => row.id === 'im-chat-router').config
    if (inboxChannelId) patches.flatMap(p => p.insert ?? []).find(row => row.id === 'im-connector-telegram').config.bot.inboxChannelId = inboxChannelId
    if (!connectorPolicy) route.defaults = []
    Object.assign(route, { attachmentMode: 'inline', batching: { textMs: 1 } }, overrides)
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href, patches } })
    await ctx.loader.await()
    const im = ctx.im
    const deliveries = [], replies = []
    const deliver = im.sessions.deliver.bind(im.sessions)
    im.sessions.deliver = async (target, input) => deliveries.push({ target, input })
    const publish = im.send.bind(im)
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
    async function send(id, chat, sender = 'a', text = '@ExampleBot hello', bot = bots[0], media = [], name, mentioned) {
      const message = { id, chat: { id: chat, ...(name && { name }), type: chat === 'group' || chat.startsWith('-') ? 'group' : 'direct' },
        sender: { id: sender }, time: Date.now(), mentions: { self: mentioned ?? (text.startsWith('/') || text.startsWith('@ExampleBot')), users: [] },
        content: h('message', h.text(text), ...media) }
      await im.intake.receive({ type: 'message', message, bot, event: { id } })
      await im.intake.idle()
      if (!overrides.batching) await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(im.store.pending().length, 0)
    }
    async function open(id, source, events = [], initial = { provider: route.provider, model: route.model }) {
      const session = { id, state: events.reduce(projection.apply, projection.init()), append(type, data) {
        this.state = projection.apply(this.state, { type, data })
        events.push({ type, data })
      } }
      const agent = { session, model: new AgentModel(() => session.state, session, initial) }
      await ctx.serial('agent/created', { agent, source })
      return agent
    }
    await check({ ctx, deliver, publish, send, deliveries, replies, connector, im, open, route })
  } finally {
    await ctx.fiber.dispose()
  }
}

test('Loader: menu selections survive replay, /new initializes a fresh route even with commands disabled', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-menu-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  const events = []
  let id
  const wx = bots[1]
  const options = { initialEffort: 'quiet' }
  await run(root, async ({ send, deliveries, replies, im, open, route }) => {
    await send('1', 'a', 'a', '/model', wx)
    id = im.sessions.list()[0].sessionId
    const agent = await open(id, 'startup', events)
    assert.deepEqual(agent.model.current(), { provider: route.provider, model: route.model, reasoningEffort: options.initialEffort })
    im.sessions.agent = async target => { assert.equal(target, id); return agent }
    await send('2', 'a', 'a', '1', wx)
    await send('3', 'a', 'a', '1', wx)
    assert.equal(events.length, 1)
    await send('4', 'a', 'a', '1', wx)
    assert.equal(events.length, 2)
    assert.equal(deliveries.length, 0)
    assert.equal(replies.length, 4)
    await send('5', 'a', 'a', 'hello', wx)
    assert.equal(deliveries.length, 1)
  }, 'mock', options)
  await run(root, async ({ send, im, open, route }) => {
    const selection = { provider: 'alt', model: 'chat', reasoningEffort: 'fast' }
    const resumed = await open(id, 'resume', events)
    assert.deepEqual(resumed.model.current(), selection)
    const fallback = { provider: route.provider, model: route.model }
    for (const history of [
      [{ type: 'model/selection', data: fallback }],
      [{ type: 'request/header', data: { header: { config: fallback } } }],
      [{ type: 'model/selection', data: selection }],
    ]) {
      await open(id, 'startup', history)
      assert.equal(history.length, 1)
    }
    const untouched = []
    await open(id, 'resume', untouched)
    await open('ordinary-web', 'startup', untouched)
    await open(id, 'startup', untouched, selection)
    await open(id, 'startup', untouched, { ...fallback, reasoningEffort: 'explicit' })
    assert.deepEqual(untouched, [])
    await send('6', 'a', 'a', '/new', wx)
    const next = im.sessions.list()[0].sessionId
    assert.notEqual(next, id)
    const fresh = await open(next, 'startup')
    assert.deepEqual(fresh.model.current(), { ...fallback, reasoningEffort: options.initialEffort })
  }, 'mock', { ...options, modelCommands: false })
})

test('Loader: IM sessions join their native workspace and keep a manual rename on resume', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sidebar-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  await run(root, async ({ ctx, im, send, open, route }) => {
    const members = new Set(), titles = new Map()
    const workspace = { sessionIds: [], attachSession(id) { members.add(id) } }
    ctx.provide('workspaceRegistry', {
      create(cwd) { assert.equal(cwd, route.cwd); return workspace }, archivedSessionIds: [],
    })
    ctx.sessions.get = () => undefined
    ctx.provide('sessionTitle', {
      get: s => titles.get(s.id), rename: (s, title) => titles.set(s.id, title),
    })
    await ctx.loader.await()
    const groupName = 'Test group'
    await send('g', 'group', 'a', '@ExampleBot hi', bots[0], [], groupName)
    const id = im.sessions.list()[0].sessionId
    await open(id, 'startup')
    assert.ok(members.has(id))
    assert.equal(titles.get(id), `Telegram · ${groupName}`)
    titles.set(id, 'My custom title')
    await open(id, 'resume')
    assert.equal(titles.get(id), 'My custom title')
    for (const bot of bots.slice(1)) await send('wx', 'a', 'a', 'hello', bot)
    for (const record of im.sessions.list().slice(1)) await open(record.sessionId, 'startup')
    await open('unrelated', 'startup')
    assert.equal(members.size, 3)
    assert.equal(new Set(titles.values()).size, 3)
    assert.ok([...titles.values()].slice(1).every(title => /^微信 · 私聊 \d+$/.test(title)))
  })
})

test('Loader: backfill persisted IM sessions, skipping uncreated generations and already attached agents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-backfill-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  await run(root, async ({ send }) => {
    await send('dm', 'a', 'a', 'hello', bots[0], [], 'Contact')
    await send('group', 'group')
    await send('wx', 'a', 'a', 'hello', bots[1])
  })
  await run(root, async ({ ctx, im, open }) => {
    const [dm, group, wx] = im.sessions.list()
    const opened = [], titles = new Map()
    const workspace = { sessionIds: [group.sessionId], attachSession(id) {
      if (!this.sessionIds.includes(id)) this.sessionIds.push(id)
    } }
    ctx.sessions.get = () => undefined
    ctx.sessionPersistence.stat = async id => id === wx.sessionId ? undefined : { size: 1 }
    im.sessions.agent = async id => { opened.push(id); return open(id, 'resume') }
    ctx.provide('workspaceRegistry', { create: () => workspace, archivedSessionIds: [] })
    ctx.provide('sessionTitle', { get: s => titles.get(s.id), rename: (s, title) => titles.set(s.id, title) })
    await ctx.loader.await()
    await t.waitFor(() => assert.equal(titles.get(dm.sessionId), 'Telegram · Contact'))
    assert.deepEqual(workspace.sessionIds, [group.sessionId, dm.sessionId])
    assert.deepEqual(opened, [dm.sessionId])
  })
})

test('Loader: help extends the official response and respects disabled model menus', async t => {
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  for (const modelCommands of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), 'dsh-help-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    await run(root, async ({ send, replies, deliveries }) => {
      await send('help', 'group', 'a', '/help')
      assert.equal(replies.length, 1)
      for (const name of ['stop', 'new', 'help', 'clear', 'status', 'compact', 'collect', 'done', 'cancel']) {
        assert.ok(replies[0].text.includes('/' + name), name)
      }
      for (const name of ['model', 'effort']) assert.equal(replies[0].text.includes('/' + name), modelCommands)
      assert.equal(deliveries.length, 0)
    }, 'mock', { modelCommands })
  }
})

test('Loader: channel posts use an isolated read-only session, never menus, commands or interactive batching', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-inbox-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  const channel = '-1001234567890', key = `${tg}|${channel}`
  const options = { attachmentMode: 'workspace', batching: { textMs: 1000 } }
  let sessionId
  await run(root, async ({ send, im, ctx, deliveries, replies, publish }) => {
    const paths = []
    ctx.attachments.saveFile = async ({ data }) => ({ name: 'note.pdf', bytes: data.length, attachmentId: 'file' })
    const services = {
      workingDirectory: { ensure: async () => root },
      fs: { resolve: name => join(root, name), writeBytes: async path => paths.push(path), processPath: target => target },
    }
    im.agentHost.open = async () => ({ ctx: { get: name => services[name] } })
    await send('post', channel, '', 'saved article', bots[0], [h('file', { src: 'data:application/pdf;base64,QUJD' })])
    await send('cmd', channel, channel, '/new')
    await send('menu', channel, 'a', '/model')
    await send('collect', channel, '', '/collect')
    await send('last', channel, '', 'another article')
    await send('post', channel, '', 'saved article')
    await send('unknown', '-1001234567891', '', 'wrong peer')
    await send('stranger', 'a', '', 'wrong sender')
    await send('foreign', channel, '', 'wrong bot', { id: 'telegram:88', selfId: '88' })
    await t.waitFor(() => assert.equal(deliveries.length, 5))
    assert.deepEqual(replies, [])
    assert.equal(im.sessions.list().length, 1)
    const [record] = im.sessions.list()
    sessionId = record.sessionId
    assert.deepEqual(record.bindings, [{ chat: key, home: true, writable: false }])
    assert.equal(record.parent, undefined)
    assert.deepEqual(deliveries.map(d => d.input.content.map(m => m.text.split('\n')[0])),
      [['saved article'], ['/new'], ['/model'], ['/collect'], ['another article']])
    assert.ok(deliveries.every(d => d.target === sessionId && !d.input.media && d.input.header.startsWith('IM delivery: immediate')))
    assert.equal(paths.length, 1)
    assert.ok(deliveries[0].input.header.includes(paths[0]))
    assert.equal(im.history.latest(`${tg}|-1001234567891`), undefined)
    assert.equal(im.history.latest('telegram:88|' + channel), undefined)
    assert.equal(im.history.latest(`${tg}|a`), undefined)
    const blocked = await publish(key, 'not sent')
    assert.equal(blocked.dropped, true)
    await send('normal', 'a', 'a', '/collect')
    assert.equal(replies.length, 1)
    assert.equal(im.sessions.list().length, 2)
    assert.equal(im.sessions.get(`conversation:${tg}|a`).bindings[0].writable, true)
  }, 'mock', options, channel)
  await run(root, async ({ send, deliveries }) => {
    await send('last', channel, '', 'another article')
    await send('fresh', channel, channel, 'fresh')
    await t.waitFor(() => assert.equal(deliveries.length, 1))
    assert.equal(deliveries[0].target, sessionId)
    assert.equal(deliveries[0].input.content[0].text, 'fresh')
  }, 'mock', options, channel)
})

test('Loader: async channel survives disk restart and preset change alongside immediate DMs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-async-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  const chat = '-1001234567890'
  const route = { bot: tg, chat, mode: 'async', debounceMs: 500, agentPreset: 'first' }
  await run(root, async ({ send, deliveries }) => {
    await send('post', chat, '', '/new')
    await send('dm', 'a', 'a', 'now')
    await t.waitFor(() => assert.equal(deliveries.length, 1))
    assert.equal(deliveries[0].input.content[0].text, 'now')
  }, 'mock', { routes: [route] }, chat)
  await run(root, async ({ im, deliveries, replies }) => {
    await t.waitFor(() => assert.equal(deliveries.length, 1))
    const { target, input } = deliveries[0]
    assert.equal(im.sessions.get(target).composition.agentPreset, 'second')
    assert.deepEqual(im.sessions.get(target).bindings, [{ chat: `${tg}|${chat}`, home: true, writable: false }])
    assert.match(input.content[0].text, /^IM delivery: async/)
    assert.equal(JSON.parse(input.content[0].text.split('\n').at(-1)).text, '/new')
    assert.deepEqual(replies, [])
  }, 'mock', { routes: [{ ...route, agentPreset: 'second' }] }, chat)
})

test('Loader: nine Weixin images stage in order without model image blocks; silent groups stay in history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-stage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  await run(root, async ({ ctx, im, deliver, send }) => {
    const turns = [], attempts = [], writes = []
    let busy = 0, peak = 0
    const policy = { mode: 'workspace-write' }
    const session = {}
    const services = {
      workingDirectory: { ensure: async () => root },
      sandboxPolicy: { resolve: input => input.session === session ? policy : undefined },
      fs: {
        sandboxMode: 'workspace-write', resolve: (name, { cwd }) => join(cwd, name), processPath: path => path,
        async writeBytes(path, data, expected, signal, actual) {
          if (actual !== policy) throw Error('missing policy')
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, data, { signal })
          writes.push(path)
        },
      },
    }
    im.sessions.deliver = deliver
    ctx.agents.withInitiator = (_, fn) => fn()
    ctx.sessions.flush = async () => true
    const agent = { session, ctx: { get: name => services[name] }, followup: message => turns.push(message) }
    im.agentHost.open = async () => agent
    ctx.attachments.saveFile = async ({ data }) => {
      const n = Number(Buffer.from(data).toString())
      attempts.push(n)
      peak = Math.max(peak, ++busy)
      try {
        await new Promise(resolve => setTimeout(resolve, n === 1 ? 45 : 3))
        if (n === 4 && attempts.filter(i => i === 4).length === 1) throw Error('temporary failure')
        return { name: `image-${n}.jpg`, bytes: data.length, attachmentId: String(n) }
      } finally { busy-- }
    }
    const image = n => h('img', { src: `data:image/jpeg;base64,${Buffer.from(String(n)).toString('base64')}` })
    await send('quiet', 'group', 'a', '', bots[0], [image(99)])
    assert.equal(im.history.latest(`${tg}|group`).seq, 1)
    await send('start', 'a', 'a', '/collect', bots[1])
    for (let n = 1; n <= 9; n++) await send(String(n), 'a', 'a', '', bots[1], [image(n)])
    assert.deepEqual(attempts, [])
    await send('done', 'a', 'a', '/done', bots[1])
    await t.waitFor(() => assert.equal(turns.length, 1))
    assert.deepEqual(turns[0].content.map(b => b.type), ['text'])
    const text = turns[0].content[0].text
    assert.equal(peak, 3)
    assert.equal(attempts.length, 9)
    assert.equal(writes.length, 8)
    const labels = Array.from(text.matchAll(/\[图片 #(\d+\.1)\]/g), m => m[1])
    assert.deepEqual(labels, Array.from({ length: 9 }, (_, i) => `${i + 2}.1`))
    const paths = Array.from(text.matchAll(/^#(\d+\.1) (".*")$/gm), m => [m[1], JSON.parse(m[2])])
    assert.deepEqual(paths.map(([id]) => id), labels.filter((_, i) => i !== 3))
    for (const [id, path] of paths) assert.equal(await readFile(path, 'utf8'), String(parseInt(id) - 1))
    assert.match(text, /read_image/)
    const retry = await im.media.readFile(`${bots[1].id}|a`, labels[3])
    assert.equal(Buffer.from(retry.data).toString(), '4')
    await send('album', 'a', 'a', '', bots[0], Array.from({ length: 9 }, (_, i) => image(i + 1)))
    await t.waitFor(() => assert.equal(turns.length, 2))
    assert.deepEqual(turns[1].content.map(b => b.type), ['text'])
    const album = turns[1].content[0].text
    assert.deepEqual(Array.from(album.matchAll(/^#(1\.\d) /gm), m => m[1]),
      Array.from({ length: 9 }, (_, i) => `1.${i + 1}`))
    assert.match(album, /first image/)
    assert.equal(writes.length, 17)
  }, 'mock', { attachmentMode: 'workspace', attachmentConcurrency: 3, batching: { singleMediaMs: 1, multiMediaMs: 10 } })
})

test('Loader: two automatic photos enter a single native Agent followup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-photos-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  await run(root, async ({ ctx, im, deliver, send }) => {
    const turns = []
    im.sessions.deliver = deliver
    ctx.agents.withInitiator = (_, fn) => fn()
    ctx.sessions.flush = async () => true
    im.agentHost.open = async () => ({ session: {}, followup: message => turns.push(message) })
    im.media.admit = async refs => refs.map(ref => ({ image: { type: 'image', id: ref.id } }))
    await send('1', 'a', 'a', 'before', bots[0], [h('img', { src: 'one' })])
    await send('2', 'a', 'a', 'after', bots[0], [h('img', { src: 'two' })])
    await t.waitFor(() => assert.equal(turns.length, 1))
    assert.deepEqual(turns[0].content.map(block => block.type), ['text', 'image', 'image'])
    assert.match(turns[0].content[0].text, /before.*after/s)
  }, 'mock', { batching: { singleMediaMs: 150, multiMediaMs: 160 } })
})

test('Loader: recover collected group photos and automatic DMs without replaying commands', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-batch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  const options = { batching: { textMs: 100, slowGapMs: 2000 } }
  const photo = src => [h('img', { src })]
  await run(root, async ({ send, deliveries }) => {
    await send('c', 'group', 'a', '/collect')
    await send('p', 'group', 'a', '', bots[0], photo('one'))
    await send('foreign', 'group', 'b', 'unrelated')
    await send('q', 'group', 'a', 'caption', bots[0], photo('two'))
    await send('repeat', 'group', 'a', '/collect')
    await send('x', 'a', 'a', 'first', bots[1])
    await send('y', 'a', 'a', 'second', bots[1])
    assert.deepEqual(deliveries, [])
  }, 'mock', options)
  await run(root, async ({ send, deliveries, im }) => {
    await send('done', 'group', 'a', '/done compare')
    await t.waitFor(() => assert.equal(deliveries.length, 2))
    const group = deliveries.find(d => d.input.content[0].chat.bot === tg)
    assert.equal(group.input.mode, 'followup')
    assert.equal(group.input.media, true)
    assert.deepEqual(group.input.content.map(m => m.text), ['[image]', 'caption\n[image]', 'compare'])
    assert.deepEqual(group.input.content.slice(0, 2).map(m => m.content.children.at(-1).attrs.src), ['one', 'two'])
    assert.deepEqual(deliveries.find(d => d !== group).input.content.map(m => m.text), ['first', 'second'])
    await send('start', 'a', 'a', '/collect', bots[1])
    await send('menu', 'a', 'a', '/model', bots[1])
    await send('choice', 'a', 'a', '0', bots[1])
    await send('kept', 'a', 'a', 'keep', bots[1])
    await send('finish', 'a', 'a', '/done', bots[1])
    await t.waitFor(() => assert.equal(deliveries.length, 3))
    assert.deepEqual(deliveries.at(-1).input.content.map(m => m.text), ['keep'])
    await send('another', 'group', 'a', '/collect')
    await send('drop', 'group', 'a', 'drop')
    await send('cancel', 'group', 'a', '/cancel')
    await send('late', 'group', 'a', '/done')
    assert.ok(im.history.get(`${tg}|drop`))
    await send('old', 'a', 'a', 'old')
    await send('reset', 'a', 'a', '/new')
    await send('new', 'a', 'a', 'new')
    await t.waitFor(() => assert.equal(deliveries.length, 4))
    assert.deepEqual(deliveries.at(-1).input.content.map(m => m.text), ['new'])
  }, 'mock', options)
})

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

const policyBot = { id: 'example:bot', selfId: 'bot' }
const sibling = { id: 'example:bot-2', selfId: 'bot-2' }
const policy = { platform: 'example', source: 'fixture:one', service: 'examplePolicy' }
const source = { id: policy.source, bot: policyBot.id, writable: true }

async function policyFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-policy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'test', TELEGRAM_BOT_TOKEN: `${bots[0].selfId}:test`,
  })
  return (check, policies = [policy], routes = [], connectorPolicy = true) => run(root, async fixture => {
    const { ctx, im, send, deliver } = fixture
    im.sessions.deliver = deliver
    ctx.agents.withInitiator = (_, fn) => fn()
    ctx.sessions.flush = async () => true
    const turns = [], escaped = []
    im.agentHost.open = async ({ sessionId }) => ({ session: {}, followup(message) {
      turns.push({ sessionId, message, trigger: im.sessions.trigger(sessionId) })
    } })
    ctx.on('im/message', async ({ message }, next) => { escaped.push(message.key); return next() })
    const receive = (id, text, sender = 'a') => send(id, 'group', sender, text, policyBot, [], undefined, false)
    await check({ ...fixture, turns, escaped, receive })
  }, 'mock', { policies, routes, batching: { textMs: 150 } }, undefined, connectorPolicy)
}

test('Loader: policy platforms never fall through on source mismatch, missing service, self or dispatch', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, escaped, replies, route }) => {
    let remove = im.sources.provide(source)
    await receive('missing', '/new')
    const checks = []
    ctx.provide(policy.service, {
      async admit({ message }) { checks.push(message.key); return true },
      async command() { return false }, async beforeDeliver() {},
    })
    // The IM intake normally filters self messages before the router sees them.
    const original = im.history.get(`${policyBot.id}|missing`)
    const message = { ...original, sender: { id: policyBot.selfId, self: true } }
    const event = { message, source: im.sources.get(source.id), reply: () => assert.fail('self command executed') }
    const result = await ctx.waterfall('im/message', event, () => assert.fail('self escaped'))
    assert.equal(result.kind, 'ignored')
    remove()
    remove = im.sources.provide({ ...source, id: `${source.id}:extra` })
    await receive('prefix', '/new')
    await receive('plain', 'hello')
    remove()
    const { agentPreset, provider, model, cwd } = route
    im.sources.provide({ ...source, dispatch: { agentPreset, provider, model, cwd } })
    await receive('dispatch', '@ExampleBot hello')
    assert.deepEqual(checks, [])
    assert.deepEqual(escaped, [])
    assert.deepEqual(replies, [])
    assert.deepEqual(im.sessions.list(), [])
  }, [policy, { ...policy, platform: 'other', source: `${source.id}:extra` }])
})

test('Loader: policy sees ordinary messages and commands before only /stop and /new can run', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, escaped, replies, turns }) => {
    im.sources.provide(source)
    const seen = [], stopped = []
    ctx.provide(policy.service, {
      async admit({ message }) { return message.sender.id !== 'denied' },
      async command({ message, reply }) {
        seen.push(message.text)
        if (message.sender.id !== 'handled') return false
        await reply('handled')
        return true
      },
      async beforeDeliver() {},
    })
    await receive('start', 'not addressed')
    await t.waitFor(() => assert.equal(turns.length, 1))
    const { sessionId, message } = turns[0]
    assert.match(message.content[0].text, /not addressed/)
    im.agentHost.live = id => ({ status: 'running', cancel: () => stopped.push(id) })
    await receive('deny', '/new', 'denied')
    await receive('handled', '/new', 'handled')
    const ignored = ['/help', '/clear', '/model', '/collect', '/unknown']
    for (const text of ignored) await receive(text.slice(1), text)
    assert.deepEqual(replies.map(r => r.text), ['handled'])
    assert.equal(im.sessions.list()[0].sessionId, sessionId)
    await receive('stop', '/stop')
    assert.deepEqual(stopped, [sessionId])
    await receive('reset', '/new')
    assert.notEqual(im.sessions.list()[0].sessionId, sessionId)
    assert.deepEqual(seen, ['not addressed', '/new', ...ignored, '/stop', '/new'])
    assert.deepEqual(escaped, [])
  })
})

test('Loader: policy batches by sender, rewrites one native followup and keeps its last trigger', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, turns, escaped }) => {
    im.sources.provide(source)
    const before = [], after = [], order = []
    const replacement = [{ type: 'text', text: 'replacement' }]
    await ctx.plugin(class Policy extends Service {
      constructor(ctx) { super(ctx, policy.service) }
      async admit({ message, phase }) { order.push([phase, message.text]); return true }
      async command() { return false }
      async beforeDeliver(event) {
        before.push({ ...event, count: turns.length })
        return { content: replacement }
      }
      async afterDeliver(event) { after.push({ ...event, count: turns.length }) }
    })
    await receive('one', 'first')
    await receive('other', 'separate', 'b')
    await receive('two', 'last')
    await t.waitFor(() => assert.equal(after.length, 2))
    assert.deepEqual(escaped, [])
    assert.equal(turns.length, 2)
    assert.equal(new Set(turns.map(turn => turn.sessionId)).size, 1)
    assert.equal(turns[0].sessionId, im.sessions.get(`conversation:${policyBot.id}|group`).sessionId)
    for (const [key, texts] of [['one', ['first', 'last']], ['other', ['separate']]]) {
      const id = `${policyBot.id}|${key}`
      const pre = before.find(e => e.id === id), post = after.find(e => e.id === id)
      const index = turns.findIndex(turn => turn.trigger?.text === texts.at(-1))
      assert.notEqual(index, -1, `No native followup quoting ${texts.at(-1)}`)
      const { sessionId, message } = turns[index]
      assert.deepEqual(message.content, replacement)
      assert.ok(pre.count <= index && post.count > index)
      for (const event of [pre, post]) {
        assert.equal(event.sessionId, sessionId)
        assert.equal(event.messageId, message.id)
        assert.equal(event.source.id, source.id)
        assert.deepEqual(event.content.map(m => m.text), texts)
        assert.equal(event.content[0].key, id)
      }
      for (const text of texts) assert.deepEqual(order.filter(item => item[1] === text), [['intake', text], ['flush', text]])
    }
  })
})

for (const mode of ['immediate', 'async']) {
  test(`Loader: ${mode} filters revoked messages and recovers only the delivered subset for acknowledgement`, async t => {
    const boot = await policyFixture(t)
    const routes = mode === 'async' ? [asyncGroup] : []
    const before = [], after = [], received = [], checks = []
    let revoked = false
    const spec = rewrite({ async: true }, {
      async admit({ message, phase }) {
        if (phase === 'intake') return true
        checks.push(message.text)
        return !after.length && (!revoked || !message.text.startsWith('withdrawn'))
      },
      async beforeDeliver(event) {
        before.push(event)
        return { content: [{ type: 'text', text: event.content.map(m => m.text).join('+') }] }
      },
      async afterDeliver(event) {
        after.push(event)
        if (after.length === 1) throw Error('ack unavailable until restart')
      },
    })
    await boot(async ({ ctx, im, receive, turns }) => {
      im.sources.provide(source)
      ctx.provide(policy.service, spec)
      await receive('reject', 'withdrawn entirely', 'b')
      await receive('first', 'withdrawn head')
      await receive('middle', 'kept')
      await receive('last', 'withdrawn tail')
      if (mode === 'async') await t.waitFor(() => assert.equal(new Set(checks).size, 4))
      revoked = true
      await t.waitFor(() => assert.equal(after.length, 1))
      received.push(...turns)
    }, [policy], routes)
    const count = checks.length
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    await boot(async ({ ctx, im, turns }) => {
      im.sources.provide(source)
      ctx.provide(policy.service, spec)
      await t.waitFor(() => {
        t.mock.timers.tick(60000)
        assert.equal(after.length, 2)
      })
      assert.deepEqual(turns, [])
    }, [policy], routes)
    assert.equal(checks.length, count)
    assert.equal(received.length, 1)
    assert.equal(received[0].message.content[0].text, 'kept')
    assert.equal(received[0].trigger.text, 'kept')
    assert.equal(before.length, 1)
    for (const event of [...before, ...after]) {
      assert.equal(event.id, `${policyBot.id}|first`)
      assert.equal(event.messageId, received[0].message.id)
      assert.deepEqual(event.content.map(m => m.text), ['kept'])
    }
  })
}

test('Loader: policy retries preparation, delivery and acknowledgement without duplicate followup', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, turns, deliver, replies }) => {
    im.sources.provide(source)
    const events = []
    ctx.provide(policy.service, {
      async admit() { return true }, async command() { return false },
      async beforeDeliver({ messageId }) {
        events.push(['before', messageId])
        if (events.length === 1) throw Object.assign(Error('prepare failed'), { permanent: true })
      },
      async afterDeliver({ messageId }) {
        events.push(['after', messageId])
        if (events.filter(([name]) => name === 'after').length === 1) throw Error('ack failed')
      },
    })
    let attempts = 0
    im.sessions.deliver = async (...args) => {
      if (++attempts === 1) throw Error('delivery unavailable')
      await deliver(...args)
    }
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    await receive('retry', 'retry me')
    await t.waitFor(() => {
      t.mock.timers.tick(60000)
      assert.equal(events.filter(([name]) => name === 'after').length, 2)
    })
    assert.equal(turns.length, 1)
    const id = turns[0].message.id
    assert.deepEqual(events, ['before', 'before', 'before', 'after', 'after'].map(name => [name, id]))
    assert.equal(attempts, 2)
    assert.deepEqual(replies, [])
  })
})

test('Loader: switching policy sources in one chat never mixes sender batches', async t => {
  const boot = await policyFixture(t)
  const second = { ...policy, source: 'fixture:two' }
  await boot(async ({ ctx, im, receive, turns }) => {
    const batches = []
    ctx.provide(policy.service, {
      async admit() { return true }, async command() { return false },
      async beforeDeliver({ source, content }) { batches.push([source.id, content.map(m => m.text)]) },
    })
    const withdraw = im.sources.provide(source)
    await receive('one', 'original')
    withdraw()
    im.sources.provide({ ...source, id: second.source })
    await receive('two', 'changed')
    im.sources.provide(source)
    await t.waitFor(() => assert.equal(turns.length, 2))
    assert.deepEqual(batches.sort(), [[source.id, ['original']], [second.source, ['changed']]])
    assert.equal(turns[0].sessionId, turns[1].sessionId)
  }, [policy, second])
})

test('Loader: a replacement source can revoke an already queued policy sender or chat', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, turns, send }) => {
    const prepared = []
    ctx.provide(policy.service, {
      async admit() { return true }, async command() { return false },
      async beforeDeliver({ content }) { prepared.push(content.map(m => m.text)) },
    })
    const withdraw = im.sources.provide(source)
    await receive('one', 'revoked')
    await send('other', 'other-chat', 'b', 'revoked chat', policyBot)
    withdraw()
    im.sources.provide({ ...source, users: ['b'], chats: ['group'] })
    await receive('two', 'still allowed', 'b')
    await t.waitFor(() => assert.equal(turns.at(-1)?.trigger.text, 'still allowed'))
    assert.deepEqual(prepared, [['still allowed']])
    assert.equal(turns.length, 1)
  })
})

test('Loader: replacing the policy service during preparation invalidates its pending rewrite', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, turns }) => {
    im.sources.provide(source)
    class Policy extends Service {
      constructor(ctx) { super(ctx, policy.service) }
      async admit() { return true }
      async command() { return false }
      async beforeDeliver() { return { content: [{ type: 'text', text: 'current' }] } }
    }
    const previous = await ctx.plugin(class Previous extends Policy {
      async beforeDeliver() {
        await previous.dispose()
        await ctx.plugin(Policy)
        return { content: [{ type: 'text', text: 'stale' }] }
      }
    })
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    await receive('refresh', 'refresh')
    await t.waitFor(() => {
      t.mock.timers.tick(60000)
      assert.equal(turns.length, 1)
    })
    assert.equal(turns[0].message.content[0].text, 'current')
  })
})

function rewrite(capabilities, hooks = {}) {
  return {
    capabilities,
    async admit() { return true },
    async command() { return false },
    async beforeDeliver({ content }) { return { content: [{ type: 'text', text: content.map(m => m.text).join('+') }] } },
    ...hooks,
  }
}

test('Loader: a specific bot overrides a shared connector policy on a new platform', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, send, turns, replies }) => {
    im.sources.provide({ ...source, bot: '*', users: ['a'], chats: ['group'] })
    ctx.provide(policy.service, rewrite({ commands: [] }))
    await receive('deny', '/new')
    assert.deepEqual(replies, [])
    await receive('custom', 'unaddressed')
    await send('quiet', 'group', 'a', 'quiet', sibling)
    await send('personal', 'group', 'a', '@ExampleBot personal', sibling)
    await t.waitFor(() => assert.equal(turns.length, 2))
    const custom = turns.find(turn => turn.trigger.chat.bot === policyBot.id)
    assert.equal(custom.message.content[0].text, 'unaddressed')
    const personal = turns.find(turn => turn.trigger.chat.bot === sibling.id)
    assert.match(personal.message.content[0].text, /personal/)
    assert.doesNotMatch(personal.message.content[0].text, /quiet/)
    await send('menu', 'group', 'a', '/model', sibling)
    assert.match(replies.at(-1).text, /Alternate/)
  }, [{ ...policy, service: 'imConnectorPolicy' }, { ...policy, bot: policyBot.id }])
})

test('Loader: personal resolves as an ordinary service without the connector policy plugin', async t => {
  const boot = await policyFixture(t)
  const spec = { ...policy, service: 'personal' }
  await boot(async ({ ctx, im, receive, turns }) => {
    assert.equal(ctx.get('imConnectorPolicy'), undefined)
    im.sources.provide(source)
    ctx.provide(spec.service, rewrite({}, {
      async beforeDeliver() { return { content: [{ type: 'text', text: 'from my own service' }] } },
    }))
    await receive('example', 'not addressed')
    await t.waitFor(() => assert.equal(turns.length, 1))
    assert.equal(turns[0].message.content[0].text, 'from my own service')
  }, [spec], [], false)
})

test('Loader: either Weixin bot can use a custom policy without taking over its sibling', async t => {
  const boot = await policyFixture(t)
  let sources
  await boot(async ({ im }) => { sources = im.sources.list() }, [])
  for (const [custom, personal] of [[bots[1], bots[2]], [bots[2], bots[1]]]) {
    const spec = { ...policy, platform: 'weixin', bot: custom.id, source: sources.find(s => s.bot === custom.id).id }
    await boot(async ({ ctx, send, turns, replies }) => {
      ctx.provide(spec.service, rewrite({ commands: [] }))
      await send(`model-${custom.id}`, 'a', 'a', '/model', custom)
      await send(`new-${custom.id}`, 'a', 'a', '/new', custom)
      assert.deepEqual(replies, [])
      await send(`personal-${custom.id}`, 'a', 'a', '/model', personal)
      assert.match(replies.at(-1).text, /Alternate/)
      await send(`custom-${custom.id}`, 'a', 'a', 'rewritten', custom)
      await t.waitFor(() => assert.equal(turns.length, 1))
      assert.equal(turns[0].message.content[0].text, 'rewritten')
    }, [spec])
  }
  await boot(async ({ ctx, send, replies, escaped }) => {
    ctx.provide(policy.service, rewrite({ modelCommands: true }))
    await send('mismatch', 'a', 'a', '/model', bots[1])
    await send('mismatch-new', 'a', 'a', '/new', bots[1])
    assert.deepEqual(replies, [])
    assert.deepEqual(escaped, [])
  }, [{ ...policy, platform: 'weixin', bot: bots[1].id, source: 'wrong' }])
})

test('Loader: policy grants filtered help, numeric model choices and collection independently', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, replies, turns, open }) => {
    im.sources.provide(source)
    ctx.provide(policy.service, rewrite({ commands: ['help'], modelCommands: true, collect: true }))
    await receive('help', '/help')
    const help = replies.at(-1).text
    for (const name of ['help', 'model', 'collect']) assert.ok(help.includes('/' + name), help)
    for (const name of ['new', 'stop', 'clear', 'compact']) assert.ok(!help.includes('/' + name), help)
    await receive('menu', '/model')
    assert.match(replies.at(-1).text, /Alternate/)
    const agent = await open(im.sessions.list()[0].sessionId, 'startup')
    im.sessions.agent = async () => agent
    for (const id of ['provider', 'model', 'effort']) await receive(id, '1')
    assert.equal(agent.model.current().provider, 'alt')
    await receive('begin', '/collect')
    await receive('part', 'first')
    await receive('done', '/done last')
    await t.waitFor(() => assert.equal(turns.length, 1))
    assert.equal(turns[0].message.content[0].text, 'first+last')
  })
})

test('Loader: a numeric reply cannot commit a model selected through a different source', async t => {
  const boot = await policyFixture(t)
  const second = { ...policy, source: 'fixture:two' }
  await boot(async ({ ctx, im, receive, open, replies }) => {
    im.sources.provide(source)
    ctx.provide(policy.service, rewrite({ modelCommands: true }))
    await receive('menu', '/model')
    const agent = await open(im.sessions.list()[0].sessionId, 'startup')
    const initial = agent.model.current()
    im.sessions.agent = async () => agent
    await receive('provider', '1')
    await receive('model', '1')
    assert.match(replies.at(-1).text, /fast/)
    // Keep both sources live: withdrawing the first would invalidate its menu on its own.
    im.sources.provide({ ...source, id: second.source })
    const original = im.history.get(`${policyBot.id}|model`)
    const message = { ...original, key: `${policyBot.id}|effort`, seq: original.seq + 1,
      chat: { ...original.chat, source: second.source } }
    const event = { message, source: im.sources.get(second.source), async reply() {} }
    await ctx.waterfall('im/message', event, () => assert.fail('numeric input escaped'))
    assert.deepEqual(agent.model.current(), initial)
  }, [policy, second])
})

const asyncGroup = { bot: policyBot.id, chat: 'group', mode: 'async', debounceMs: 150 }

test('Loader: async policy keeps sender and source batches separate and rewrites real followups', async t => {
  const boot = await policyFixture(t)
  const second = { ...policy, source: 'fixture:two' }
  await boot(async ({ ctx, im, receive, turns, escaped }) => {
    const before = [], after = []
    const service = rewrite({ async: true }, {
      async beforeDeliver(event) {
        before.push(event)
        return { content: [{ type: 'text', text: event.content.map(m => m.text).join('+') }] }
      },
      async afterDeliver(event) { after.push(event) },
    })
    ctx.provide(policy.service, service)
    const remove = im.sources.provide(source)
    await receive('one', 'first')
    await receive('separate', 'separate', 'b')
    await receive('last', 'last')
    remove()
    im.sources.provide({ ...source, id: second.source })
    im.sources.provide(source)
    await receive('new', 'other source')
    await t.waitFor(() => assert.equal(after.length, 3), { timeout: 2500 })
    assert.deepEqual(escaped, [])
    assert.equal(turns.length, 3)
    assert.deepEqual(turns.map(turn => turn.message.content[0].text).sort(), ['first+last', 'other source', 'separate'])
    for (const { sessionId, message, trigger } of turns) {
      const pre = before.find(e => e.messageId === message.id)
      const post = after.find(e => e.messageId === message.id)
      assert.equal(pre.sessionId, sessionId)
      assert.equal(pre.id, pre.content[0].key)
      assert.equal(pre.source.id, trigger.chat.source)
      assert.equal(trigger.key, pre.content.at(-1).key)
      assert.deepEqual(post, pre)
    }
  }, [policy, second], [asyncGroup])
})

test('Loader: async requires an explicit grant and rechecks admission after preparation', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, turns, escaped }) => {
    im.sources.provide(source)
    let revoked = false
    const prepared = []
    const service = rewrite({}, {
      async admit({ message, phase }) {
        if (phase === 'flush') prepared.push(message.text)
        return !(revoked && message.text === 'revoke')
      },
    })
    ctx.provide(policy.service, service)
    await receive('disabled', 'no grant')
    service.capabilities.async = true
    await receive('one', 'revoke')
    await t.waitFor(() => assert.ok(prepared.includes('revoke')))
    revoked = true
    await receive('two', 'allowed', 'b')
    await t.waitFor(() => assert.equal(turns.at(-1)?.trigger?.text, 'allowed'))
    assert.deepEqual(escaped, [])
    assert.equal(turns.length, 1)
    assert.equal(turns[0].message.content[0].text, 'allowed')
    assert.ok(!prepared.includes('no grant'))
    assert.ok(prepared.filter(text => text === 'revoke').length >= 2)
  }, [policy], [asyncGroup])
})

test('Loader: an offline async source does not block another source in the same conversation', async t => {
  const boot = await policyFixture(t)
  const second = { ...policy, source: 'fixture:two' }
  await boot(async ({ ctx, im, receive, turns }) => {
    const withdraw = im.sources.provide(source)
    ctx.provide(policy.service, rewrite({ async: true }))
    await receive('offline', 'pending')
    withdraw()
    im.sources.provide({ ...source, id: second.source })
    await receive('online', 'ready')
    await t.waitFor(() => assert.equal(turns.length, 1))
    assert.equal(turns[0].message.content[0].text, 'ready')
    assert.equal(turns[0].trigger.chat.source, second.source)
  }, [policy, second], [asyncGroup])
})

test('Loader: a permanently oversized async message does not acknowledge or block the next batch', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, turns }) => {
    im.sources.provide(source)
    const before = [], after = []
    ctx.provide(policy.service, rewrite({ async: true }, {
      async beforeDeliver({ content }) {
        const text = content[0].text
        before.push(text)
        return { content: [{ type: 'text', text: text === 'too big' ? 'x'.repeat(im.config.maxInputBytes + 1) : text }] }
      },
      async afterDeliver({ content }) { after.push(content[0].text) },
    }))
    await receive('large', 'too big')
    await t.waitFor(() => assert.equal(before.length, 1))
    await receive('normal', 'normal')
    await t.waitFor(() => assert.equal(after.length, 1))
    assert.deepEqual(before, ['too big', 'normal'])
    assert.deepEqual(after, ['normal'])
    assert.equal(turns.length, 1)
    assert.equal(turns[0].message.content[0].text, 'normal')
  }, [policy], [asyncGroup])
})

test('Loader: unbound commands reach other routers without touching a previously bound session', async t => {
  const boot = await policyFixture(t)
  let sessionId
  await boot(async ({ send, turns }) => {
    await send('existing', 'a', 'a', 'existing')
    await t.waitFor(() => assert.equal(turns.length, 1))
    sessionId = turns[0].sessionId
  }, [])
  await boot(async ({ ctx, im, send, replies, escaped }) => {
    ctx.on('im/message', () => ({ kind: 'handled', by: 'other' }))
    for (const name of ['new', 'stop', 'clear']) await send(name, 'a', 'a', `/${name}`)
    assert.deepEqual(escaped, ['new', 'stop', 'clear'].map(name => `${tg}|${name}`))
    assert.deepEqual(replies, [])
    assert.equal(im.sessions.list()[0].sessionId, sessionId)
  }, [], [], false)
})

test('Loader: revoking collection discards its unfinished state and delivers new input separately', async t => {
  const boot = await policyFixture(t)
  await boot(async ({ ctx, im, receive, turns, replies }) => {
    im.sources.provide(source)
    const service = rewrite({ collect: true })
    ctx.provide(policy.service, service)
    await receive('collect', '/collect')
    assert.equal(replies.length, 1)
    await receive('pending', 'old private material')
    service.capabilities.collect = false
    await receive('new', 'ordinary input')
    await t.waitFor(() => assert.equal(turns.length, 1))
    assert.equal(turns[0].message.content[0].text, 'ordinary input')
  })
})

test('Loader: an async route change cannot revive messages filtered before failed immediate delivery', async t => {
  const boot = await policyFixture(t)
  const before = []
  await boot(async ({ ctx, im, receive }) => {
    im.sources.provide(source)
    ctx.provide(policy.service, rewrite({ async: true }, {
      async admit({ phase, message }) { return phase === 'intake' || message.text === 'keep' },
      async beforeDeliver({ content }) {
        before.push(content.map(m => m.text))
        throw Error('temporarily unavailable')
      },
    }))
    await receive('withdrawn', 'withdrawn')
    await receive('keep', 'keep')
    await t.waitFor(() => assert.deepEqual(before, [['keep']]))
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  await boot(async ({ ctx, im, turns }) => {
    im.sources.provide(source)
    ctx.provide(policy.service, rewrite({ async: true }))
    await t.waitFor(() => {
      t.mock.timers.tick(60000)
      assert.equal(turns.length, 1)
    })
    assert.equal(turns[0].message.content[0].text, 'keep')
  }, [policy], [asyncGroup])
})

test('Loader: a Telegram button rechecks policy admission before committing a model', async t => {
  const boot = await policyFixture(t)
  let id
  await boot(async ({ im }) => { id = im.sources.list().find(s => s.bot === tg).id }, [])
  await boot(async ({ ctx, im, send, replies, open }) => {
    let allowed = true
    ctx.provide(policy.service, rewrite({ modelCommands: true }, { async admit() { return allowed } }))
    await send('menu', 'a', 'a', '/model')
    const agent = await open(im.sessions.list()[0].sessionId, 'startup')
    const initial = agent.model.current()
    im.sessions.agent = async () => agent
    let view = replies.at(-1).text
    const bot = { ...bots[0], platform: 'telegram', handleOf: () => ({ parts: [{}] }),
      async edit(handle, content) { view = content } }
    async function click() {
      const id = view.find(el => el.type === 'button').attrs.id
      await ctx.parallel('interaction/button', { button: { bot, id, chat: { id: 'a' }, user: { id: 'a' },
        message: { id: '1' }, defer() {}, async respond() {} } })
    }
    await click()
    await click()
    assert.ok(view.some(el => el.toString().includes('fast')))
    allowed = false
    await click()
    assert.deepEqual(agent.model.current(), initial)
  }, [{ ...policy, platform: 'telegram', source: id }])
})
