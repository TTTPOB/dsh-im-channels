import test from 'node:test'
import assert from 'node:assert/strict'
import { h } from '@deepseek-ai/satori-element'
import { createAttachmentDelivery } from '../src/chat-router/attachments.js'
import { Config } from '../src/chat-router/index.js'

function fixture() {
  const record = { sessionId: 'active', composition: {}, bindings: [{ chat: 'room' }] }
  const message = { key: 'msg', seq: 12, chat: { key: 'room' }, content: h('message', h('file'), h('audio'), h('video')) }
  const reads = [], writes = []
  const services = {
    fs: { resolve: name => name, processPath: path => path, writeBytes: async path => { writes.push(path) } },
    workingDirectory: { ensure: () => '/work' },
  }
  const im = {
    config: { tools: { fileDir: '.dsh/im' }, media: { download: true, maxItems: 2 } },
    sessions: { get: () => record, agent: async () => ({ ctx: { get: name => services[name] } }) },
    media: { async readFile(chat, id, signal, allow) {
      reads.push(id)
      if (allow({ ...message, key: 'wrong' }) || !allow(message)) throw Error('wrong binding')
      return { file: { attachment: { name: '../part.step' } }, data: new Uint8Array([1]) }
    } },
  }
  const options = Config({ cwd: '/work', agentPreset: 'a', provider: 'p', model: 'm' })
  const stage = createAttachmentDelivery(im, options, new AbortController().signal)
  return { record, message, services, im, reads, writes, run: () => stage(record, [message], () => true) }
}

test('workspace delivery keeps file extensions and respects the IM automatic download budget', async () => {
  const f = fixture()
  const result = await f.run()
  assert.equal(result.media, false)
  assert.deepEqual(f.reads, ['12.1', '12.2'])
  assert.match(f.writes[0], /^\.dsh\/im\/[a-f0-9]+\/12\.1-part\.step$/)
  assert.ok(result.notes.at(-1).includes(f.writes[1]))
})

test('no download for unbound chats, restricted tools, missing filesystem policy or disabled media', async () => {
  for (const restrict of [
    f => { f.record.bindings = [] },
    f => { f.record.bindings[0].thread = 'elsewhere' },
    f => { f.record.composition.restrict = { deny: ['im_read_file'] } },
    f => { f.record.composition.restrict = { allow: ['read'] } },
    f => { f.services.fs.sandboxMode = 'workspace-write' },
    f => { f.im.config.media.download = false },
  ]) {
    const f = fixture()
    restrict(f)
    assert.equal((await f.run()).media, false)
    assert.deepEqual(f.reads, [])
    assert.deepEqual(f.writes, [])
  }
})

test('retiring the session during transfer prevents the file write', async () => {
  const f = fixture()
  const read = f.im.media.readFile
  f.im.media.readFile = async (...args) => {
    f.im.sessions.get = () => undefined
    return read(...args)
  }
  await f.run()
  assert.ok(f.reads.length)
  assert.deepEqual(f.writes, [])
})