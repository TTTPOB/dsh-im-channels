import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import pLimit from 'p-limit'
import { countMedia } from './timing.js'

function relativeName(directory, chat, id, name) {
  const folder = createHash('sha256').update(chat).digest('hex').slice(0, 8)
  const leaf = posix.basename(name.replaceAll('\\', '/')).replace(/[\p{Cc}<>]/gu, '_') || 'file'
  const suffix = posix.extname(leaf)
  const safe = Buffer.byteLength(leaf) <= 136 ? leaf : 'file' + (Buffer.byteLength(suffix) <= 32 ? suffix : '')
  return `${directory}/${folder}/${id}-${safe}`
}

function allowed(record, message) {
  const { restrict } = record.composition
  if (restrict?.deny?.includes('im_read_file') || (restrict?.allow && !restrict.allow.includes('im_read_file'))) return false
  return record.bindings.some(binding => binding.chat === message.chat.key &&
    (binding.thread === undefined || binding.thread === message.thread?.id))
}

// One limiter per router, shared across all concurrent chats and senders.
export function createAttachmentDelivery(im, { attachmentMode, attachmentConcurrency }, signal) {
  const limit = pLimit(attachmentConcurrency)
  return async (record, content, active, forceWorkspace = false) => {
    if (!forceWorkspace && attachmentMode === 'inline') return { media: true }
    const refs = []
    for (const message of content) {
      const count = countMedia(message.content)
      for (let i = 1; i <= count && refs.length < im.config.media.maxItems; i++) {
        refs.push({ message, id: `${message.seq}.${i}` })
      }
    }
    if (!refs.length) return { media: false }
    const notes = [
      'Use existing local paths instead of downloading the same attachments again. Use im_read_file only for a missing path when needed.',
      'Use read_image only for images needed for the task. If images arrive without a clear request, inspect the first image to infer intent. Do not inspect the entire batch by default.',
    ]
    if (!im.config.media.download || !refs.every(({ message }) => allowed(record, message))) return { media: false, notes }
    const agent = await im.sessions.agent(record.sessionId)
    const fs = agent.ctx.get('fs')
    const directory = agent.ctx.get('workingDirectory')
    const policy = fs?.sandboxMode === undefined ? undefined : agent.ctx.get('sandboxPolicy')
    const canStage = () => !signal.aborted && active() && im.sessions.get(record.sessionId)?.sessionId === record.sessionId
    if (!fs || !directory || (fs.sandboxMode !== undefined && !policy) || !canStage()) return { media: false, notes }
    let cwd
    try { cwd = await directory.ensure(agent, signal) }
    catch { return { media: false, notes } }
    const paths = await Promise.all(refs.map(({ message, id }) => limit(async () => {
      if (!canStage()) return
      try {
        const chat = message.chat.key
        const item = await im.media.readFile(chat, id, signal, stored => stored.key === message.key && allowed(record, stored))
        if (!item.file || !item.data || !canStage()) return
        const relative = relativeName(im.config.tools.fileDir, chat, id, item.file.attachment.name)
        const target = await fs.resolve(relative, { cwd, signal })
        if (!canStage()) return
        await fs.writeBytes(target, item.data, undefined, signal, policy?.resolve({ session: agent.session }))
        return { id, path: fs.processPath(target) }
      } catch {
        // A failed item retains its original IM label for a later on-demand read.
        return undefined
      }
    })))
    const files = paths.filter(Boolean)
    return { media: false, files, notes: [...notes, ...files.map(file => `#${file.id} ${JSON.stringify(file.path)}`)] }
  }
}