import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { h } from '@deepseek-ai/cordis-plugin-im-core'

const platform = 'third-party'
const bot = { id: `${platform}:bot`, selfId: 'bot' }
const source = { id: 'fixture:source', bot: bot.id, writable: true }

// Resolve public entry points in this test file's fresh process, before any platform has been loaded.
test('router and policy public entries load without either platform implementation', async t => {
  const platforms = ['telegram', 'weixin'].map(name => new URL('.', import.meta.resolve(`dsh-im-channels/${name}`)).href)
  const hooks = registerHooks({ load(url, context, next) {
    assert.ok(!platforms.some(prefix => url.startsWith(prefix)), `Unexpected platform dependency: ${url}`)
    return next(url, context)
  } })
  t.after(() => hooks.deregister())
  for (const name of ['chat-router', 'connector-policy', 'transports']) await import(`dsh-im-channels/${name}`)
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'im-transport-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const replies = [], selections = [], admissions = []
  for (const [key, value] of Object.entries({
    llm: {
      async resolveModelInfo() { return { reasoning: { efforts: [{ id: 'fast' }] } } },
      async isModelInCatalog() { return true }, async resolveCallConfig(input) { return input },
    },
    agents: { get() {} }, sessions: {}, sessionPersistence: { async stat() {} }, sessionProjections: {},
    attachments: {}, commands: {}, satori: { bots: [bot] }, bots: [bot],
    examplePolicy: { capabilities: { modelCommands: true }, async admit({ message }) { admissions.push(message.text); return true },
      async command() { return false }, async beforeDeliver() {} },
  })) ctx.provide(key, value)
  await ctx.plugin(Loader)
  Object.defineProperty(ctx.loader, 'internal', { value: { version: 'v2', import: id => import(id) } })
  for (const [name, config] of [['storage', {}], ['storage-json', { root }], ['storage-domain', { backend: 'json' }], ['im', {}]]) {
    await ctx.loader.create({ name: `@deepseek-ai/dsh-${name}`, config })
  }
  await ctx.loader.await()
  const { im } = ctx
  im.sources.provide(source)
  im.intake.release()
  im.send = async (_, text) => replies.push(text)
  const model = { current: () => ({ provider: 'mock', model: 'chat' }), select: selection => selections.push(selection) }
  im.sessions.agent = async () => ({ model })
  async function router() {
    const id = await ctx.loader.create({ name: 'dsh-im-channels/chat-router', config: {
      provider: 'mock', model: 'chat', cwd: root, agentPreset: 'test',
      policies: [{ platform, source: source.id, service: 'examplePolicy' }],
    } })
    await ctx.loader.await()
    return async () => { ctx.loader.remove(id); await ctx.loader.await() }
  }
  let seq = 0
  async function send(text) {
    const id = String(++seq)
    const message = { id, chat: { id: 'room', type: 'direct' }, sender: { id: 'user' }, time: Date.now(),
      mentions: { self: false, users: [] }, content: h('message', h.text(text)) }
    await im.intake.receive({ type: 'message', message, bot, event: { id } })
    await im.intake.idle()
    assert.deepEqual(im.store.pending(), [])
  }
  return { ctx, router, send, replies, selections, admissions }
}

test('a third-party transport follows both plugin lifetimes and falls back to numeric choices', async t => {
  const { registerTransport } = await import('dsh-im-channels/transports')
  const { ctx, router, send, replies, selections, admissions } = await fixture(t)
  const menus = [], callbacks = [], permissions = []
  const capabilities = {
    async sendMenu(_, view) { menus.push(view) },
    installCommands(scope, config, permissionsFor) {
      scope.on('example/sync', () => { permissions.push(permissionsFor(bot.id, ctx.im.sources.get(source.id))) })
    },
    installCallbacks(scope, click) {
      scope.on('example/click', async id => {
        callbacks.push(await click({ bot, chatId: 'room', senderId: 'user', id, async edit() {} }))
      })
    },
  }
  const mount = async transport => {
    const fiber = await ctx.plugin(scope => { registerTransport(scope, platform, transport) })
    await ctx.loader.await()
    return async () => { await fiber.dispose(); await ctx.loader.await() }
  }
  const stop = await router()
  await send('/effort')
  assert.match(replies.at(-1), /fast/)
  const partial = await mount({ sendMenu: capabilities.sendMenu })
  await send('/effort')
  assert.equal(replies.length, 2)
  assert.deepEqual(menus, [])
  await partial()
  const detach = await mount(capabilities)
  await ctx.parallel('example/sync')
  assert.deepEqual(permissions.map(p => p.modelCommands), [true])
  await send('/effort')
  const button = menus[0].buttons[0].id
  const other = await fixture(t)
  await other.router()
  await other.send('/effort')
  assert.match(other.replies.at(-1), /fast/)
  await detach()
  await ctx.parallel('example/click', button)
  await ctx.parallel('example/sync')
  assert.equal(callbacks.length, 0)
  assert.equal(permissions.length, 1)
  const unmount = await mount(capabilities)
  await stop()
  await ctx.parallel('example/click', button)
  await ctx.parallel('example/sync')
  assert.equal(callbacks.length, 0)
  assert.equal(permissions.length, 1)
  await router()
  await ctx.parallel('example/sync')
  assert.equal(permissions.length, 2)
  await send('/effort')
  admissions.length = 0
  await ctx.parallel('example/click', menus.at(-1).buttons[0].id)
  assert.deepEqual(admissions, ['/effort'])
  assert.equal(callbacks.length, 1)
  assert.equal(selections.length, 1)
  await unmount()
  await send('/effort')
  admissions.length = 0
  await send('1')
  assert.deepEqual(admissions, ['1'])
  assert.equal(selections.length, 2)
  assert.equal(menus.length, 2)
})
