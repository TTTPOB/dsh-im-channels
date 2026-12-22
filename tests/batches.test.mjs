import test from 'node:test'
import { createConnectorPolicy } from '../src/connector-policy.js'
import assert from 'node:assert/strict'
import { h } from '@deepseek-ai/satori-element'
import { createBatches } from '../src/chat-router/batches.js'

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const rows = new Map(), deliveries = [], admitted = new Set()
  const source = { id: 'im-connector:src', users: ['a', 'b'], chats: ['group'], bot: 'telegram:42', writable: true }
  const record = { key: 'key', sessionId: 'session' }
  const chat = { source: source.id, bot: source.bot, key: 'telegram:42|group', ref: { id: 'group' } }
  let close, batches
  const ctx = {
    get(name) { if (name === 'imConnectorPolicy') return connectorPolicy },
    effect(fn) { close = fn() }, on() {}, logger: { warn() {} },
    storageDomain: { open: async () => ({ close() {}, table: () => ({ entries: () => rows.entries(), put: (k,v) => rows.set(k,v) }) }) },
    im: { sources: { get: () => source }, sessions: {
      get: () => record, deliveredTo: (_, id) => admitted.has(id) ? record.sessionId : undefined,
      async deliver(_, input) { deliveries.push(input); admitted.add(input.id) },
    } },
  }
  const connectorPolicy = createConnectorPolicy(ctx)
  async function restart() {
    await close?.()
    batches = await createBatches(ctx, undefined, { attachmentMode: 'inline', attachmentConcurrency: 1,
      defaults: [{ platform: source.bot.split(':')[0], sourcePrefix: 'im-connector:', service: 'imConnectorPolicy' }] })
  }
  await restart()
  t.after(() => close())
  async function send(seq, sender = 'a', photo = false) {
    const message = { seq, key: String(seq), sender: { id: sender }, chat, content: h('message', photo ? h('img') : h.text('msg')) }
    await batches.accept({ source, message }, record)
  }
  async function tick(ms) { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)) }
  return { send, tick, deliveries, restart, admitted, ctx }
}

test('debounce follows arrival, independently per sender, with slow images in one followup', async t => {
  const { send, tick, deliveries } = await fixture(t)
  await send(1, 'a', true)
  await send(2, 'b')
  await tick(90)
  await send(3, 'b')
  await tick(99)
  assert.equal(deliveries.length, 0)
  await tick(1)
  assert.deepEqual(deliveries[0].content.map(m => m.seq), [2, 3])
  await tick(1810)
  await send(4, 'a', true)
  await tick(500)
  await send(5)
  await tick(7999)
  assert.equal(deliveries.length, 1)
  await tick(1)
  assert.deepEqual(deliveries[1].content.map(m => m.seq), [1, 4, 5])
})

test('restart retries a sealed batch with the same ID unless Inbox already admitted it', async t => {
  const { send, tick, deliveries, restart, ctx } = await fixture(t)
  const deliver = ctx.im.sessions.deliver
  let attempts = 0
  ctx.im.sessions.deliver = async (...args) => {
    if (++attempts === 2) await deliver(...args)
    throw new Error('disconnected')
  }
  await send(1)
  await send(1)
  await tick(100)
  assert.equal(attempts, 1)
  await restart()
  await tick(1)
  assert.equal(attempts, 2)
  await restart()
  await tick(1)
  assert.equal(attempts, 2)
  assert.deepEqual(deliveries.map(d => d.content.map(m => m.seq)), [[1]])
})