/**
 * The decision surface of the mock (0.7.0): the route a decision model
 * answers at OpenRouter (`POST /api/v1/systemone`, and its plain HTTP twin
 * `POST /api/alpha/decisions`). A request carries a `state` and typed
 * `questions`; the answer carries one entry of `answers` per question.
 *
 * A test scripts the answers with a rule (`POST /_mock/llm/decisions`): the
 * first rule whose `contains` is in the JSON of the request's `state` answers
 * with its `answers`. A request no rule matches gets the mock's own fixed
 * answer: every `choice` question selects its first criterion with
 * probability 1, and a question of another type gets no answer. Everything
 * lives in memory; a reset forgets the rules.
 */
import { json, noContent, readJsonBody } from './http.ts'

/** The paths the decision model answers at. */
export const DECISION_PATHS = ['/api/v1/systemone', '/api/alpha/decisions']

/** The control route of the scripted decisions. */
export const DECISION_RULES_PATH = '/_mock/llm/decisions'

/** The model a decision answers with when the request names none. */
const DEFAULT_MODEL = 'typesafe/jev-1.14'

/** One scripted decision. */
export interface DecisionRule {
  id: string
  /** The text the JSON of the request's `state` must contain. */
  contains: string
  /** The `answers` of the response, one entry per question id. */
  answers: Record<string, Record<string, unknown>>
  /** How many requests the rule answers before it is removed; forever when absent. */
  times?: number
}

/** The scripted decisions of the mock and how a request reaches them. */
export interface Decisions {
  /** Answers a decision request; null for any other path. */
  route(request: Request, url: URL): Promise<Response | null>
  /** Answers the control route of the rules; null for any other path. */
  control(request: Request, url: URL): Promise<Response | null>
  /** The rules as they are now, in the order they are tried. */
  rules(): DecisionRule[]
  /** Forgets every rule. */
  reset(): void
}

/** The outside world the decisions need: the ids. */
export interface DecisionsDeps {
  newId: () => string
}

/** The answer of a refused call, as OpenRouter's API reads it. */
function failure(status: number, message: string): Response {
  return json({ error: { code: status, message } }, status)
}

/** A plain JSON object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The token of an `Authorization: Bearer <token>` header. */
function bearerOf(request: Request): string {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(.*)$/i.exec(header.trim())
  return match?.[1]?.trim() ?? ''
}

/**
 * The answers of a request no rule matches: the first criterion of every
 * `choice` question, with all the probability.
 * @param questions The questions of the request.
 */
function defaultAnswers(questions: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const answers: Record<string, Record<string, unknown>> = {}
  for (const [id, question] of Object.entries(questions)) {
    if (!isObject(question) || question.type !== 'choice' || !isObject(question.criteria)) continue
    const first = Object.keys(question.criteria)[0]
    if (first === undefined) continue
    answers[id] = { choice: first, probabilities: { [first]: 1 } }
  }
  return answers
}

/** What is wrong with a rule a test sent; empty when it is a rule. */
function validateRule(input: unknown): string[] {
  if (!isObject(input)) return ['a rule must be a JSON object']
  const errors: string[] = []
  if (typeof input.contains !== 'string' || input.contains === '') {
    errors.push('contains must be a non-empty string')
  }
  if (!isObject(input.answers) || Object.keys(input.answers).length === 0) {
    errors.push('answers must be an object with one entry per question')
  } else if (!Object.values(input.answers).every(isObject)) {
    errors.push('every answer must be a JSON object')
  }
  if (input.times !== undefined && !(Number.isInteger(input.times) && (input.times as number) > 0)) {
    errors.push('times must be a positive integer')
  }
  return errors
}

/**
 * The scripted decisions of the mock.
 * @param deps The ids of the rules.
 */
export function createDecisions(deps: DecisionsDeps): Decisions {
  let rules: DecisionRule[] = []

  /** Counts one use of a rule; the rule is removed when its times run out. */
  const consume = (rule: DecisionRule): void => {
    if (rule.times === undefined) return
    rule.times -= 1
    if (rule.times <= 0) rules = rules.filter((item) => item.id !== rule.id)
  }

  const decide = async (request: Request): Promise<Response> => {
    if (bearerOf(request) === '') return failure(401, 'No auth credentials found')
    const body = await readJsonBody(request)
    if (body.status === 'too-large') return failure(413, 'body too large')
    if (body.status !== 'ok' || !isObject(body.value)) return failure(400, 'body must be a JSON object')
    const value = body.value
    if (!isObject(value.questions) || Object.keys(value.questions).length === 0) {
      return failure(400, 'questions must be a non-empty object')
    }
    const state = JSON.stringify(value.state ?? null)
    const rule = rules.find((item) => state.includes(item.contains))
    if (rule) consume(rule)
    return json({
      model: typeof value.model === 'string' && value.model !== '' ? value.model : DEFAULT_MODEL,
      provider: 'mock',
      answers: rule ? rule.answers : defaultAnswers(value.questions),
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }

  const add = async (request: Request): Promise<Response> => {
    const body = await readJsonBody(request)
    if (body.status !== 'ok') return json({ errors: ['body must be JSON'] }, 400)
    const list = Array.isArray(body.value) ? body.value : [body.value]
    if (list.length === 0) return json({ errors: ['no rule was sent'] }, 400)
    const errors = list.flatMap((item, index) =>
      validateRule(item).map((error) => `rules[${index}]: ${error}`),
    )
    if (errors.length) return json({ errors }, 400)
    const added = (list as Omit<DecisionRule, 'id'>[]).map((item) => ({
      id: deps.newId(),
      contains: item.contains,
      answers: structuredClone(item.answers),
      ...(item.times === undefined ? {} : { times: item.times }),
    }))
    rules = [...added, ...rules]
    return json({ rules: structuredClone(added) }, 201)
  }

  return {
    async route(request: Request, url: URL): Promise<Response | null> {
      if (request.method !== 'POST' || !DECISION_PATHS.includes(url.pathname)) return null
      return decide(request)
    },

    async control(request: Request, url: URL): Promise<Response | null> {
      if (url.pathname !== DECISION_RULES_PATH) return null
      if (request.method === 'GET') return json(structuredClone(rules))
      if (request.method === 'POST') return add(request)
      if (request.method === 'DELETE') {
        rules = []
        return noContent()
      }
      return null
    },

    rules: () => structuredClone(rules),

    reset(): void {
      rules = []
    },
  }
}
