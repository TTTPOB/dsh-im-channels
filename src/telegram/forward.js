// The adapter can discard service/outgoing updates without calling receive().
const MAX_PENDING = 1024

function source(forward) {
  if (!forward) return null
  const result = {}
  try {
    const name = forward.sender.displayName
    if (name) result.name = name
  } catch {
    // mtcute cannot resolve a missing peer or a header with no sender.
  }
  const date = forward.date?.getTime()
  if (Number.isFinite(date)) result.date = date
  // mtcute's fromMessageId only exposes savedFromMsgId, not channelPost.
  const id = forward.raw?.channelPost ?? forward.fromMessageId
  if (Number.isSafeInteger(id) && id > 0) result.messageId = id
  return result
}

export function captureIngest(client, logger, receiveOutgoing) {
  const pending = new Map()
  function remember(messages) {
    const first = messages[0]
    try {
      if (!first || first.isService || (first.isOutgoing && !receiveOutgoing)) return
      // Match decodeMessages: the first item owns the ID, not necessarily the caption.
      const caption = messages.find(message => message.text) ?? first
      const { text, entities = [] } = caption.textWithEntities
      const links = entities.filter(entity => entity._ === 'messageEntityTextUrl').map(entity => entity.url)
      const forward = messages.find(message => message.forward)?.forward
      const key = `${first.chat.id}:${first.id}`
      pending.set(key, { text, forward: source(forward), ...links.length ? { links } : {} })
      if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value)
    } catch (error) {
      // A throwing native getter must not prevent the adapter's listener from running.
      logger.warn('telegram: could not read native message metadata', error)
    }
  }
  client.onNewMessage.add(message => remember([message]))
  client.onMessageGroup.add(remember)
  return id => {
    const ingest = pending.get(id)
    pending.delete(id)
    return ingest
  }
}
