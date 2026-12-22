import test from 'node:test'
import assert from 'node:assert/strict'
import { createMenus } from '../src/chat-router/menu.js'
import * as catalog from '../src/chat-router/catalog.js'

function fixture() {
  const id = 'telegram:99'
  const record = { key: 'conversation:telegram:99|42', sessionId: 'first', generation: 0 }
  const initial = { provider: 'alpha', model: 'same', reasoningEffort: 'slow' }
  const selected = []
  let current = initial, active = record
  const source = { id: 'im-connector:bot', users: ['a', 'b'], chats: ['42'], writable: true, bot: id }
  const agent = { model: { current: () => current, select: value => { current = value; selected.push(value) } } }
  const ctx = {
    llm: {
      listProviders: () => ['alpha', 'beta', 'plain'].map(id => ({ id, name: 'Cloud' })),
      listModels: async () => [{ id: 'same', name: 'Chat' }],
      resolveModelInfo: async provider => provider === 'plain' ? {} : { reasoning: {
        efforts: (provider === 'alpha' ? ['fast', 'slow'] : ['turbo', 'max']).map(id => ({ id, name: id })),
      } },
      isModelInCatalog: async () => true,
      resolveCallConfig: async selection => selection,
    },
    im: { sources: new Map([[source.id, source]]), sessions: {
      get: key => key === active.key ? active : undefined,
      agent: async id => { assert.equal(id, active.sessionId); return agent },
    } },
  }
  let view
  const published = []
  const save = async next => { view = next; published.push(next); return { status: source.result } }
  const binding = {
    source, active: () => true, transport: { sendMenu: (_, next) => save(next) },
    policy: { capabilities: { modelCommands: true }, async admit() { return true } },
  }
  const menus = createMenus(ctx, catalog, 60000)
  const bot = { id }
  const sender = { id: 'a' }
  const chat = { bot: id, ref: { id: '42' } }
  const handle = (text, media = false) => menus.handle({ source, bot, reply: save, message: {
    sender, chat, text, command: text.startsWith('/') ? { name: text.slice(1) } : undefined,
    content: { children: [{ type: 'text' }, ...(media ? [{ type: 'img' }] : [])] },
  } }, async () => active, binding)
  const click = (number, options = {}) => menus.onClick({ bot, chatId: chat.ref.id, senderId: sender.id,
    id: view?.buttons?.find(b => b.number === number)?.id, edit: save, ...options })
  return { handle, click, selected, published, ctx, source, sender, chat, view: () => view,
    weixin() { source.bot = chat.bot = bot.id = 'weixin:99'; binding.transport = {} },
    reset() { active = { ...record, sessionId: 'new', generation: 1 } },
    change() { current = { provider: 'beta', model: 'same' } },
  }
}

test('provider identity survives duplicate labels, back and stale buttons; commit happens only at the last step', async () => {
  const f = fixture()
  await f.handle('/model')
  const stale = f.view().buttons[0].id
  assert.match(f.view().buttons[1].label, /beta/)
  await f.click(1)
  await f.click(1)
  assert.match(f.view().buttons[0].label, /fast/)
  await f.click(9)
  await f.click(9)
  assert.ok(await f.click(1, { id: stale }))
  await f.click(2)
  await f.click(1)
  assert.equal(f.selected.length, 0)
  await f.click(1)
  assert.deepEqual(f.selected, [{ provider: 'beta', model: 'same', reasoningEffort: 'turbo' }])
  assert.deepEqual(f.view().buttons, [])
  await f.handle('/model')
  await f.click(3)
  await f.click(1)
  assert.deepEqual(f.selected.at(-1), { provider: 'plain', model: 'same' })
  await f.handle('/effort')
  assert.equal(f.selected.length, 2)
  assert.match(f.view(), /没有/)
})

test('effort stays on its original model, even across a concurrent Web change', async () => {
  const f = fixture()
  await f.handle('/effort')
  await f.click(1)
  assert.deepEqual(f.selected, [{ provider: 'alpha', model: 'same', reasoningEffort: 'fast' }])
  await f.handle('/effort')
  f.change()
  await f.click(2)
  assert.equal(f.selected.length, 1)
})

test('buttons expire on timeout, reset, privilege loss, restart or sender/chat/bot mismatch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const f = fixture()
  await f.handle('/effort')
  const id = f.view().buttons[0].id
  for (const other of [{ senderId: 'b' }, { chatId: 'other' }, { bot: { id: 'telegram:other' } }]) {
    assert.ok(await f.click(1, { ...other, id }))
  }
  f.source.users = ['b']
  assert.ok(await f.click(1))
  f.source.users = ['a']
  t.mock.timers.tick(60001)
  assert.ok(await f.click(1))
  await f.handle('/effort')
  f.reset()
  assert.ok(await f.click(1))
  assert.ok(await fixture().click(1, { id }))
  assert.deepEqual(f.selected, [])
})

test('a reset during validation cannot commit a retired selection', async () => {
  const f = fixture()
  await f.handle('/effort')
  f.ctx.llm.resolveCallConfig = async selection => { f.reset(); return selection }
  await f.click(1)
  assert.deepEqual(f.selected, [])
})

test('a failed Weixin prompt does not capture an unrelated number', async () => {
  const f = fixture()
  f.weixin()
  f.source.result = 'failed'
  await f.handle('/effort')
  assert.equal(await f.handle('1'), false)
  assert.deepEqual(f.selected, [])
})

test('Weixin consumes only active choices, supports cancel, back and page navigation', async () => {
  const f = fixture()
  f.weixin()
  assert.equal(await f.handle('1'), false)
  await f.handle('/model')
  assert.equal(await f.handle('hi'), false)
  assert.equal(await f.handle('1', true), false)
  assert.equal(await f.handle('55'), false)
  f.sender.id = 'b'
  assert.equal(await f.handle('1'), false)
  f.sender.id = 'a'
  for (const text of ['2', '1', '9', '0']) assert.equal(await f.handle(text), true)
  assert.deepEqual(f.selected, [])
  assert.equal(await f.handle('1'), false)
  f.ctx.llm.listModels = async () => Array.from({ length: 7 }, (_, i) => ({ id: `m${i}` }))
  for (const text of ['/model', '2', '8', '7', '8', '1', '2']) assert.equal(await f.handle(text), true)
  assert.deepEqual(f.selected, [{ provider: 'beta', model: 'm6', reasoningEffort: 'max' }])
  await f.handle('/effort')
  f.reset()
  assert.equal(await f.handle('1'), false)
})
