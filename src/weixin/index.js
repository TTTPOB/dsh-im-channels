import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { Adapter, ElementRegistry, PlatformError, Status, h } from '@deepseek-ai/cordis-plugin-im-core'
import z from '@deepseek-ai/schemastery'
import { FileStorage, MediaType, MessageBuilder, WeChatBot } from '@wechatbot/wechatbot'
import { enableLocalUploads } from '../local-files.js'
import { assertAccess } from '../access.js'
import { registerTransport } from '../transports.js'

export const name = 'im-connector-weixin'
export const inject = ['imConnector']
export const Config = z.object({ storageDir: z.string().required() })

async function provision({ signal, notify, prompt }) {
  const client = new WeChatBot({ signal, storage: 'memory', autoRelogin: false, logLevel: 'silent' })
  const credentials = await client.login({ callbacks: {
    onQrUrl: url => notify({ message: '请用微信扫码并确认登录', url }),
    onVerifyCode: retry => prompt({ kind: 'secret', message: retry ? '请重新输入微信配对码' : '请输入微信配对码', signal }),
  } })
  return { appId: credentials.accountId, owner: credentials.userId, secret: JSON.stringify(credentials) }
}

function satoriId(appId) {
  if (!/^[\w.@-]+$/.test(appId)) throw new Error('Invalid Weixin iLink bot ID.')
  return `weixin:${appId}`
}

function credentialsOf(appId, secret) {
  let credentials
  try {
    credentials = JSON.parse(secret)
  } catch {
    throw new Error('Invalid Weixin credentials. Pair this bot again.')
  }
  if (credentials?.accountId !== appId || !credentials.token || !credentials.userId || !credentials.baseUrl) {
    throw new Error('Weixin credentials are missing or belong to another bot.')
  }
  return credentials
}

// The connector owns credentials. Only protocol state lives on disk here.
class BotStorage extends FileStorage {
  constructor(directory, credentials) {
    super(directory)
    this.credentials = credentials
  }

  async get(key) {
    return key === 'credentials' ? this.credentials : super.get(key)
  }
}

function keyOf(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function attachment(el, ctx) {
  return ctx.resource(el.type === 'img' ? 'image' : el.type, el.attrs.src, { name: el.attrs.name })
}

const textMode = {
  id: 'text', limits: {},
  elements: new ElementRegistry()
    .register('text', el => el.attrs.content)
    .register('br', () => '\n')
    .register('p', (el, ctx) => [...ctx.render(el.children), '\n'])
    .register('img', attachment, { variants: ['inline'] })
    .register('video', attachment)
    .register('audio', attachment)
    .register('file', attachment),
  assemble(nodes) {
    const parts = []
    let text = ''
    for (const node of nodes) {
      if (typeof node === 'string') text += node
      else {
        if (text.trim()) parts.push(text.trimEnd())
        parts.push(node)
        text = ''
      }
    }
    if (text.trim()) parts.push(text.trimEnd())
    return parts
  },
  serialize({ draft, resolved }) {
    return typeof draft === 'string' ? draft : resolved.get(draft).extra ?? draft
  },
}

class WeixinBot extends Adapter {
  modes = { text: textMode }
  modeOrder = ['text']

  constructor(ctx, config) {
    super(ctx, config, { platform: 'weixin', id: satoriId(config.appId) })
    this.selfId = config.appId
    this.storage = new BotStorage(config.directory, config.credentials)
    this.defineInternalRoute('/media/:key/:index', async ({ params, signal }) => {
      const record = await this.storage.get(`in-${params.key}`)
      const item = record?.media[params.index]
      if (!item) return new Response(null, { status: 404 })
      signal.throwIfAborted()
      const data = await this.client.downloadRaw(item.media, item.aeskey)
      return new Response(data)
    })
  }

  async connect() {
    this.controller = new AbortController()
    const { signal } = this.controller
    const client = this.client = new WeChatBot({ storage: this.storage, signal, messageCacheSize: 0, autoRelogin: false, logLevel: 'silent' })
    // SDK 2.4 awaits onMessage and retries the entire poll on rejection.
    client.onMessage(message => this.accept(message, signal))
    client.on('error', () => {
      if (!signal.aborted) {
        this.status = Status.RECONNECT
        this.ctx.logger.warn(`[${this.id}] Weixin receive failed; retrying from the last cursor.`)
      }
    })
    client.on('poll:success', () => { if (!signal.aborted) this.online() })
    client.on('session:expired', () => this.offline(new Error('Weixin session expired. Pair this bot again.')))
    await client.login()
    signal.throwIfAborted()
    this.online()
    this.poll = client.start().catch(() => {
      if (!signal.aborted) this.offline(new Error('Weixin polling stopped. Check the bot storage.'))
    })
  }

  async disconnect() {
    this.controller.abort()
    this.client.stop()
    await this.poll
  }

  async accept(incoming, signal) {
    signal.throwIfAborted()
    const { raw, userId, timestamp, quotedMessage } = incoming
    if (raw.group_id) return
    const id = String(incoming.messageId || raw.client_id || keyOf(userId, raw.create_time_ms, raw.seq, raw.item_list))
    const key = keyOf(this.id, userId, id)
    const media = []
    const children = []
    for (const item of raw.item_list) {
      const text = item.text_item?.text ?? item.voice_item?.text
      if (text) children.push(h('text', { content: text }))
      const part = item.image_item ?? item.file_item ?? item.video_item ?? item.voice_item
      if (!part?.media) continue
      const type = item.image_item ? 'img' : item.video_item ? 'video' : item.voice_item ? 'audio' : 'file'
      const src = this.getInternalUrl(`/media/${key}/${media.length}`)
      media.push({ media: part.media, aeskey: part.aeskey })
      children.push(h(type, { src, ...(part.file_name ? { name: part.file_name } : {}) }))
    }
    if (!children.length) return
    // Keep CDN keys and reply tokens out of IM content, URLs and session logs.
    await this.storage.set(`in-${key}`, { userId, token: raw.context_token, media })
    const message = {
      id, chat: { id: userId, type: 'direct' }, sender: { id: userId },
      content: h('message', ...children), time: timestamp.getTime(), referrer: { bot: this.id, key },
      mentions: { self: false, all: false, users: [] },
      ...(quotedMessage?.messageId ? { quote: { id: quotedMessage.messageId } } : {}),
    }
    signal.throwIfAborted()
    await this.receive(this.session({ type: 'message', id, timestamp: message.time, message }))
  }

  resourceScope(target) { return target.chat.id }

  async replyToken({ chat, referrer }) {
    const record = referrer?.bot === this.id && await this.storage.get(`in-${referrer.key}`)
    if (!record?.token || record.userId !== chat.id || chat.type !== 'direct') {
      throw new PlatformError('invalid', 'Weixin requires a reply to a message in this chat.', { published: 'no' })
    }
    return record.token
  }

  async upload(ref, userId, ctx) {
    await this.replyToken(ctx.target)
    const { data, name } = await ctx.fetch(ref.src, ctx.signal)
    const mediaType = ref.kind === 'image' ? MediaType.IMAGE : ref.kind === 'video' ? MediaType.VIDEO : MediaType.FILE
    const { media, encryptedFileSize } = await this.client.upload({ data: Buffer.from(data), mediaType, userId })
    const extra = { kind: ref.kind, media, encryptedFileSize, size: data.length, fileName: ref.meta.name ?? name ?? 'file.bin' }
    return { key: randomUUID(), extra, expiresAt: Date.now() }
  }

  async sendPayload(payload, target, { options }) {
    const token = await this.replyToken(target)
    options.signal?.throwIfAborted()
    const userId = target.chat.id
    let result
    if (typeof payload === 'string') {
      result = await this.client.reply({ userId, _contextToken: token }, payload)
    } else {
      const builder = MessageBuilder.to(userId, token)
      const { kind, media, encryptedFileSize, size, fileName } = payload
      if (kind === 'image') builder.image({ media, midSize: encryptedFileSize })
      else if (kind === 'video') builder.video({ media, videoSize: encryptedFileSize })
      else builder.file({ media, size, fileName })
      result = await this.client.sendRaw(builder.build())
    }
    return { id: result.messageId ?? randomUUID(), kind: 'message', time: Date.now() }
  }

  classify(error) {
    return PlatformError.is(error) ? error : new PlatformError('fatal', 'Weixin publication failed.')
  }
}

export function apply(ctx, { storageDir }) {
  enableLocalUploads(ctx)
  if (!isAbsolute(storageDir)) throw new Error('Weixin storageDir must be an absolute path.')
  registerTransport(ctx, 'weixin', { label: '微信' })
  ctx.effect(() => ctx.imConnector.registerPlatform({
    id: 'weixin', options: z.object({}), adapter: WeixinBot, satoriId, provision,
    adapterConfig(bot, _options, secret) {
      assertAccess(bot.access, 'weixin')
      const credentials = credentialsOf(bot.appId, secret)
      return { appId: bot.appId, directory: join(storageDir, keyOf(bot.id)), credentials }
    },
  }), 'imConnector.registerPlatform(weixin)')
}
