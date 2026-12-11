import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatSubagentResults, SubagentRunner } from '../src/agent/orchestrator/runner.js'
import type { ModelProvider } from '../src/models/provider.js'
import type { AgentMessage, ModelRequest, StreamEvent } from '../src/models/types.js'
import { effortProfile } from '../src/models/types.js'
import { nullLogger } from '../src/observability/logger.js'
import { RiskClassifier } from '../src/permissions/classifier.js'
import { PermissionEngine } from '../src/permissions/policy.js'
import { NoSandboxBackend } from '../src/sandbox/backends/none.js'
import { buildPolicy } from '../src/sandbox/index.js'
import { readFileTool } from '../src/tools/filesystem/read.js'
import { ToolRegistry } from '../src/tools/registry.js'

let seq = 0
const usage = { inputTokens: 1, outputTokens: 1 }

function toolTurn(id: string): StreamEvent[] {
  const input = { path: 'a.txt' }
  return [
    { type: 'tool_call_start', index: 0, id, name: 'read_file' },
    { type: 'tool_call_end', index: 0, id, name: 'read_file', input },
    { type: 'done', stopReason: 'tool_use', usage },
  ]
}
const textTurn = (text: string): StreamEvent[] => [
  { type: 'text_delta', text },
  { type: 'done', stopReason: 'end_turn', usage },
]

class FnProvider implements ModelProvider {
  readonly id = 'fn'
  readonly label = 'Fn'
  requests: ModelRequest[] = []
  active = 0
  maxActive = 0
  constructor(private readonly respond: (req: ModelRequest, n: number) => StreamEvent[] | Error) {}
  async available() {
    return { ok: true }
  }
  listModels() {
    return []
  }
  resolveModel() {
    return undefined
  }
  async *stream(request: ModelRequest): AsyncGenerator<StreamEvent> {
    const n = this.requests.length
    this.requests.push({ ...request, messages: structuredClone(request.messages) })
    this.active++
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      await new Promise((r) => setTimeout(r, 5))
      const out = this.respond(request, n)
      if (out instanceof Error) throw out
      for (const e of out) yield e
    } finally {
      this.active--
    }
  }
  async complete(): Promise<never> {
    throw new Error('unused')
  }
}

let ws: string
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'flex-sub-'))
  writeFileSync(join(ws, 'a.txt'), 'hello')
})
afterEach(() => rmSync(ws, { recursive: true, force: true }))

async function runner(provider: ModelProvider) {
  const logger = nullLogger
  const tools = new ToolRegistry().registerAll([readFileTool])
  const sandbox = await new NoSandboxBackend().create(
    buildPolicy({ workspaceRoot: ws, logger }),
    logger,
  )
  const permissions = new PermissionEngine({
    mode: 'ask',
    autoThreshold: 'low',
    askThreshold: 'low',
    classifier: new RiskClassifier({
      workspaceRoot: ws,
      tempDir: join(ws, '.tmp'),
      cacheDir: join(ws, '.cache'),
    }),
  })
  return new SubagentRunner({
    provider,
    tools,
    permissions,
    sandbox,
    logger,
    workspaceRoot: ws,
    model: 'm',
    effort: effortProfile('ultracode'),
    sessionId: 's',
    mutatingTools: [],
  })
}

const spec = (id: string) => ({ id, role: 'explorer' as const, task: `task ${id}` })

describe('subagent runner', () => {
  it('keeps the task and prior tool results in context on every turn', async () => {
    const p = new FnProvider((_r, n) => (n < 2 ? toolTurn(`c${n}`) : textTurn('done')))
    const r = await runner(p)
    const [res] = await r.fanOut({ specs: [spec('a')], signal: new AbortController().signal })
    expect(res?.status).toBe('completed')
    const last: AgentMessage[] = p.requests[2]!.messages
    expect(last[0]).toMatchObject({ role: 'user' })
    expect(JSON.stringify(last[0])).toContain('task a')
    expect(last.length).toBe(5)
  })

  it('wraps up with a partial report instead of looping forever at the turn limit', async () => {
    const p = new FnProvider((req) =>
      req.tools.length === 0 ? textTurn('wrapped up: did X, Y remains') : toolTurn(`c${++seq}`),
    )
    const r = await runner(p)
    const [res] = await r.fanOut({
      specs: [spec('a')],
      signal: new AbortController().signal,
      maxTurns: 3,
    })
    expect(res?.status).toBe('partial')
    expect(res?.report).toContain('wrapped up')
    // 3 tool turns + 1 wrap-up, bounded.
    expect(p.requests.length).toBe(4)
    expect(formatSubagentResults([res!])).toContain('(partial)')
  })

  it('bounds continuation attempts when the wrap-up is empty', async () => {
    const p = new FnProvider((req) =>
      req.tools.length === 0 ? textTurn('') : toolTurn(`c${++seq}`),
    )
    const r = await runner(p)
    const [res] = await r.fanOut({
      specs: [spec('a')],
      signal: new AbortController().signal,
      maxTurns: 2,
      maxContinuations: 2,
    })
    expect(res?.status).toBe('partial')
    expect(res?.report).toContain('without producing a report')
    expect(p.requests.length).toBe(4)
  })

  it('retries a failed model turn a bounded number of times, then fails', async () => {
    const p = new FnProvider(() => new Error('upstream 500'))
    const r = await runner(p)
    const [res] = await r.fanOut({
      specs: [spec('a')],
      signal: new AbortController().signal,
      maxTurnRetries: 2,
    })
    expect(res?.status).toBe('failed')
    expect(res?.error).toContain('upstream 500')
    expect(p.requests.length).toBe(3)
  })

  it('recovers when a transient error is followed by success', async () => {
    const p = new FnProvider((_r, n) => (n === 0 ? new Error('blip') : textTurn('ok')))
    const r = await runner(p)
    const [res] = await r.fanOut({ specs: [spec('a')], signal: new AbortController().signal })
    expect(res?.status).toBe('completed')
    expect(res?.report).toBe('ok')
  })

  it('respects the concurrency cap and preserves request order', async () => {
    const p = new FnProvider(() => textTurn('ok'))
    const r = await runner(p)
    const specs = ['a', 'b', 'c', 'd', 'e'].map(spec)
    const results = await r.fanOut({
      specs,
      signal: new AbortController().signal,
      maxConcurrency: 2,
    })
    expect(results.map((x) => x.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(p.maxActive).toBeLessThanOrEqual(2)
    expect(p.maxActive).toBeGreaterThan(1)
  })

  it('reports cancelled when aborted before start', async () => {
    const p = new FnProvider(() => textTurn('ok'))
    const r = await runner(p)
    const ac = new AbortController()
    ac.abort()
    const [res] = await r.fanOut({ specs: [spec('a')], signal: ac.signal })
    expect(res?.status).toBe('cancelled')
    expect(p.requests.length).toBe(0)
  })

  it('denies tools outside the role allowlist', async () => {
    const p = new FnProvider((_r, n) =>
      n === 0
        ? [
            { type: 'tool_call_start', index: 0, id: 'x', name: 'delete_file' },
            {
              type: 'tool_call_end',
              index: 0,
              id: 'x',
              name: 'delete_file',
              input: { path: 'a.txt' },
            },
            { type: 'done', stopReason: 'tool_use', usage },
          ]
        : textTurn('fine'),
    )
    const r = await runner(p)
    await r.fanOut({ specs: [spec('a')], signal: new AbortController().signal })
    expect(JSON.stringify(p.requests[1]!.messages)).toContain('not available')
  })
})
