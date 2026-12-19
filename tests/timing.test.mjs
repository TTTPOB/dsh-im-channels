import test from 'node:test'
import assert from 'node:assert/strict'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import z from '@deepseek-ai/schemastery'
import { advance, timingSchema } from '../src/chat-router/timing.js'

const message = (...children) => ({ content: h('message', ...children) })
const text = message(h.text('next'))
const photo = message(h('img'))
const config = timingSchema({ textMs: 12, singleMediaMs: 50, multiMediaMs: 80, slowMediaMs: 120, slowGapMs: 40, maxWaitMs: 210 })

test('a text-only forward restarts the text window with batching omitted', () => {
  const { batching } = z.object({ batching: timingSchema })({})
  const first = advance(undefined, text, 100, batching)
  const forwarded = message(h('forward', h('message', h.text('quoted'))))
  const next = advance(Object.freeze(first), forwarded, first.deadline - 1, batching)
  assert.equal(next.deadline, first.deadline - 1 + batching.textMs)
  assert.equal(next.lastMedia, undefined)
  assert.equal(next.mediaCount, 0)
})

test('nested attachments count individually, even in a single forwarded message', () => {
  const forward = message(h('forward', h('message', h('img'), h('audio')), h('message', h('file'), h('video'))))
  const batch = advance(undefined, forward, 30, config)
  assert.equal(batch.mediaCount, 4)
  assert.equal(batch.deadline, 30 + config.multiMediaMs)
})

test('only media gaps trigger the slow window, which survives rapid follow-ups', () => {
  const first = advance(undefined, photo, 0, config)
  assert.equal(first.deadline, config.singleMediaMs)
  const rapid = advance(first, photo, config.slowGapMs - 1, config)
  assert.equal(rapid.delay, config.multiMediaMs)
  const caption = advance(rapid, text, 60, config)
  assert.equal(caption.deadline, 60 + config.multiMediaMs)
  const slow = advance(caption, photo, rapid.lastMedia + config.slowGapMs, config)
  assert.equal(slow.delay, config.slowMediaMs)
  const more = advance(slow, photo, slow.lastMedia + 1, config)
  assert.equal(more.delay, config.slowMediaMs)
  assert.equal(more.mediaCount, 4)
})

test('repeated extensions stop at the first arrival plus the maximum wait', () => {
  let batch = advance(undefined, text, 100, config)
  batch = advance(batch, photo, 110, config)
  for (let now = 150; now <= 300; now += 30) batch = advance(batch, text, now, config)
  assert.equal(batch.deadline, 100 + config.maxWaitMs)
})
