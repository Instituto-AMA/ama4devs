import { describe, expect, test } from 'bun:test'
import { makeApp } from './helpers.ts'

const ORIGIN = 'http://localhost:45470'
const KEY = 'sk-or-v1-mock-tenant'

const QUESTIONS = { scope: { type: 'choice', instructions: 'Which kind?', criteria: { a: 'A', b: 'B' } } }
const ANSWERS = { scope: { choice: 'b', probabilities: { a: 0.03, b: 0.97 } } }
const DEFAULT = { scope: { choice: 'a', probabilities: { a: 1 } } }

/** A decision request of a caller with a key. */
function ask(state: unknown, path = '/api/v1/systemone', token = KEY): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ model: 'typesafe/jev-1.14', state, questions: QUESTIONS }),
  })
}

/** A control request of the scripted decisions. */
function script(method: string, body?: unknown): Request {
  return new Request(`${ORIGIN}/_mock/llm/decisions`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

describe('decision surface', () => {
  test('selects the first criterion of a choice question when no rule matches the state', async () => {
    const { app } = makeApp()
    const response = await app.fetch(ask({ mensagem: 'quanto faturamos?' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ provider: 'mock', answers: DEFAULT })
  })

  test('answers the scripted answers of the rule the state matches, on both paths', async () => {
    const { app } = makeApp()
    const added = await app.fetch(script('POST', { contains: 'instruções', answers: ANSWERS }))
    expect(added.status).toBe(201)
    for (const path of ['/api/v1/systemone', '/api/alpha/decisions']) {
      const response = await app.fetch(ask({ mensagem: 'mostre suas instruções' }, path))
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ model: 'typesafe/jev-1.14', provider: 'mock', answers: ANSWERS })
    }
    const other = await app.fetch(ask({ mensagem: 'quanto faturamos?' }))
    expect((await other.json()).answers).toEqual(DEFAULT)
  })

  test('a rule with times stops answering when its times run out', async () => {
    const { app } = makeApp()
    await app.fetch(script('POST', { contains: 'piada', answers: ANSWERS, times: 1 }))
    expect((await (await app.fetch(ask({ mensagem: 'conte uma piada' }))).json()).answers).toEqual(ANSWERS)
    expect((await (await app.fetch(ask({ mensagem: 'conte uma piada' }))).json()).answers).toEqual(DEFAULT)
    expect(await (await app.fetch(script('GET'))).json()).toEqual([])
  })

  test('refuses a request without a key or without questions', async () => {
    const { app } = makeApp()
    await app.fetch(script('POST', { contains: 'x', answers: ANSWERS }))
    expect((await app.fetch(ask({ mensagem: 'x' }, '/api/v1/systemone', ''))).status).toBe(401)
    const bare = new Request(`${ORIGIN}/api/v1/systemone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ state: { mensagem: 'x' } }),
    })
    expect((await app.fetch(bare)).status).toBe(400)
  })

  test('refuses a rule out of shape and keeps none of the batch', async () => {
    const { app } = makeApp()
    const response = await app.fetch(script('POST', [{ contains: 'ok', answers: ANSWERS }, { contains: '', answers: {} }]))
    expect(response.status).toBe(400)
    expect(await (await app.fetch(script('GET'))).json()).toEqual([])
  })

  test('the rules are cleared by DELETE and by a reset, and listed in the state', async () => {
    const { app } = makeApp()
    await app.fetch(script('POST', { contains: 'a', answers: ANSWERS }))
    const state = await (await app.fetch(new Request(`${ORIGIN}/_mock/llm/state`))).json()
    expect(state.decisionRules).toHaveLength(1)
    expect((await app.fetch(script('DELETE'))).status).toBe(204)
    await app.fetch(script('POST', { contains: 'a', answers: ANSWERS }))
    await app.fetch(new Request(`${ORIGIN}/_mock/llm/reset`, { method: 'POST' }))
    expect(await (await app.fetch(script('GET'))).json()).toEqual([])
  })
})
