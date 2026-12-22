import test from 'node:test'
import { createConnectorPolicy } from '../src/connector-policy.js'
import assert from 'node:assert/strict'
import { h } from '@deepseek-ai/satori-element'
import { Config } from '../src/chat-router/index.js'
import { routesOf, installNotifications } from '../src/chat-router/routes.js'
import { createAsyncQueue } from '../src/chat-router/async.js'

import { Context } from '@deepseek-ai/cordis'
import ToolsService from '@deepseek-ai/dsh-tools'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'

const hour = 3600000
const route = { bot: 'weixin:one', chat: 'peer', mode: 'async', debounceMs: hour, agentPreset: 'archive', capture: '/capture' }
const base = { cwd: '/test', agentPreset: 'interactive', provider: 'provider', model: 'model' }
const make = spec => Config({ ...base, routes: [spec], defaults: [
  { platform: spec.bot.split(':')[0], sourcePrefix: 'im-connector:', service: 'imConnectorPolicy' },
] })

async function fixture(t, runner, spec = route, failMedia = false, policy) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const rows = new Map(), delivered = new Set(), calls = [], prepared = [], resets = [], opened = []
  const source = { id: 'im-connector:one', bot: spec.bot, users: [spec.chat], chats: [spec.chat], writable: true }
  const chat = { bot: spec.bot, key: `${spec.bot}|${spec.chat}`, ref: { id: spec.chat, type: 'direct' }, source: source.id }
  let close, enqueue, record, busy = false, generation = 0
  const ctx = {
    get(name) {
      if (name === 'testPolicy') return policy
      if (name === 'imConnectorPolicy') return connectorPolicy
    },
    logger: { warn() {} }, effect(fn) { close = fn() },
    storageDomain: { open: async () => ({ close() {}, table: () => ({ entries: () => rows.entries(), put: (k,v) => rows.set(k,v) }) }) },
    agents: { get: () => ({ status: busy ? 'running' : 'idle' }) },
    im: { config: { maxInputBytes: 262144 }, sources: { get: id => id === source.id ? source : undefined }, sessions: {
      get: key => record && [record.key, record.sessionId].includes(key) ? record : undefined,
      deliveredTo: (key, id) => delivered.has(id) ? 'old' : undefined,
      async ensure(input) {
        opened.push(input.composition.agentPreset)
        return record = { ...input, generation, sessionId: `s${generation}` }
      },
      async reset() { resets.push(record.sessionId); generation++; record = undefined },
      async deliver(target, data) { calls.push({ target, data }); delivered.add(data.id) },
    } },
  }
  const connectorPolicy = createConnectorPolicy(ctx)
  async function tick(ms = 0) {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(0)
    await new Promise(resolve => setImmediate(resolve))
  }
  async function start(options = spec) {
    await close?.()
    const config = make(options)
    if (policy) config.policies = [{ platform: spec.bot.split(':')[0], source: source.id, service: 'testPolicy' }]
    enqueue = await createAsyncQueue(ctx, config, routesOf(config), async (record, [m]) => {
      prepared.push(m.seq)
      if (failMedia) throw Error('offline')
      return { files: [{ id: `${m.seq}.1`, path: `/test/input ${m.seq}.png` }] }
    }, runner)
    await tick()
  }
  async function send(seq, media = false) {
    await enqueue({ key: `m${seq}`, seq, time: seq * 10, text: 'rendered', chat, sender: { id: spec.chat },
      referrer: { ingest: { text: `original\n${seq}`, forward: { name: 'source', date: 23, messageId: 8 }, links: ['https://example.org'] } },
      content: h('message', media ? h('img') : h.text('text')) })
    await tick()
  }
  await start()
  t.after(() => close())
  return { config: ctx.im.config, start, send, tick, calls, opened, resets, prepared, delivered, rows, setBusy: v => { busy = v } }
}

test('a real hour of silence: capture starts immediately, later arrivals extend the deadline, not capture completion', async t => {
  const captures = [], pending = Promise.withResolvers()
  const f = await fixture(t, async (exe, input, options) => {
    captures.push({ exe, input, options })
    if (input.seq === 1) await pending.promise
    return `/test/manifest-${input.seq}`
  })
  await f.send(1, true)
  assert.equal(captures[0].exe, route.capture)
  assert.equal(captures[0].options.timeoutMs, 2 * hour)
  assert.deepEqual(captures[0].input.attachments, ['/test/input 1.png'])
  await f.tick(hour - 1)
  await f.send(2)
  await f.tick(hour - 1)
  assert.equal(captures.length, 2)
  assert.deepEqual(f.calls, [])
  pending.resolve()
  await f.tick()
  assert.deepEqual(f.calls, [])
  await f.tick(1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].data.trigger.key, 'm2')
  const [body] = f.calls[0].data.content
  const records = body.text.split('\n').filter(s => s.startsWith('{')).map(s => JSON.parse(s))
  assert.deepEqual(records.map(r => r.id), ['m1', 'm2'])
  assert.equal(records[0].text, 'original\n1')
  assert.equal(records[0].time, 10)
  assert.equal(records[0].forwarded, true)
  assert.equal(records[0].forward.messageId, 8)
  assert.deepEqual(records[0].links, ['https://example.org'])
  assert.equal(records[0].manifest, '/test/manifest-1')
  assert.equal(records[1].captureStatus, 'captured')
  assert.equal(f.opened.at(-1), route.agentPreset)
})

test('overdue capture holds its sealed batch, new input stages while busy and belongs to the next batch', async t => {
  const gate = Promise.withResolvers(), inputs = []
  const f = await fixture(t, async (_, input) => {
    inputs.push(input.id)
    if (input.id === 'm1') await gate.promise
    return '/manifest'
  })
  await f.send(1)
  await f.tick(hour + 1)
  await f.send(2)
  assert.deepEqual(inputs, ['m1', 'm2'])
  assert.deepEqual(f.calls, [])
  gate.resolve()
  await f.tick()
  assert.deepEqual(f.calls.map(c => c.data.id), ['m1'])
  f.setBusy(true)
  await f.tick(hour)
  assert.equal(f.calls.length, 1)
  f.setBusy(false)
  await f.tick(5000)
  assert.deepEqual(f.calls.map(c => c.data.id), ['m1', 'm2'])
})

test('restart retries interrupted capture with its stable input and reuses staged media across preset reset', async t => {
  const keys = []
  const f = await fixture(t, async (_, input, {signal}) => {
    keys.push(input.id)
    if (keys.length === 1) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('stop'))))
    return '/manifest'
  })
  await f.send(1, true)
  await f.tick(4000)
  await f.start({ ...route, agentPreset: 'changed' })
  await f.send(1, true)
  await f.tick(hour - 4000)
  assert.deepEqual(keys, ['m1', 'm1'])
  assert.deepEqual(f.prepared, [1])
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].target, 's1')
  assert.equal(f.opened.at(-1), 'changed')
  await f.start()
  await f.tick(hour)
  assert.equal(f.calls.length, 1)
})

test('capture is optional, receipt dedupes admission across restart and unauthorized destinations stay unavailable', async t => {
  const {capture, ...plain} = route
  const f = await fixture(t, () => assert.fail('no process'), plain)
  await f.send(1)
  assert.deepEqual(f.opened, [])
  f.delivered.add('m1')
  await f.start()
  await f.tick(hour)
  assert.equal(f.calls.length, 0)
  await f.send(2)
  await f.tick(hour)
  assert.equal(f.calls.length, 1)
  assert.match(f.calls[0].data.content[0].text, /"captureStatus":"disabled"/)
  assert.throws(() => routesOf(make({ ...route, capture: './script' })))
  assert.throws(() => routesOf(make({ ...route, notifyChatId: route.chat })))
  assert.throws(() => routesOf(Config({ ...base, routes: [route, route] })))
})

for (const admitted of [false, true]) {
  test(`legacy mixed-source recovery ${admitted ? 'respects a whole-batch receipt' : 'passes an offline first source'}`, async t => {
    const f = await fixture(t, async () => '/manifest')
    await f.send(1)
    await f.send(2)
    // Older queues stored a single batch per chat, even when the source changed.
    const [row] = f.rows.values()
    row.batches[0].items[0].message.chat.source = 'im-connector:offline'
    if (admitted) f.delivered.add('m1')
    else row.batches[0].items[0].status = 'pending'
    await f.start()
    await f.tick(hour)
    await f.tick()
    assert.deepEqual(f.calls.map(c => c.data.id), admitted ? [] : ['m2'])
  })
}

test('oversize batches split before admission and resume the remaining messages in order', async t => {
  const f = await fixture(t, async () => '/manifest')
  const bytes = call => Buffer.byteLength(JSON.stringify(call.data))
  await f.send(1)
  await f.tick(hour)
  await f.send(2)
  await f.send(3)
  await f.tick(hour)
  const [single, pair] = f.calls.map(bytes)
  assert.ok(single < pair)
  f.config.maxInputBytes = Math.floor((single + pair) / 2)
  await f.send(4)
  await f.send(5)
  await f.tick(hour)
  await f.start()
  await f.tick()
  const split = f.calls.slice(2)
  assert.deepEqual(split.map(c => c.data.id), ['m4', 'm5'])
  assert.ok(split.every(c => bytes(c) <= f.config.maxInputBytes))
})

test('async splits the rewritten payload after revocation without losing the original receipt key', async t => {
  const acknowledgements = []
  let revoked = false
  const policy = {
    capabilities: { async: true },
    async admit({ message }) { return !revoked || message.seq !== 1 },
    async command() { return false },
    async beforeDeliver({ content }) {
      return { content: content.map(m => ({ type: 'text', text: m.key.repeat(600) })) }
    },
    async afterDeliver({ id, content }) { acknowledgements.push([id, content.map(m => m.key)]) },
  }
  const f = await fixture(t, async () => '/manifest', route, false, policy)
  f.config.maxInputBytes = 2100
  for (const seq of [1, 2, 3]) await f.send(seq)
  revoked = true
  await f.tick(hour)
  await f.start()
  await f.tick()
  assert.deepEqual(acknowledgements, [['m1', ['m2']], ['m3', ['m3']]])
  assert.deepEqual(f.calls.map(c => [c.data.id, c.data.trigger.key]), [['m1', 'm2'], ['m3', 'm3']])
  assert.ok(f.calls.every(c => Buffer.byteLength(JSON.stringify(c.data)) <= f.config.maxInputBytes))
})

test('media preparation failure releases the batch with missing media after three attempts', async t => {
  const f = await fixture(t, async () => '/manifest', route, true)
  await f.send(1, true)
  await f.send(2)
  await f.tick(60000)
  await f.tick(60000)
  await f.tick(hour)
  assert.deepEqual(f.prepared, [1, 1, 1])
  const records = f.calls[0].data.content[0].text.split('\n').filter(s => s.startsWith('{')).map(s => JSON.parse(s))
  assert.deepEqual(records.map(r => r.captureStatus), ['failed', 'captured'])
  assert.deepEqual(records[0].media, [{ id: '1.1', path: null }])
})

test('notification exposes no private history, fixes the destination and rechecks permission at execution', async t => {
  const spec = { ...route, bot: 'telegram:42', chat: '-1000000000001', notifyChatId: '12' }
  const home = { chat: `${spec.bot}|${spec.chat}`, home: true, writable: false }
  const record = { key: `async:${home.chat}`, owner: 'chat-router', bindings: [home], composition: { agentPreset: route.agentPreset } }
  const source = { id: 'im-connector:test', bot: spec.bot, users: ['12','13'], chats: ['12','13'], writable: true }
  const origin = { id: 'fixture:origin', bot: spec.bot, chats: [spec.chat], writable: false }
  const sources = [origin, source]
  const target = { source: source.id, ref: { id: spec.notifyChatId, type: 'direct' } }
  let known = target, replaceSource = false
  const trigger = { chat: { key: home.chat, source: origin.id } }
  const sent = []
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const im = { config: { tools: {} }, sessions: { get: id => id === 'async' ? record : undefined, trigger: () => trigger },
    sources: { list: () => sources, get: id => sources.find(s => s.id === id) },
    chat: key => key === home.chat ? { source: origin.id } : known,
    store: { async touchChat(chat) {
      known = replaceSource ? chat : { ...chat, source: 'replaced' }
      if (replaceSource) sources[1] = { ...source }
    } },
    send: async chat => { sent.push(chat); return {status:'confirmed'} } }
  ctx.provide('im', im)
  ctx.provide('systemPrompt', { tools() {} })
  await ctx.plugin(ToolsService)
  const ptc = new PtcToolRegistry(ctx, { name: 'run_code', host: 'bound' })
  ctx.tools.setRoot(ptc)
  const permissions = [origin, source].map(s => {
    const service = s === origin ? 'originPolicy' : 'recipientPolicy'
    const capabilities = { async: true }
    ctx.provide(service, { capabilities, async admit() { return true }, async command() { return false }, async beforeDeliver() {} })
    return { spec: { platform: 'telegram', source: s.id, service }, capabilities }
  })
  installNotifications(ctx, routesOf(make(spec)), { policies: permissions.map(p => p.spec) })
  await new Promise(resolve => setImmediate(resolve))
  const agent = { session: { id: 'async' } }
  const notification = scope => ptc.bindings(scope).find(tool => tool.name === 'im_notify')
  assert.equal(notification({ session: { id: 'other' } }), undefined)
  assert.equal(notification(agent), undefined)
  permissions[0].capabilities.notify = true
  permissions[1].capabilities.notify = true
  assert.equal(notification(agent), undefined)
  ctx.provide('telegram-store', {})
  ctx.provide('imConnector', { registerPlatform: () => () => {} })
  const telegram = await ctx.plugin(await import('dsh-im-channels/telegram'))
  const tool = notification(agent)
  assert.ok(tool)
  const notify = () => tool.execute({ text: 'done' }, { agent, callId: 'test' })
  assert.equal((await notify()).status, 'confirmed')
  assert.deepEqual(sent, ['telegram:42|12'])
  for (const { capabilities } of permissions) {
    capabilities.notify = false
    assert.equal((await notify()).status, 'denied')
    assert.equal(notification(agent), undefined)
    capabilities.notify = true
  }
  sources.push({ ...source, id: 'im-connector:unknown' })
  assert.equal((await notify()).status, 'denied')
  sources.pop()
  for (known of [{ ...target, source: 'replaced' }, { ...target, ref: { ...target.ref, type: 'group' } }, undefined]) {
    assert.equal((await notify()).status, 'denied')
  }
  known = undefined
  replaceSource = true
  assert.equal((await notify()).status, 'denied')
  sources[1] = source
  known = target
  trigger.chat.source = 'replaced'
  assert.equal((await notify()).status, 'denied')
  trigger.chat.source = origin.id
  source.users = ['13']
  assert.equal((await notify()).status, 'denied')
  assert.equal(notification(agent), undefined)
  assert.deepEqual(record.bindings, [home])
  source.users = ['12']
  await telegram.dispose()
  assert.equal(notification(agent), undefined)
  assert.equal((await notify()).status, 'denied')
  const { registerTransport } = await import('dsh-im-channels/transports')
  for (const capabilities of [{ privateId: () => true }, { privateSource: candidate => candidate.id === source.id }]) {
    const partial = await ctx.plugin(scope => registerTransport(scope, 'telegram', capabilities))
    assert.equal(notification(agent), undefined)
    assert.equal((await notify()).status, 'denied')
    await partial.dispose()
  }
  assert.equal(sent.length, 1)
})