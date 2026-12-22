function choice({ id, name }) {
  return { id, name }
}

export async function listProviders({ llm }) {
  // Discover routes in parallel; resolve capabilities only for the chosen model.
  const groups = await Promise.allSettled(llm.listProviders().map(async provider => {
    const models = await llm.listModels(provider.id)
    return { ...choice(provider), models: models.map(choice) }
  }))
  return groups.flatMap(group => group.status === 'fulfilled' && group.value.models.length ? [group.value] : [])
}

export async function listEfforts({ llm }, { provider, model }) {
  const info = await llm.resolveModelInfo(provider, model)
  return info.reasoning?.efforts.map(choice) ?? []
}

// A configured route can be valid without being advertised in a discovery catalog.
export async function validateSelection({ llm }, { provider, model, reasoningEffort }) {
  const selected = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
  // Validate explicit efforts but leave implicit adapter defaults out of session history.
  await llm.resolveCallConfig(selected)
  return selected
}

export async function selectModel(ctx, agent, { provider, model, reasoningEffort }, guard = () => true) {
  if (!await ctx.llm.isModelInCatalog(provider, model)) throw new Error('Model no longer available.')
  const selected = await validateSelection(ctx, { provider, model, reasoningEffort })
  if (!await guard()) throw new Error('Model selection expired.')
  agent.model.select(selected)
  return selected
}
