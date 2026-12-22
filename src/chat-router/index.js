import { isAbsolute } from 'node:path'
import { createAsyncQueue } from './async.js'
import { createAttachmentDelivery } from './attachments.js'
import { compositionFor, ensureRoute, installNotifications, policySchema, routesOf, routeSchema } from './routes.js'
import z from '@deepseek-ai/schemastery'
import * as commands from '@deepseek-ai/dsh-im-session-commands'
import { accessError } from '../access.js'
import * as catalog from './catalog.js'
import { createMenus } from './menu.js'
import { installCallbacks, sendMenu } from '../telegram/menu.js'

import { inboxId, matchesInbox } from '../telegram/inbox.js'
import { installCommands, withHelp } from '../telegram/commands.js'
import { admitMessage, policyFor, policyService } from './policy.js'
import { createBatches } from './batches.js'
import { timingSchema } from './timing.js'
import { installWorkspace } from './workspace.js'

export const name = 'chat-router'
export const inject = [...commands.inject, 'satori', 'llm', 'sessionProjections']
export const Config = z.object({
  routes: z.array(routeSchema).default([]),
  policies: z.array(policySchema).default([]),
  captureConcurrency: z.natural().min(1).max(16).default(3),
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
  const { cwd, provider, model } = config
  if (!isAbsolute(cwd)) throw new Error('chat-router requires an absolute cwd.')
  const routes = routesOf(config)
  const { sessions } = ctx.im

  if (config.initialEffort !== undefined) {
    ctx.on('agent/created', async ({ agent, source }) => {
      if (source !== 'startup') return
      const record = sessions.get(agent.session.id)
      const home = record?.bindings.find(b => b.home)?.chat
      if (record?.owner !== name || record.composition.agentPreset !== compositionFor(config, routes.get(home)).agentPreset ||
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
  installNotifications(ctx, routes)
  ctx.on('im/before-send', async (draft, next) => {
    if (routes.get(draft.chat)?.writable !== false) return next()
    draft.drop = 'This IM route is read-only.'
  }, { prepend: true })
  const controller = new AbortController()
  const attachments = createAttachmentDelivery(ctx.im, config, controller.signal)
  const enqueue = [...routes.values()].some(r => r.mode === 'async')
    ? await createAsyncQueue(ctx, config, routes, attachments) : undefined
  const batches = await createBatches(ctx, config.batching, config, attachments, routes, enqueue)
  ctx.effect(() => () => controller.abort())
  const menus = config.modelCommands ? createMenus(ctx, catalog, sendMenu, config.menuTimeoutMs) : undefined
  if (menus) installCallbacks(ctx, menus.onClick)

  // Both listeners prepend. Install commands in this scope so the access check always runs first.
  await commands.apply(ctx, commands.Config({ resettable: ['dispatcher', name] }))
  ctx.on('im/message', async (event, next) => {
    const { message, source } = event
    const { chat, sender } = message
    const platform = chat.bot.split(':', 1)[0]
    const route = routes.get(chat.key)
    const managed = config.policies.some(p => p.platform === platform)
    const inbox = !managed && source.id.startsWith('telegram-inbox:')
    if (managed) {
      const policy = policyService(ctx, policyFor(config.policies, message, source))
      if (!policy || !await admitMessage(policy, message, source, 'intake')) return { kind: 'ignored' }
      const handled = await policy.command(event)
      if (handled === true) return { kind: 'handled', by: name }
      if (handled !== false) return { kind: 'ignored' }
      if (message.command) {
        if (!['new', 'stop'].includes(message.command.name) || route?.writable === false) return { kind: 'ignored' }
        // Session commands delegate unaddressed input. Use the policy decision without altering stored history.
        event.message = { ...message, addressed: true }
        try { return await next() } finally { event.message = message }
      }
    } else if (inbox) {
      if (sender.self || !matchesInbox(source, chat)) return { kind: 'ignored' }
    } else {
      if (!['telegram', 'weixin'].includes(platform) || !source.id.startsWith('im-connector:')) return next()
      if (sender.self) return { kind: 'ignored' }
      if (ctx.im.sources.get(inboxId(chat.key))) return { kind: 'ignored' }
      // Access edits replace the source without restarting the adapter. Recheck queued messages too.
      const reason = accessError(source, platform)
      if (reason) return { kind: 'ignored', reason }
      if (!source.users.includes(sender.id) || (source.chats?.length && !source.chats.includes(chat.ref.id))) {
        return { kind: 'ignored' }
      }
      if (!message.addressed && (message.command || !batches.collecting(message))) return { kind: 'ignored' }
      if (route?.mode !== 'async') {
        if (route?.writable === false && message.command) return { kind: 'ignored' }
        const outcome = await withHelp(event, next, config.modelCommands)
        if (outcome.kind === 'handled') return outcome
      }
    }

    const key = inbox ? inboxId(chat.key) : `conversation:${chat.key}`
    const prior = sessions.deliveredTo(key, message.key)
    if (prior !== undefined) return { kind: 'handled', by: name, sessions: [prior] }
    if (route?.mode === 'async') {
      await enqueue(message)
      return { kind: 'handled', by: name }
    }
    const ensure = () => ensureRoute(ctx.im, key, compositionFor(config, route), chat.key, source.writable && route?.writable !== false)
    if (!managed && !inbox && route?.writable !== false && menus && await menus.handle(event, ensure)) return { kind: 'handled', by: name }
    if (!inbox && message.command && !['collect', 'cancel', 'done'].includes(message.command.name)) return { kind: 'ignored' }
    const record = await ensure()
    await batches.accept(event, record, managed)
    return { kind: 'handled', by: name, sessions: [record.sessionId] }
  }, { prepend: true })
}
