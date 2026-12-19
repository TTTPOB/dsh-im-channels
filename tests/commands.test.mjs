import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Status } from '@deepseek-ai/cordis-plugin-im-core'
import { installCommands, syncCommands } from '../src/telegram/commands.js'

const source = { id: 'im-connector:abc', bot: 'telegram:12', users: ['17'], chats: ['17', '-22', '99'], writable: true }
const entry = command => ({ _: 'botCommand', command, description: 'manual' })
const key = ({ scope, langCode }) => JSON.stringify([scope, langCode])
function fixture() {
  const writes = [], reads = [], warnings = []
  const data = new Map()
  const client = {
    async getMyCommands(params) { reads.push(params); return data.get(key(params)) ?? [] },
    async setMyCommands(params) { writes.push(params); data.set(key(params), params.commands) },
  }
  const add = (scope, langCode, ...names) => data.set(key({ scope, langCode }), names.map(entry))
  const sync = (enabled = true) => syncCommands(client, source, enabled, ['zh','en'], () => true, text => warnings.push(text))
  return { client, writes, reads, warnings, add, sync }
}

test('scoped commands preserve manual and inherited entries and update existing language and member overrides once', async () => {
  const f = fixture()
  f.add({ _: 'botCommandScopeDefault' }, '', 'start')
  f.add({ type: 'peer', peer: -22 }, 'zh', 'custom', 'new')
  f.add({ type: 'member', chat: -22, user: 17 }, 'en', 'private')
  await f.sync()
  assert.deepEqual(f.writes.map(w => [w.scope.peer ?? w.scope.chat, w.langCode, w.commands[0].command]),
    [[17,'','start'], [-22,'','start'], [-22,'zh','custom'], [-22,'en','private']])
  for (const { commands } of f.writes) {
    assert.deepEqual(commands[0], entry(commands[0].command))
    assert.equal(commands.filter(c => c.command === 'new').length, 1)
    assert.ok(commands.some(c => c.command === 'effort'))
    assert.ok(commands.some(c => c.command === 'done'))
  }
  await f.sync()
  assert.equal(f.writes.length, 4)
  await f.sync(false)
  assert.equal(f.writes.length, 8)
  assert.ok(f.writes.slice(4).every(w => w.commands.every(c => !['model','effort'].includes(c.command))))
})

test('a failed scope read never overwrites that menu or prevents other chats syncing', async () => {
  const f = fixture()
  f.client.getMyCommands = async ({scope}) => { if (scope.peer === 17) throw Error('offline'); return [] }
  assert.equal(await f.sync(), 0)
  assert.equal(f.warnings.length, 2)
  assert.deepEqual(f.writes.map(w => w.scope.peer), [-22])
})

test('login starts sync without waiting for Telegram; access withdrawal stops pending writes', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let current = source
  const f = fixture(), pending = Promise.withResolvers()
  const bot = { platform: 'telegram', id: source.bot, status: Status.ONLINE, client: f.client }
  ctx.provide('satori', { bots: [] })
  ctx.provide('im', { sources: { list: () => [source], get: () => current } })
  f.client.getMyCommands = () => { f.reads.push(1); return pending.promise }
  installCommands(ctx, { modelCommands: true, commandLanguages: [] })
  await ctx.parallel('login-updated', { bot })
  assert.equal(f.reads.length, 1)
  current = undefined
  pending.resolve([])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.writes, [])
})