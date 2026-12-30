/**
 * 共享模型路由 / oneShotText 测试（Batch 3 H1）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_ONE_SHOT_MAX_TOKENS,
  DEFAULT_ONE_SHOT_TIMEOUT_MS,
  oneShotText,
  pickModelRoute,
  sessionModelRoutesFromHost,
} from '../lib/llm.js'

test('pickModelRoute follows configured → session → default and keeps effort per layer', () => {
  const route = (provider, model, reasoningEffort) => ({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
  assert.deepEqual(
    pickModelRoute({
      configured: { provider: 'cfg', model: 'm-cfg', reasoningEffort: 'high' },
      session: route('sess', 'm-sess', 'low'),
      fallback: route('def', 'm-def'),
    }),
    { route: { provider: 'cfg', model: 'm-cfg', reasoningEffort: 'high' }, source: 'configured' },
  )
  assert.deepEqual(
    pickModelRoute({ configured: { provider: 'cfg' }, session: route('sess', 'm-sess', 'low'), fallback: route('def', 'm-def') }),
    { route: { provider: 'sess', model: 'm-sess', reasoningEffort: 'low' }, source: 'session' },
  )
  assert.deepEqual(pickModelRoute({ configured: { provider: 'cfg', model: ' ' }, fallback: route('def', 'm-def') }), {
    route: { provider: 'def', model: 'm-def' },
    source: 'default',
  })
  assert.equal(pickModelRoute({ configured: { provider: 'cfg' }, session: route('', 'm'), fallback: undefined }), undefined)
})

test('sessionModelRoutesFromHost prefers pending selection, then request header, then default', () => {
  const session = {
    requestHeader: () => ({ config: { provider: 'logged', model: 'm-logged', reasoningEffort: 'medium' } }),
  }
  let pending = { provider: 'pending', model: 'm-pending', reasoningEffort: 'high' }
  const reader = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 's1' ? session : undefined) }
      if (name === 'sessionProjections') return { stateOf: () => ({ pending }) }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'default', model: 'm-default' }) }
      return undefined
    },
  }
  assert.deepEqual(sessionModelRoutesFromHost(reader, 's1'), {
    session: { provider: 'pending', model: 'm-pending', reasoningEffort: 'high' },
    fallback: { provider: 'default', model: 'm-default' },
  })
  pending = undefined
  assert.deepEqual(sessionModelRoutesFromHost(reader, 's1').session, {
    provider: 'logged',
    model: 'm-logged',
    reasoningEffort: 'medium',
  })
  assert.deepEqual(sessionModelRoutesFromHost({ get: () => { throw new Error('nope') } }, 's1'), {})
})

function makeLlm(chunks, optionsOut) {
  return {
    stream(options) {
      if (optionsOut !== undefined) optionsOut.push(options)
      return {
        async *[Symbol.asyncIterator]() {
          for (const chunk of chunks) yield chunk
        },
      }
    },
  }
}

test('oneShotText collects text-delta and handles stop/max-tokens', async () => {
  assert.equal(DEFAULT_ONE_SHOT_TIMEOUT_MS, 90_000)
  assert.equal(DEFAULT_ONE_SHOT_MAX_TOKENS, 8192)
  const optionsOut = []
  const out = await oneShotText({
    llm: makeLlm([
      { type: 'text-delta', text: 'hello ' },
      { type: 'text-delta', text: 'world' },
      { type: 'finish', reason: { kind: 'stop' } },
    ], optionsOut),
    route: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    prompt: 'do it',
    sessionId: 's1',
    maxTokens: 123,
  })
  assert.deepEqual(out, { text: 'hello world', partial: false })
  assert.equal(optionsOut.length, 1)
  assert.equal(optionsOut[0].provider, 'p')
  assert.equal(optionsOut[0].model, 'm')
  assert.equal(optionsOut[0].reasoningEffort, 'high')
  assert.equal(optionsOut[0].maxTokens, 123)
  assert.equal(optionsOut[0].sessionId, 's1')
  assert.equal(optionsOut[0].purpose, undefined)
  assert.equal(optionsOut[0].messages[0].content[0].text, 'do it')
  assert.ok(optionsOut[0].signal instanceof AbortSignal)

  const partial = await oneShotText({
    llm: makeLlm([{ type: 'text-delta', text: 'half' }, { type: 'finish', reason: { kind: 'max-tokens' } }]),
    route: { provider: 'p', model: 'm' },
    prompt: 'x',
    sessionId: 's1',
  })
  assert.deepEqual(partial, { text: 'half', partial: true })
})

test('oneShotText rejects missing service, missing finish, error/aborted/tool-calls, and empty max-tokens', async () => {
  const base = { route: { provider: 'p', model: 'm' }, prompt: 'x', sessionId: 's1' }
  await assert.rejects(oneShotText({ ...base, llm: undefined }), /No model service is available/)
  await assert.rejects(
    oneShotText({ ...base, llm: makeLlm([{ type: 'text-delta', text: 'x' }]) }),
    /no finish reason/,
  )
  await assert.rejects(
    oneShotText({ ...base, llm: makeLlm([{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }]) }),
    /boom/,
  )
  await assert.rejects(
    oneShotText({ ...base, llm: makeLlm([{ type: 'finish', reason: { kind: 'aborted' } }]) }),
    /interrupted/,
  )
  await assert.rejects(
    oneShotText({ ...base, llm: makeLlm([{ type: 'finish', reason: { kind: 'tool-calls' } }]) }),
    /tool call/,
  )
  await assert.rejects(
    oneShotText({ ...base, llm: makeLlm([{ type: 'finish', reason: { kind: 'max-tokens' } }]) }),
    /token limit/,
  )
})

test('oneShotText forwards caller abort and timeout to AbortSignal', async () => {
  const base = { route: { provider: 'p', model: 'm' }, prompt: 'x', sessionId: 's1' }
  const hanging = {
    stream(options) {
      return {
        async *[Symbol.asyncIterator]() {
          await new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason ?? new Error('aborted')), { once: true })
          })
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const controller = new AbortController()
  const pending = oneShotText({ ...base, llm: hanging, signal: controller.signal, timeoutMs: 10_000 })
  controller.abort(new Error('caller cancelled'))
  await assert.rejects(pending, /caller cancelled/)
  await assert.rejects(oneShotText({ ...base, llm: hanging, timeoutMs: 10 }), /timed out/)
})
