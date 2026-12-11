import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { AnthropicProvider } from '../src/models/anthropic.js'
import { OpenAICompatibleProvider } from '../src/models/openai-compatible.js'
import type { ModelRequest, StreamEvent } from '../src/models/types.js'

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return { server, url: `http://127.0.0.1:${addr.port}` }
}

const servers: Server[] = []
afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()
    if (s) await new Promise<void>((r) => s.close(() => r()))
  }
})

const baseRequest: ModelRequest = {
  model: 'deepseek-chat',
  system: { text: 'You are helpful.' },
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  tools: [
    {
      name: 'read_file',
      description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ],
}

async function collect(gen: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const e of gen) out.push(e)
  return out
}

describe('OpenAICompatibleProvider', () => {
  it('streams text, reasoning, tool calls, and trailing usage chunk', async () => {
    const { server, url } = await startServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model' }] }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunks = [
        {
          choices: [{ index: 0, delta: { reasoning_content: 'thinking...' }, finish_reason: null }],
        },
        { choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        },
        { choices: [], usage: { prompt_tokens: 15, completion_tokens: 7 } },
      ]
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
    servers.push(server)

    const provider = new OpenAICompatibleProvider({
      baseURL: `${url}/v1`,
      apiKey: 'sk-test-1234567890',
    })
    expect(await provider.available()).toEqual({ ok: true })

    const events = await collect(provider.stream(baseRequest))
    expect(events.some((e) => e.type === 'thinking_delta' && e.thinking === 'thinking...')).toBe(
      true,
    )
    expect(events.some((e) => e.type === 'text_delta' && e.text === 'Hello ')).toBe(true)
    expect(
      events.some(
        (e) =>
          e.type === 'tool_call_end' &&
          e.id === 'call_1' &&
          e.name === 'read_file' &&
          (e.input as { path: string }).path === 'README.md',
      ),
    ).toBe(true)
    const done = events.find((e) => e.type === 'done')
    expect(done).toMatchObject({
      stopReason: 'tool_use',
      usage: { inputTokens: 15, outputTokens: 7 },
    })
  })

  it('maps 401 to auth error and redacts echoed API keys', async () => {
    const { server, url } = await startServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: { message: 'Invalid key sk-secret-abcdefghijklmnop123456' },
        }),
      )
    })
    servers.push(server)

    const provider = new OpenAICompatibleProvider({
      baseURL: `${url}/v1`,
      apiKey: 'sk-secret-abcdefghijklmnop123456',
      maxRetries: 0,
    })
    const events = await collect(provider.stream(baseRequest))
    const errEvent = events.find((e) => e.type === 'error')
    expect(errEvent?.type).toBe('error')
    if (errEvent?.type === 'error') {
      expect(errEvent.error.kind).toBe('auth')
      expect(errEvent.error.message).not.toContain('abcdefghijklmnop123456')
    }
  })

  it('retries 429 with retry-after and succeeds on subsequent attempt', async () => {
    let attempts = 0
    const { server, url } = await startServer((_req, res) => {
      attempts++
      if (attempts === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
        res.end(JSON.stringify({ error: { message: 'rate limited' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'recovered' }, finish_reason: 'stop' }] })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
    })
    servers.push(server)

    const provider = new OpenAICompatibleProvider({
      baseURL: `${url}/v1`,
      apiKey: 'sk-test-1234567890',
      maxRetries: 2,
    })
    const events = await collect(provider.stream(baseRequest))
    expect(attempts).toBe(2)
    expect(events.some((e) => e.type === 'text_delta' && e.text === 'recovered')).toBe(true)
  })

  it('handles malformed tool JSON gracefully without crashing', async () => {
    const { server, url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'c1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{bad json' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
    })
    servers.push(server)

    const provider = new OpenAICompatibleProvider({ baseURL: `${url}/v1`, maxRetries: 0 })
    const events = await collect(provider.stream(baseRequest))
    const callEnd = events.find((e) => e.type === 'tool_call_end')
    expect(callEnd?.type).toBe('tool_call_end')
    if (callEnd?.type === 'tool_call_end') {
      expect((callEnd.input as { __parseError?: string }).__parseError).toContain('not valid JSON')
    }
  })

  it('reports unavailable when endpoint is unreachable', async () => {
    const provider = new OpenAICompatibleProvider({
      baseURL: 'http://127.0.0.1:1/v1',
      maxRetries: 0,
      timeoutMs: 500,
    })
    const avail = await provider.available()
    expect(avail.ok).toBe(false)
  })
})

describe('AnthropicProvider', () => {
  it('checks constructor apiKey as well as env in available() and resolves aliases', async () => {
    const prevKey = process.env.ANTHROPIC_API_KEY
    const prevTok = process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    try {
      const withoutKey = new AnthropicProvider({})
      expect((await withoutKey.available()).ok).toBe(false)

      const withKey = new AnthropicProvider({ apiKey: 'sk-ant-test-key' })
      expect((await withKey.available()).ok).toBe(true)
      expect(withKey.resolveModel('sonnet')?.id).toBe('claude-sonnet-5')
      expect(withKey.resolveModel('opus')?.id).toBe('claude-opus-5-5')
    } finally {
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey
      if (prevTok !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = prevTok
    }
  })

  it('streams SSE from a mock Anthropic endpoint and redacts 401 errors', async () => {
    const { server, url } = await startServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'authentication_error',
            message: 'bad key sk-ant-api03-abcdefghijklmnopqrst',
          },
        }),
      )
    })
    servers.push(server)

    const provider = new AnthropicProvider({
      baseURL: url,
      apiKey: 'sk-ant-api03-abcdefghijklmnopqrst',
      maxRetries: 0,
    })
    const events = await collect(provider.stream({ ...baseRequest, model: 'claude-sonnet-5-5' }))
    const errEvent = events.find((e) => e.type === 'error')
    expect(errEvent?.type).toBe('error')
    if (errEvent?.type === 'error') {
      expect(errEvent.error.kind).toBe('auth')
      expect(errEvent.error.message).not.toContain('abcdefghijklmnopqrst')
    }
  })
})
