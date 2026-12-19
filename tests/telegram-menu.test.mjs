import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Satori from '@deepseek-ai/cordis-plugin-im-core'
import TelegramBot from '@deepseek-ai/cordis-plugin-im-adapter-telegram'
import { installCallbacks, sendMenu } from '../src/telegram/menu.js'

const view = {
  text: '选择 <模型> & 供应商',
  buttons: [
    { id: 'imsel:abcdef12-123:0', label: '模型 A' },
    { id: 'imsel:abcdef12-123:1', label: '模型 B' },
  ],
}

function buttons(markup) {
  assert.equal(markup.type, 'inline')
  return markup.buttons.flat().map(button => {
    assert.equal(button.type, 'callback')
    return { label: button.text, id: new TextDecoder().decode(button.data) }
  })
}

test('native keyboard clicks edit the original Telegram message and acknowledge the query', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Satori).await()
  ctx.provide('telegram-store', {})
  const bot = new TelegramBot(ctx, TelegramBot.Config({
    apiId: 1, apiHash: 'synthetic', account: { type: 'bot', token: '123:test' },
  }))
  bot.selfId = '123'
  const query = { id: 42, chat: { type: 'chat', id: -321 }, user: { type: 'user', id: 78 }, messageId: 91 }
  const sent = [], edits = [], clicks = [], announced = []
  let answer
  bot.run = {
    controller: new AbortController(), loggedIn: Promise.resolve(),
    client: {
      async sendText(peer, text, options) {
        sent.push({ peer, text, options })
        return { id: query.messageId, date: new Date() }
      },
      async editMessage(params) { edits.push(params) },
      async answerCallbackQuery(id, result) { answer.resolve({ id, result }) },
    },
  }
  const chat = { type: 'group', id: String(query.chat.id) }
  await sendMenu({ reply: content => bot.send({ chat }, content) }, view)
  assert.equal(sent[0].peer, query.chat.id)
  assert.equal(sent[0].text.text, view.text)
  const keyboard = buttons(sent[0].options.replyMarkup)
  assert.deepEqual(keyboard, view.buttons)
  const next = { text: '选择强度', buttons: [{ id: 'imsel:abcdef12-456:0', label: '高' }] }
  const closed = { text: '已切换', buttons: [] }
  const hint = '菜单已失效'
  ctx.on('send', (_, result) => announced.push(result.handle.parts[0].id))
  installCallbacks(ctx, async click => {
    clicks.push(click)
    await new Promise(resolve => setImmediate(resolve))
    if (clicks.length === 3) return hint
    await click.edit(clicks.length === 1 ? next : closed)
  })
  async function press(dataStr) {
    answer = Promise.withResolvers()
    await bot.answerCallback(bot.run, { ...query, dataStr })
    const reply = await answer.promise
    assert.equal(reply.id, query.id)
    return reply.result
  }
  assert.deepEqual(await press(keyboard[1].id), {})
  assert.equal(clicks[0].bot, bot)
  assert.equal(clicks[0].id, keyboard[1].id)
  assert.equal(clicks[0].chatId, chat.id)
  assert.equal(clicks[0].senderId, String(query.user.id))
  assert.deepEqual(buttons(edits[0].replyMarkup), next.buttons)
  assert.deepEqual(await press(next.buttons[0].id), {})
  assert.equal(edits[1].replyMarkup, undefined)
  assert.deepEqual(await press(keyboard[0].id), { text: hint })
  assert.deepEqual(edits.map(edit => [edit.chatId, edit.message, edit.text.text]),
    [next, closed].map(page => [query.chat.id, query.messageId, page.text]))
  assert.deepEqual(announced, edits.map(() => `${chat.id}:${query.messageId}`))
  assert.equal(sent.length, 1)
})

test('other platforms and unrelated Telegram buttons retain control of their answers', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const calls = []
  installCallbacks(ctx, click => calls.push(click))
  for (const [platform, id] of [['weixin', view.buttons[0].id], ['telegram', 'other:1']]) {
    const button = { bot: { platform }, id, defer: () => calls.push('defer'), respond: () => calls.push('reply') }
    await ctx.parallel('interaction/button', { button })
  }
  assert.deepEqual(calls, [])
})
