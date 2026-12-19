import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import * as commands from '@deepseek-ai/dsh-im-session-commands'
import { accessError } from '../access.js'
import * as catalog from './catalog.js'
import { createMenus } from './menu.js'
import { installCallbacks, sendMenu } from '../telegram/menu.js'

import { inboxId, matchesInbox } from '../telegram/inbox.js'
import { installCommands, withHelp } from '../telegram/commands.js'
import { createBatches } from './batches.js'
import { timingSchema } from './timing.js'
import { installWorkspace } from './workspace.js'

export const name = 'chat-router'
export const inject = [...commands.inject, 'satori', 'llm', 'sessionProjections']
export const Config = z.object({
  commandLanguages: z.array(z.string()).default(['zh', 'en']),
  attachmentMode: z.union([z.const('workspace'), z.const('inline')]).default('workspace'),
  attachmentConcurrency: z.natural().min(1).max(16).default(3),
  batching: timingSchema,
  initialEffort: z.string(),
  modelCommands: z.boolean().default(true),
  menuTimeoutMs: z.natural().min(1).default(300000),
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

  if (config.initialEffort !== undefined) {
    ctx.on('agent/created', async ({ agent, source }) => {
      if (source !== 'startup') return
      const record = sessions.get(agent.session.id)
      if (record?.owner !== name || record.composition.agentPreset !== agentPreset ||
          record.composition.provider !== provider || record.composition.model !== model) return
      const { modelSelection } = ctx.sessionProjections.getProjections(agent.session, ['modelSelection']).values
      if (modelSelection?.next !== null) return
      const current = agent.model.current()
      if (current?.provider !== provider || current.model !== model || current.reasoningEffort !== undefined) return
      const initial = await catalog.validateSelection(ctx, { provider, model, reasoningEffort: config.initialEffort })
      agent.model.select(initial)
    })
  }

  installWorkspace(ctx, name)
  installCommands(ctx, config)
  const batches = await createBatches(ctx, config.batching, config)
  const menus = config.modelCommands ? createMenus(ctx, catalog, sendMenu, config.menuTimeoutMs) : undefined
  if (menus) installCallbacks(ctx, menus.onClick)

  // Both listeners prepend. Install commands in this scope so the access check always runs first.
  await commands.apply(ctx, commands.Config({ resettable: ['dispatcher', name] }))
  ctx.on('im/message', async (event, next) => {
    const { message, source } = event
    const { chat, sender } = message
    const platform = chat.bot.split(':', 1)[0]
    const inbox = source.id.startsWith('telegram-inbox:')
    if (!inbox && (!['telegram', 'weixin'].includes(platform) || !source.id.startsWith('im-connector:'))) return next()
    if (sender.self || (inbox && !matchesInbox(source, chat))) return { kind: 'ignored' }
    if (!inbox) {
      if (ctx.im.sources.get(inboxId(chat.key))) return { kind: 'ignored' }
      // Access edits replace the source without restarting the adapter. Recheck queued messages too.
      const reason = accessError(source, platform)
      if (reason) return { kind: 'ignored', reason }
      if (!source.users.includes(sender.id) || (source.chats?.length && !source.chats.includes(chat.ref.id))) {
        return { kind: 'ignored' }
      }
      if (!message.addressed && (message.command || !batches.collecting(message))) return { kind: 'ignored' }
      const outcome = await withHelp(event, next, config.modelCommands)
      if (outcome.kind === 'handled') return outcome
    }

    const key = inbox ? inboxId(chat.key) : `conversation:${chat.key}`
    const prior = sessions.deliveredTo(key, message.key)
    if (prior !== undefined) return { kind: 'handled', by: name, sessions: [prior] }
    const current = sessions.get(key)
    if (current && !isDeepStrictEqual(current.composition, composition)) {
      await sessions.reset(key, 'chat-router:composition', { expectedGeneration: current.generation })
    }
    const ensure = () => sessions.ensure({
      key, owner: name, composition,
      bindings: [{ chat: chat.key, home: true, writable: source.writable }],
    })
    if (!inbox && menus && await menus.handle(event, ensure)) return { kind: 'handled', by: name }
    if (!inbox && message.command && !['collect', 'cancel', 'done'].includes(message.command.name)) return { kind: 'ignored' }
    const record = await ensure()
    await batches.accept(event, record)
    return { kind: 'handled', by: name, sessions: [record.sessionId] }
  }, { prepend: true })
}
