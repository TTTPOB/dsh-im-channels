import { isAbsolute } from 'node:path'
import { createAsyncQueue } from './async.js'
import { createAttachmentDelivery } from './attachments.js'
import { compositionFor, ensureRoute, installNotifications, policySchema, routesOf, routeSchema } from './routes.js'
import z from '@deepseek-ai/schemastery'
import * as commands from '@deepseek-ai/dsh-im-session-commands'
import * as catalog from './catalog.js'
import { createMenus } from './menu.js'
import { installTransports } from '../transports.js'
import { builtins, collections, models, sessionCommands } from './commands.js'
import { admitMessage, createPolicies } from './policy.js'
import { createBatches } from './batches.js'
import { timingSchema } from './timing.js'
import { installWorkspace } from './workspace.js'

export const name = 'chat-router'
export const inject = [...commands.inject, 'satori', 'llm', 'sessionProjections']
export const Config = z.object({
  routes: z.array(routeSchema).default([]),
  policies: z.array(policySchema).default([]),
  defaults: z.array(z.object({
    platform: z.string().required(), sourcePrefix: z.string().required(), service: z.string().required(),
  })).default([]),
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
  installNotifications(ctx, routes, config)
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
  const resolve = createPolicies(ctx, config)
  const menus = config.modelCommands ? createMenus(ctx, catalog, config.menuTimeoutMs) : undefined
  function permissions(binding) {
    return { commands: binding.commands, modelCommands: !!menus && binding.caps.modelCommands === true,
      collect: binding.caps.collect === true }
  }
  installTransports(ctx, config, menus?.onClick, (bot, source) => {
    const binding = resolve(bot, source)
    if (binding?.policy) return permissions(binding)
  })

  const runCommand = await sessionCommands(ctx, name)
  ctx.on('im/message', async (event, next) => {
    const { message, source } = event
    const { chat, command } = message
    const binding = resolve(chat.bot, source)
    if (binding === undefined) return next()
    const ignored = { kind: 'ignored' }, handled = { kind: 'handled', by: name }
    if (!binding?.policy) {
      if (binding) ctx.logger.warn('IM policy service %s unavailable; check plugin registration and source bindings', binding.service)
      return ignored
    }
    const route = routes.get(chat.key)
    const deferred = route?.mode === 'async'
    if (deferred && binding.caps.async !== true) return ignored
    const collecting = !deferred && binding.caps.collect === true && batches.collecting(message)
    if (!await admitMessage(binding, message, 'intake', collecting) || !binding.active()) return ignored
    const consumed = await binding.policy.command(event)
    if (consumed === true) return handled
    if (consumed !== false || !binding.active()) return ignored

    const inbox = binding.transport.inbox?.(source, chat)
    const literal = inbox || (deferred && binding.caps.asyncCommandsAsText === true)
    const rights = permissions(binding)
    if (command && !literal) {
      if (route?.writable === false) return ignored
      if (rights.commands.includes(command.name) && Object.hasOwn(builtins, command.name)) {
        return runCommand(event, rights)
      }
      if (deferred) return ignored
      const model = rights.modelCommands && Object.hasOwn(models, command.name)
      const collection = rights.collect && Object.hasOwn(collections, command.name)
      if (!model && !collection) return ignored
    }

    const key = deferred ? `async:${chat.key}` : inbox ? source.id : `conversation:${chat.key}`
    const prior = sessions.deliveredTo(key, message.key)
    if (prior !== undefined) return { ...handled, sessions: [prior] }
    if (deferred) {
      await enqueue(message)
      return handled
    }
    const ensure = () => ensureRoute(ctx.im, key, compositionFor(config, route), chat.key, source.writable && route?.writable !== false)
    if (!inbox && route?.writable !== false && rights.modelCommands && await menus.handle(event, ensure, binding)) return handled
    const record = await ensure()
    await batches.accept(event, record, inbox, rights.collect)
    return { ...handled, sessions: [record.sessionId] }
  }, { prepend: true })
}
