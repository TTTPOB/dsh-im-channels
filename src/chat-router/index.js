import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import * as commands from '@deepseek-ai/dsh-im-session-commands'
import { accessError } from '../access.js'

export const name = 'chat-router'
export const inject = commands.inject
export const Config = z.object({
  agentPreset: z.string().required(),
  cwd: z.string().required(),
  provider: z.string().required(),
  model: z.string().required(),
  restrict: z.union([z.object({ allow: z.array(z.string()), deny: z.array(z.string()) }), z.const(undefined)]),
})

export async function apply(ctx, config) {
  const { agentPreset, cwd, provider, model, restrict } = config
  if (!isAbsolute(cwd)) throw new Error('chat-router requires an absolute cwd.')
  const composition = { agentPreset, cwd, provider, model, ...(restrict && { restrict }) }
  const { sessions } = ctx.im

  // Both listeners prepend. Install commands in this scope so the access check always runs first.
  await commands.apply(ctx, commands.Config({ resettable: ['dispatcher', name] }))
  ctx.on('im/message', async (event, next) => {
    const { message, source } = event
    const { chat, sender } = message
    const platform = chat.bot.split(':', 1)[0]
    if (!['telegram', 'weixin'].includes(platform) || !source.id.startsWith('im-connector:')) return next()

    // Access edits replace the source without restarting the adapter. Recheck queued messages too.
    const reason = accessError(source, platform)
    if (reason) return { kind: 'ignored', reason }
    if (sender.self || !source.users.includes(sender.id) ||
        (source.chats?.length && !source.chats.includes(chat.ref.id))) return { kind: 'ignored' }

    // Intake has already persisted the message and media references for im_history.
    if (!message.addressed) return { kind: 'ignored' }
    const outcome = await next()
    if (outcome.kind === 'handled') return outcome

    const key = `conversation:${chat.key}`
    const prior = sessions.deliveredTo(key, message.key)
    if (prior !== undefined) return { kind: 'handled', by: name, sessions: [prior] }
    const current = sessions.get(key)
    if (current && !isDeepStrictEqual(current.composition, composition)) {
      await sessions.reset(key, 'chat-router:composition', { expectedGeneration: current.generation })
    }
    const record = await sessions.ensure({
      key, owner: name, composition,
      bindings: [{ chat: chat.key, home: true, writable: source.writable }],
    })
    await event.deliver(record.sessionId, {
      mode: 'followup', media: true,
      header: [
        source.writable
          ? 'Use im_reply on this message. For files, use im_send_file with this message as quote.'
          : 'This chat is read-only.',
        'Image labels identify the attached images in order. Inspect the images directly; use im_read_image only for a missing image or an older message.',
      ].join('\n'),
    })
    return { kind: 'handled', by: name, sessions: [record.sessionId] }
  }, { prepend: true })
}
