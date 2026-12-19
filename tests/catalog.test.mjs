import test from 'node:test'
import assert from 'node:assert/strict'
import { listEfforts, listProviders, selectModel, validateSelection } from '../src/chat-router/catalog.js'

const route = { provider: 'custom', model: 'vendor/alpha' }
const effort = { id: 'deliberate', name: 'Think longer' }

test('catalog preserves registry order, omits empty or failed providers and defers capability lookups', async () => {
  const providers = ['z', 'broken', 'empty', 'a'].map(id => ({ id, name: id.toUpperCase() }))
  const model = { id: route.model, name: 'Alpha' }
  const groups = await listProviders({ llm: {
    listProviders: () => providers,
    async listModels(provider) {
      if (provider === 'broken') throw new Error('Offline')
      if (provider === 'empty') return []
      return [{ ...model, provider }]
    },
    async resolveModelInfo() { assert.fail('Opening the menu must not resolve individual models') },
  } })
  assert.deepEqual(groups, [providers[0], providers.at(-1)].map(provider => ({ ...provider, models: [model] })))
})

test('efforts follow the exact provider and model, including routes without reasoning', async () => {
  const llm = {
    async resolveModelInfo(provider, model) {
      return provider === route.provider && model === route.model
        ? { reasoning: { efforts: [{ ...effort, description: 'Extra detail' }] } }
        : {}
    },
  }
  assert.deepEqual(await listEfforts({ llm }, route), [effort])
  assert.deepEqual(await listEfforts({ llm }, { ...route, provider: 'other' }), [])
})

test('startup validates only the configured route without discovery or freezing adapter defaults', async () => {
  const llm = {
    async resolveCallConfig(selection) {
      assert.deepEqual(selection, route)
      return { ...selection, reasoningEffort: effort.id, maxTokens: 100 }
    },
  }
  assert.deepEqual(await validateSelection({ llm }, { ...route, cwd: '/tmp' }), route)
  await assert.rejects(validateSelection({ llm: { async resolveCallConfig() { throw new Error('Unknown route') } } }, route), /Unknown route/)
})

test('selection rechecks catalog membership and effort, then checks session freshness just before recording', async () => {
  const writes = []
  const selected = { ...route, reasoningEffort: effort.id }
  const agent = { model: { select(value) { writes.push(value) } } }
  let current = true
  const ctx = {
    llm: {
      async isModelInCatalog(provider, model) { return provider === route.provider && model === route.model },
      async resolveCallConfig(value) {
        if (value.reasoningEffort !== effort.id) throw new Error('Unsupported effort')
        await Promise.resolve()
        current = false
        return value
      },
    },
    agentDefaultModel: { saveSelection() { assert.fail('Must not change global defaults') } },
  }
  await assert.rejects(selectModel(ctx, agent, { ...selected, provider: 'removed' }), /no longer available/)
  await assert.rejects(selectModel(ctx, agent, { ...selected, model: 'removed' }), /no longer available/)
  await assert.rejects(selectModel(ctx, agent, { ...selected, reasoningEffort: 'removed' }), /Unsupported effort/)
  await assert.rejects(selectModel(ctx, agent, selected, () => current), /expired/)
  assert.deepEqual(writes, [])
  assert.deepEqual(await selectModel(ctx, agent, selected), selected)
  assert.deepEqual(writes, [selected])
})
