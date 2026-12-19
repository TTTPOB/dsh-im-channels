import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { capture } from '../src/chat-router/capture.js'

async function fixture(t, body) {
  const cwd = await mkdtemp(join(tmpdir(), 'capture test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const executable = join(cwd, 'collector $private.cjs')
  await writeFile(executable, `#!${process.execPath}\nconst fs = require('node:fs')\n${body}\n`, { mode: 0o700 })
  return { cwd, executable }
}

test('passes exactly one JSON line without shell or arguments and waits for complete stdout', async t => {
  const { cwd, executable } = await fixture(t, `
    fs.writeFileSync('received', JSON.stringify([process.argv.slice(2), fs.readFileSync(0, 'utf8')]))
    console.error('private diagnostics')
    const reply = Buffer.from(JSON.stringify({ manifest: process.cwd() + '/结果 文件.json' }))
    process.stdout.write(reply.subarray(0, reply.indexOf('结') + 1))
    setTimeout(() => process.stdout.write(reply.subarray(reply.indexOf('结') + 1)), 10)
  `)
  const input = { text: '原文\n$HOME; "hello"', attachments: [{ path: '/tmp/a b' }] }
  const { signal } = new AbortController()
  assert.equal(await capture(executable, input, { cwd, signal, timeoutMs: 7_200_000 }), join(cwd, '结果 文件.json'))
  assert.deepEqual(JSON.parse(await readFile(join(cwd, 'received'), 'utf8')), [[], JSON.stringify(input) + '\n'])
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('rejects invalid responses and unsuccessful exits without leaking input or diagnostics', async t => {
  const { cwd, executable } = await fixture(t, `
    const { output, status } = JSON.parse(fs.readFileSync(0, 'utf8'))
    console.error('private diagnostic')
    console.log(output)
    process.exitCode = status
  `)
  for (const output of ['private text', '{}', '{"manifest":42}', '{"manifest":"private"}', JSON.stringify({ manifest: '/private\nline' })]) {
    await assert.rejects(capture(executable, { output, status: 0 }, { cwd }), /^Error: Invalid capture (response|manifest path)$/)
  }
  await assert.rejects(capture(executable, { output: '{"manifest":"/private"}', status: 1 }, { cwd }), /^Error: Capture failed$/)
})

test('rejects relative executables and hides launch details on failure', async t => {
  const { cwd, executable } = await fixture(t, `console.log('{"manifest":"/private"}')`)
  await assert.rejects(capture('./collector $private.cjs', {}, { cwd }), /^Error: Invalid capture executable$/)
  await assert.rejects(capture(executable + '-missing', {}, { cwd }), /^Error: Cannot start capture$/)
})

test('bounds both stdout and stderr even with a valid response', async t => {
  const { cwd, executable } = await fixture(t, `
    const { stream } = JSON.parse(fs.readFileSync(0, 'utf8'))
    process[stream].write(' '.repeat(1024 * 1024))
    console.log('{"manifest":"/private"}')
  `)
  for (const stream of ['stdout', 'stderr']) {
    await assert.rejects(capture(executable, { stream }, { cwd }), /^Error: Capture output too large$/)
  }
})

test('pre-cancelled calls never start the collector', async t => {
  const { cwd, executable } = await fixture(t, `fs.writeFileSync('started', '')`)
  await assert.rejects(capture(executable, {}, { cwd, signal: AbortSignal.abort('private') }), /^Error: Capture cancelled$/)
  assert.equal(existsSync(join(cwd, 'started')), false)
})

for (const mode of ['abort', 'timeout']) {
  test(`${mode} reaps a running collector before rejection`, async t => {
    const { cwd, executable } = await fixture(t, `
      process.on('SIGTERM', () => {})
      fs.writeFileSync('pid', String(process.pid))
      setTimeout(() => process.exit(1), 5000)
    `)
    const controller = new AbortController()
    const signal = controller.signal
    const timeoutMs = mode === 'abort' ? 3000 : 750
    const result = capture(executable, {}, { cwd, signal, timeoutMs })
    const rejected = assert.rejects(result, mode === 'abort' ? /Capture cancelled/ : /Capture timed out/)
    if (mode === 'abort') {
      await t.waitFor(async () => assert.ok(Number(await readFile(join(cwd, 'pid'), 'utf8')) > 0))
      controller.abort(new Error('private'))
    }
    await rejected
    const pid = Number(await readFile(join(cwd, 'pid'), 'utf8'))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.equal(getEventListeners(signal, 'abort').length, 0)
  })
}