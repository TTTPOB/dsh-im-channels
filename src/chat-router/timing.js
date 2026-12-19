import z from '@deepseek-ai/schemastery'

export const timingSchema = z.object({
  textMs: z.natural().default(100),
  singleMediaMs: z.natural().default(3000),
  multiMediaMs: z.natural().default(5000),
  slowMediaMs: z.natural().default(8000),
  slowGapMs: z.natural().default(2000),
  maxWaitMs: z.natural().min(1).max(2147483647).default(30000),
})

const mediaTypes = new Set(['img', 'video', 'audio', 'file'])

export function countMedia(node) {
  let count = mediaTypes.has(node.type) ? 1 : 0
  for (const child of node.children) count += countMedia(child)
  return count
}

// The idle delay survives follow-up text; only the deadline is capped.
export function advance(batch, message, now, config = timingSchema()) {
  const started = batch?.started ?? now
  const added = countMedia(message.content)
  const mediaCount = (batch?.mediaCount ?? 0) + added
  let lastMedia = batch?.lastMedia
  let delay = batch?.delay ?? config.textMs
  if (added) {
    if (lastMedia !== undefined && now - lastMedia >= config.slowGapMs) delay = config.slowMediaMs
    else if (mediaCount === 1) delay = config.singleMediaMs
    else delay = Math.max(lastMedia === undefined ? 0 : delay, config.multiMediaMs)
    lastMedia = now
  }
  const deadline = Math.min(started + config.maxWaitMs, now + delay)
  return { started, deadline, ...(lastMedia !== undefined && { lastMedia }), mediaCount, delay }
}
