function home(record) {
  return record.bindings.find(binding => binding.home)?.chat
}

function initialTitle(im, record) {
  const key = home(record)
  if (!key) return
  const chat = im.chat(key)
  const platform = key.split(':', 1)[0]
  if (platform !== 'telegram' && platform !== 'weixin') return
  const label = platform === 'telegram' ? 'Telegram' : '微信'
  const inbound = im.history.before(key, Number.MAX_SAFE_INTEGER, 1, m => !m.sender.self)[0]
  const ref = chat?.ref ?? inbound?.chat.ref
  const direct = ref?.type !== 'group'
  const name = [ref?.name, inbound?.chat.ref.name, direct && inbound?.sender.name]
    .find(value => typeof value === 'string' && value.trim() && value !== ref?.id && value !== inbound?.sender.id)
  if (name) return `${label} · ${name.trim()}`
  // iLink supplies identifiers, not contact names. Never use a sender ID as a display label.
  const peers = im.sessions.list({ owner: record.owner }).filter(r => home(r)?.startsWith(`${platform}:`))
    .sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key))
  const number = peers.findIndex(r => r.key === record.key) + 1
  return `${label} · ${direct ? '私聊' : '群聊'} ${number}`
}

export function installWorkspace(ctx, owner) {
  ctx.inject(['workspaceRegistry', 'sessionTitle', 'sessions', 'sessionPersistence', 'im'], scope => {
    const { im, workspaceRegistry, sessionTitle, sessions, sessionPersistence } = scope
    let disposed = false
    scope.effect(() => () => { disposed = true })
    const warn = error => scope.logger.warn('IM workspace registration failed: %s', error.name)
    async function attach(record, session) {
      if (disposed || record?.owner !== owner) return
      const workspace = await workspaceRegistry.create(record.composition.cwd)
      if (disposed) return
      await workspace.attachSession(record.sessionId)
      if (disposed || !session || sessionTitle.get(session)) return
      const title = initialTitle(im, record)
      if (title) sessionTitle.rename(session, title)
    }
    scope.on('agent/created', ({ agent }) => attach(im.sessions.get(agent.session.id), agent.session).catch(warn))

    // A reserved IM generation may have no persisted Session until the first delivery.
    async function restore() {
      await scope.get('loader')?.await()
      for (const record of im.sessions.list({ owner })) {
        if (disposed) return
        try {
          const live = sessions.get(record.sessionId)
          if (live) await attach(record, live)
          else if (await sessionPersistence.stat(record.sessionId)) {
            const workspace = await workspaceRegistry.create(record.composition.cwd)
            if (disposed || workspace.sessionIds.includes(record.sessionId)) continue
            await workspace.attachSession(record.sessionId)
            // Opening an unbound legacy session runs the same title initializer as normal resume.
            if (!disposed && !workspaceRegistry.archivedSessionIds.includes(record.sessionId)) {
              await im.sessions.agent(record.sessionId)
            }
          }
        } catch (error) { warn(error) }
      }
    }
    void restore().catch(warn)
  })
}