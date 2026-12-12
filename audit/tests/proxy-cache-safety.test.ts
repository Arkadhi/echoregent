// Cache-safety and compatibility fixes for the local proxy (Dec 2026).
// Each case failed on the parent commit: only the last tool output was eligible, the replay
// map died with the process, memory was recompiled per query, and other /v1 routes got 404.
import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EchoRegent } from '../../packages/core/src/index.js'
import { startProxy, usageFrom } from '../../packages/cli/src/proxy.js'

const LOG = (tag: string) => Array.from({ length: 60 }, (_, i) => `[ERROR] ${tag} deadlock detected on shard=${(1000 + i).toString(16)} retry=${i}`).join('\n')

async function fixture(handler: (req: any, res: any, body: string) => void) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => body += chunk)
    req.on('end', () => handler(req, res, body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

function temp() {
  const directory = mkdtempSync(join(tmpdir(), 'er-cache-'))
  return { directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

const assistantCalls = (...ids: string[]) => ({ role: 'assistant', tool_calls: ids.map((id) => ({ id, type: 'function', function: { name: 'bash', arguments: '{}' } })) })

describe('parallel tool outputs', () => {
  it('compresses every output of a parallel tool call, not only the last', () => {
    const request = { model: 'x', messages: [
      { role: 'user', content: 'run both checks' },
      assistantCalls('a', 'b'),
      { role: 'tool', tool_call_id: 'a', content: LOG('alpha') },
      { role: 'tool', tool_call_id: 'b', content: LOG('beta') },
    ] }
    const out = new EchoRegent().process(request, 'chat-completions').request as any
    expect(out.messages[2].content).not.toBe(LOG('alpha'))
    expect(out.messages[3].content).not.toBe(LOG('beta'))
  })

  it('still leaves an older, never-compressed tool output alone', () => {
    const request = { model: 'x', messages: [
      { role: 'user', content: 'first' }, assistantCalls('a'), { role: 'tool', tool_call_id: 'a', content: LOG('alpha') },
      { role: 'assistant', content: 'ok' }, { role: 'user', content: 'second' }, assistantCalls('b'),
      { role: 'tool', tool_call_id: 'b', content: LOG('beta') },
    ] }
    const out = new EchoRegent().process(request, 'chat-completions').request as any
    expect(out.messages[2].content).toBe(LOG('alpha'))
    expect(out.messages[6].content).not.toBe(LOG('beta'))
  })
})

describe('replay store', () => {
  it('keeps compressed history byte-identical across a restart and stores hashes only', () => {
    const { directory, cleanup } = temp()
    try {
      const replayStorePath = join(directory, 'replay.jsonl')
      const turn1 = { model: 'x', messages: [{ role: 'user', content: 'check' }, assistantCalls('a'), { role: 'tool', tool_call_id: 'a', content: LOG('alpha') }] }
      const first = new EchoRegent({ replayStorePath }).process(turn1, 'chat-completions').request as any
      expect(first.messages[2].content).not.toBe(LOG('alpha'))

      const turn2 = { model: 'x', messages: [...turn1.messages, { role: 'assistant', content: 'found it' }, { role: 'user', content: 'now fix it' }] }
      const restarted = new EchoRegent({ replayStorePath }).process(turn2, 'chat-completions').request as any
      expect(restarted.messages[2].content).toBe(first.messages[2].content)

      // Without the store a fresh process sends the raw text, which changes the cached prefix.
      const amnesiac = new EchoRegent().process(turn2, 'chat-completions').request as any
      expect(amnesiac.messages[2].content).toBe(LOG('alpha'))

      const stored = readFileSync(replayStorePath, 'utf8')
      expect(stored).not.toContain('deadlock')
      for (const line of stored.trim().split('\n')) expect(Object.keys(JSON.parse(line)).sort()).toEqual(['e', 'h', 'k'])
    } finally { cleanup() }
  })
})

describe('frozen session memory', () => {
  it('injects the same memory block on every turn of a session', async () => {
    const engine = new EchoRegent({ memory: { mode: 'ephemeral', retentionMs: 86_400_000 }, injectMemory: true })
    const scope = { project: '/repo', session: 's1' }
    await engine.remember(scope, { content: 'The build uses pnpm workspaces and Vitest.', sources: ['package.json:1'] })
    await engine.remember(scope, { content: 'Deploys go through the staging branch first.', sources: ['docs/deploy.md:3'] })
    const ask = (text: string) => engine.process({ model: 'x', system: 'You are a coding agent.', messages: [{ role: 'user', content: text }] }, 'anthropic', scope).request as any
    const a = ask('How do I run the build tests?')
    await engine.remember(scope, { content: 'Staging deploys need the release checklist.', sources: ['docs/deploy.md:9'] })
    const b = ask('How do I deploy to staging?')
    expect(JSON.stringify(a.system)).toContain('pnpm')
    expect(JSON.stringify(b.system)).toBe(JSON.stringify(a.system))
  })
})

describe('proxy passthrough', () => {
  it('forwards other /v1 routes with the raw body, method and query', async () => {
    const seen: Array<{ method: string; url: string; body: string }> = []
    const upstream = await fixture((req, res, body) => { seen.push({ method: req.method, url: req.url, body }); res.setHeader('content-type', 'application/json'); res.end('{"input_tokens":42}') })
    const proxy = await startProxy({ upstream: upstream.url })
    try {
      const raw = '{"model":"claude-x",  "messages":[{"role":"user","content":"hi"}]}'
      const count = await fetch(`${proxy.baseUrl}/messages/count_tokens`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw })
      expect(count.status).toBe(200)
      expect(await count.json()).toEqual({ input_tokens: 42 })
      const models = await fetch(`${proxy.baseUrl}/models?limit=5`)
      expect(models.status).toBe(200)
      await models.text()
      expect(seen).toEqual([
        { method: 'POST', url: '/v1/messages/count_tokens', body: raw },
        { method: 'GET', url: '/v1/models?limit=5', body: '' },
      ])
      expect(proxy.stats.passthrough).toBe(2)
      expect((await fetch(proxy.baseUrl.replace('/v1', '/nope'))).status).toBe(404)
    } finally { await proxy.close(); await upstream.close() }
  })
})

describe('usage meter', () => {
  it('counts a successful response with no usage as unmetered', async () => {
    const upstream = await fixture((_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"id":"no-usage"}') })
    const proxy = await startProxy({ upstream: upstream.url })
    try {
      await (await fetch(`${proxy.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] }) })).text()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(proxy.stats.usage.metered).toBe(0)
      expect(proxy.stats.usage.unmetered).toBe(1)
    } finally { await proxy.close(); await upstream.close() }
  })

  it('reads each provider shape', () => {
    // Anthropic without the lifetime split: the default lifetime is 5 minutes.
    expect(usageFrom({ usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 7 } }))
      .toEqual({ input: 3, cacheWrite: 100, cacheWrite5m: 100, cacheWrite1h: 0, cacheRead: 5000, output: 7 })
    // Anthropic 5-minute and 1-hour writes bill differently and must stay apart.
    expect(usageFrom({ usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 300, cache_creation_input_tokens: 700, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 500 } } }))
      .toEqual({ input: 2, cacheWrite: 700, cacheWrite5m: 200, cacheWrite1h: 500, cacheRead: 300, output: 5 })
    expect(usageFrom({ usage: { prompt_tokens: 1200, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 1024 } } }))
      .toEqual({ input: 176, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 1024, output: 9 })
    expect(usageFrom({ type: 'response.completed', response: { usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 1500 }, output_tokens: 30, total_tokens: 2030 } } }))
      .toEqual({ input: 500, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 1500, output: 30 })
    // OpenAI GPT-5.6+: written tokens are inside input_tokens and bill at the write rate, not as ordinary input.
    expect(usageFrom({ response: { usage: { input_tokens: 2400, output_tokens: 100, total_tokens: 2500, input_tokens_details: { cached_tokens: 1600, cache_write_tokens: 400 } } } }))
      .toEqual({ input: 400, cacheWrite: 400, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 1600, output: 100 })
    expect(usageFrom({ type: 'ping' })).toBeUndefined()
  })

  it('meters an Anthropic stream without changing a byte', async () => {
    const { directory, cleanup } = temp()
    const stream = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":4,"cache_creation_input_tokens":200,"cache_read_input_tokens":9000,"output_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":55}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]
    const upstream = await fixture((_req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.setHeader('request-id', 'req_abc')
      // Split mid-line to prove the parser buffers across chunks.
      const all = stream.join('')
      res.write(all.slice(0, 70)); res.write(all.slice(70, 300)); res.end(all.slice(300))
    })
    const meterFile = join(directory, 'meter.jsonl')
    const proxy = await startProxy({ upstream: upstream.url, meterFile })
    try {
      const response = await fetch(`${proxy.baseUrl}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hello there' }] }) })
      expect(await response.text()).toBe(stream.join(''))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(proxy.stats.usage).toEqual({ metered: 1, unmetered: 0, input: 4, cacheWrite: 200, cacheWrite5m: 200, cacheWrite1h: 0, cacheRead: 9000, output: 55 })
      const line = JSON.parse(readFileSync(meterFile, 'utf8').trim())
      expect(line).toMatchObject({ route: '/v1/messages', model: 'claude-x', requestId: 'req_abc', input: 4, cacheWrite: 200, cacheRead: 9000, output: 55 })
      expect(JSON.stringify(line)).not.toContain('hello there')
      const health = await (await fetch(proxy.baseUrl.replace('/v1', '/health'))).json()
      expect(health.stats.usage.cacheRead).toBe(9000)
    } finally { await proxy.close(); await upstream.close(); cleanup() }
  })

  it('meters a non-streamed chat completion and a Responses stream', async () => {
    const responsesStream = 'event: response.created\ndata: {"type":"response.created","response":{"id":"r"}}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":3000,"input_tokens_details":{"cached_tokens":2048},"output_tokens":12,"total_tokens":3012}}}\n\n'
    const upstream = await fixture((req, res) => {
      if (req.url.endsWith('/responses')) { res.setHeader('content-type', 'text/event-stream'); res.end(responsesStream); return }
      res.setHeader('content-type', 'application/json')
      res.end('{"id":"c","usage":{"prompt_tokens":1500,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":1024}}}')
    })
    const proxy = await startProxy({ upstream: upstream.url })
    try {
      const chat = await fetch(`${proxy.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] }) })
      await chat.text()
      const resp = await fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-x', input: 'hi', stream: true }) })
      expect(await resp.text()).toBe(responsesStream)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(proxy.stats.usage).toEqual({ metered: 2, unmetered: 0, input: 476 + 952, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 1024 + 2048, output: 32 })
    } finally { await proxy.close(); await upstream.close() }
  })
})
