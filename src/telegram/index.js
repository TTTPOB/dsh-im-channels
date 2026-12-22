import TelegramBot, { accountId } from '@deepseek-ai/cordis-plugin-im-adapter-telegram'
import z from '@deepseek-ai/schemastery'
import { enableLocalUploads } from '../local-files.js'
import { accessError, assertAccess } from '../access.js'
import { registerTransport } from '../transports.js'
import { installCommands } from './commands.js'
import { installCallbacks, sendMenu } from './menu.js'
import { captureIngest } from './forward.js'
import { assertInboxChannel, inboxId, installInbox, matchesInbox } from './inbox.js'

export const name = 'im-connector-telegram'
export const inject = ['imConnector', 'telegram-store']
export const Config = z.object({
  bot: z.union([z.object({
    appId: z.string().required(),
    inboxChannelId: z.string(),
    users: z.array(z.string()).required(),
    chats: z.array(z.string()).required(),
  }), z.const(undefined)]),
})

// DSH indexes a message per bot. Telegram can reuse a number in another chat.
function scopeMessage(message) {
  const prefix = `${message.chat.id}:`
  message.id = prefix + message.id
  if (message.quote) message.quote.id = prefix + message.quote.id
  return message
}

function nativeId(chat, id) {
  if (/^\d+$/.test(id)) return id
  const prefix = `${chat.id}:`
  if (!id.startsWith(prefix)) throw new Error('Telegram message belongs to a different chat.')
  return id.slice(prefix.length)
}

class ConnectorTelegramBot extends TelegramBot {
  createClient() {
    const client = super.createClient()
    this.takeIngest = captureIngest(client, this.ctx.logger, this.config.receiveOutgoing)
    return client
  }

  async getMessage(chat, id) {
    return scopeMessage(await super.getMessage(chat, nativeId(chat, id)))
  }

  async sendPayload(payload, target, ctx) {
    const quote = ctx.quote === undefined ? undefined : nativeId(target.chat, ctx.quote)
    const part = await super.sendPayload(payload, target, { ...ctx, quote })
    return { ...part, id: `${target.chat.id}:${part.id}` }
  }

  createReaction(message, emoji) {
    return super.createReaction({ ...message, id: nativeId(message.chat, message.id) }, emoji)
  }

  deleteReaction(message, emoji) {
    return super.deleteReaction({ ...message, id: nativeId(message.chat, message.id) }, emoji)
  }

  async receive(session) {
    if (session.type !== 'message') return super.receive(session)
    const message = scopeMessage(session.message)
    const ingest = this.takeIngest?.(message.id)
    if (ingest) message.referrer.ingest = ingest
    if (this.ctx?.get('im')?.sources.get(inboxId(`${this.id}|${message.chat.id}`))) return super.receive(session)
    const blocks = message.content.children
    // Telegram wraps text in a paragraph; IM intake parses only top-level text.
    const paragraph = blocks[0]?.type === 'p' ? blocks[0] : undefined
    const head = paragraph ? paragraph.children[0] : blocks[0]
    const command = head?.type === 'text' && /^(\s*\/[\w.-]+)(?:@(\w+))?(?=\s|$)/.exec(head.attrs.content)
    if (!command) return super.receive(session)
    const [, verb, recipient] = command
    if (recipient) {
      if (recipient.toLowerCase() !== this.username.toLowerCase()) return
      head.attrs.content = verb + head.attrs.content.slice(command[0].length)
      message.mentions.self = true
    }
    if (paragraph) blocks.splice(0, 1, ...paragraph.children)
    await super.receive(session)
  }
}

function satoriId(appId) {
  if (!/^[1-9]\d*$/.test(appId)) throw new Error('Telegram appId must be the numeric bot ID.')
  return `telegram:${appId}`
}

function adapterConfig(bot, _options, secret) {
  assertAccess(bot.access)
  const account = { type: 'bot', token: secret }
  if (accountId(account) !== satoriId(bot.appId)) {
    throw new Error('Telegram bot ID does not match the BotFather token.')
  }
  const id = process.env.TELEGRAM_API_ID?.trim()
  const apiHash = process.env.TELEGRAM_API_HASH?.trim()
  if (!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || !apiHash) {
    throw new Error('Set TELEGRAM_API_ID and TELEGRAM_API_HASH for the Telegram MTProto application.')
  }
  return { apiId: Number(id), apiHash, account }
}

export async function apply(ctx, { bot }) {
  enableLocalUploads(ctx)
  if (bot?.inboxChannelId !== undefined) assertInboxChannel(bot.inboxChannelId, bot.chats)
  registerTransport(ctx, 'telegram', {
    label: 'Telegram', sendMenu, installCallbacks, installCommands,
    inboxKey: inboxId, inbox: matchesInbox,
    privateId: id => /^[1-9]\d*$/.test(id),
    privateSource: (source, id) => source.id.startsWith('im-connector:') && source.writable && !accessError(source) &&
      source.chats.includes(id) && source.users.includes(id),
  })
  const connector = ctx.imConnector
  let create
  if (bot) {
    const id = satoriId(bot.appId)
    const access = { users: bot.users, chats: bot.chats, writable: true }
    assertAccess(access)
    if (bot.inboxChannelId !== undefined) installInbox(ctx, id, bot.inboxChannelId)
    const existing = connector.list().find(item => item.satoriId === id)
    if (existing) {
      // Apply grants before restoring the adapter. Preserve the operator's enabled switch.
      await connector.update(existing.id, { access })
    } else {
      const secret = process.env.TELEGRAM_BOT_TOKEN?.trim()
      if (!secret) throw new Error('Set TELEGRAM_BOT_TOKEN for initial registration.')
      adapterConfig({ ...bot, access }, {}, secret)
      create = { platform: 'telegram', appId: bot.appId, label: id, secret, access }
    }
  }
  ctx.effect(() => ctx.imConnector.registerPlatform({
    id: 'telegram', options: z.object({}), adapter: ConnectorTelegramBot, satoriId, adapterConfig,
  }), 'imConnector.registerPlatform(telegram)')
  if (create) await connector.create(create)
}
