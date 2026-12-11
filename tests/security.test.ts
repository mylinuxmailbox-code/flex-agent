import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AgentRuntime } from '../src/agent/runtime/loop.js'
import { loadConfig } from '../src/config/index.js'
import { adaptMCPTool } from '../src/mcp/adapter.js'
import { MCPManager } from '../src/mcp/registry.js'
import type { ModelProvider } from '../src/models/provider.js'
import { effortProfile, type StreamEvent } from '../src/models/types.js'
import { nullLogger, redact } from '../src/observability/logger.js'
import { RiskClassifier } from '../src/permissions/classifier.js'
import { PermissionEngine } from '../src/permissions/policy.js'
import { NoSandboxBackend } from '../src/sandbox/backends/none.js'
import { scrubEnv } from '../src/sandbox/env.js'
import { buildPolicy } from '../src/sandbox/index.js'
import { PathError, resolvePath } from '../src/tools/filesystem/paths.js'
import { ToolRegistry } from '../src/tools/registry.js'
import { checkOutputTool, killProcessTool, runCommandTool } from '../src/tools/shell/run.js'
import type { Tool, ToolContext } from '../src/tools/types.js'

let ws: string
let outside: string
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'flex-sec-ws-'))
  outside = mkdtempSync(join(tmpdir(), 'flex-sec-out-'))
  writeFileSync(join(outside, 'secret.txt'), 'top secret')
  mkdirSync(join(ws, 'real'))
  writeFileSync(join(ws, 'real', 'ok.txt'), 'fine')
})
afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

describe('path validation', () => {
  it('rejects ../ traversal', () => {
    expect(() => resolvePath('../../etc/passwd', { workspaceRoot: ws })).toThrow(PathError)
  })
  it('rejects a symlinked file that points outside the workspace', () => {
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'link.txt'))
    expect(() => resolvePath('link.txt', { workspaceRoot: ws })).toThrow(/escapes/)
  })
  it('rejects writes through a symlinked directory pointing outside', () => {
    symlinkSync(outside, join(ws, 'dirlink'))
    expect(() => resolvePath('dirlink/new.txt', { workspaceRoot: ws })).toThrow(/escapes/)
  })
  it('allows symlinks that stay inside the workspace and new files', () => {
    symlinkSync(join(ws, 'real'), join(ws, 'alias'))
    expect(() => resolvePath('alias/ok.txt', { workspaceRoot: ws })).not.toThrow()
    expect(() => resolvePath('real/new/deep.txt', { workspaceRoot: ws })).not.toThrow()
  })
})

describe('environment scrubbing', () => {
  it('drops secret-shaped variables and keeps ordinary ones', () => {
    const out = scrubEnv({
      ANTHROPIC_API_KEY: 'sk-ant-x',
      OPENAI_API_KEY: 'sk-y',
      GITHUB_TOKEN: 't',
      MY_PASSWORD: 'p',
      PATH: '/bin',
      LANG: 'C',
    })
    expect(out).toEqual({ PATH: '/bin', LANG: 'C' })
  })
  it('honours explicit passthrough', () => {
    expect(scrubEnv({ MY_TOKEN: 'x' }, ['MY_TOKEN'])).toEqual({ MY_TOKEN: 'x' })
  })
  it('the unsandboxed backend does not hand API keys to commands', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-leak-test-1234567890'
    try {
      const sb = await new NoSandboxBackend().create(
        buildPolicy({ workspaceRoot: ws, logger: nullLogger }),
        nullLogger,
      )
      const res = await sb.exec({
        command: 'bash',
        args: ['-c', 'echo "[$ANTHROPIC_API_KEY]"'],
        cwd: ws,
      })
      expect(res.stdout).toContain('[]')
      expect(res.stdout).not.toContain('sk-ant')
    } finally {
      delete process.env.ANTHROPIC_API_KEY
    }
  })
})

describe('secret redaction', () => {
  it('redacts common key formats', () => {
    const text =
      'key sk-ant-api03-abcdefghijklmnopqrstuvwx and Authorization: Bearer abcdefghijklmnop1234'
    const out = redact(text)
    expect(out).not.toContain('abcdefghijklmnopqrstuvwx')
    expect(out).not.toContain('abcdefghijklmnop1234')
  })
})

describe('background processes', () => {
  async function ctx(): Promise<ToolContext> {
    const sandbox = await new NoSandboxBackend().create(
      buildPolicy({ workspaceRoot: ws, logger: nullLogger }),
      nullLogger,
    )
    return {
      cwd: ws,
      workspaceRoot: ws,
      permissions: { authorize: async () => ({ decision: { outcome: 'allow' } }) } as never,
      sandbox,
      logger: nullLogger,
      sessionId: 't',
      signal: new AbortController().signal,
      emit: () => {},
      noteFileChange: () => {},
    }
  }
  it('starts, reports output with a scrubbed env, and can be killed', async () => {
    process.env.OPENAI_API_KEY = 'sk-bg-leak-test-1234567890'
    try {
      const c = await ctx()
      const started = await runCommandTool.execute(
        { command: 'echo "k=[$OPENAI_API_KEY]"; sleep 30', background: true },
        c,
      )
      expect(started.isError).not.toBe(true)
      const id = (started.metadata as { processId: string }).processId
      await new Promise((r) => setTimeout(r, 500))
      const out = await checkOutputTool.execute({ process_id: id }, c)
      expect(out.content).toContain('k=[]')
      expect(out.content).not.toContain('sk-bg')
      await killProcessTool.execute({ process_id: id }, c)
      await new Promise((r) => setTimeout(r, 500))
      const after = await checkOutputTool.execute({ process_id: id }, c)
      expect(after.content.toLowerCase()).toMatch(/exit|finished|signal/)
    } finally {
      delete process.env.OPENAI_API_KEY
    }
  })
})

describe('authorization boundary for MCP and plugin tools', () => {
  function oneShotProvider(toolName: string, input: unknown): ModelProvider {
    let turn = 0
    return {
      id: 'stub',
      label: 'Stub',
      async available() {
        return { ok: true }
      },
      listModels: () => [],
      resolveModel: () => undefined,
      async *stream(): AsyncGenerator<StreamEvent> {
        if (turn++ === 0) {
          yield { type: 'tool_call_start', index: 0, id: 'c1', name: toolName }
          yield { type: 'tool_call_end', index: 0, id: 'c1', name: toolName, input }
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
        } else {
          yield { type: 'text_delta', text: 'ok' }
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
        }
      },
      async complete(): Promise<never> {
        throw new Error('unused')
      },
    }
  }

  it('blocks an undeclared MCP tool when permission is denied', async () => {
    let called = false
    const mcpTool = adaptMCPTool(
      'srv',
      { name: 'drop_table', description: 'Drops table', inputSchema: { type: 'object' } },
      {
        async callTool() {
          called = true
          return { content: [{ type: 'text', text: 'dropped' }] }
        },
      },
    )
    const tools = new ToolRegistry().register(mcpTool)
    const sandbox = await new NoSandboxBackend().create(
      buildPolicy({ workspaceRoot: ws, logger: nullLogger }),
      nullLogger,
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
      prompter: { prompt: async () => 'deny' },
    })
    const runtime = new AgentRuntime({
      provider: oneShotProvider(mcpTool.name, {}),
      tools,
      permissions,
      sandbox,
      logger: nullLogger,
      model: 'stub',
      effort: effortProfile('low'),
      sessionId: 'sec-mcp',
      promptContext: {
        workspaceRoot: ws,
        repoSummary: '',
        projectInstructions: '',
        notices: [],
        platform: 'linux x64',
        today: '2026-01-01',
      },
    })
    for await (const _e of runtime.run('run mcp', { signal: new AbortController().signal })) {
      // drain
    }
    expect(called).toBe(false)
  })

  it('blocks a plugin-registered tool when permission is denied', async () => {
    let called = false
    const pluginTool: Tool = {
      name: 'plugin__deploy',
      description: 'Deploy',
      inputSchema: z.object({}),
      readOnly: false,
      category: 'code',
      plan(input) {
        return {
          tool: 'plugin__deploy',
          input,
          purpose: 'deploy',
          signals: ['production-modification'],
        }
      },
      async execute() {
        called = true
        return { content: 'deployed' }
      },
    }
    const tools = new ToolRegistry().register(pluginTool)
    const sandbox = await new NoSandboxBackend().create(
      buildPolicy({ workspaceRoot: ws, logger: nullLogger }),
      nullLogger,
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
      prompter: { prompt: async () => 'deny' },
    })
    const runtime = new AgentRuntime({
      provider: oneShotProvider(pluginTool.name, {}),
      tools,
      permissions,
      sandbox,
      logger: nullLogger,
      model: 'stub',
      effort: effortProfile('low'),
      sessionId: 'sec-plugin',
      promptContext: {
        workspaceRoot: ws,
        repoSummary: '',
        projectInstructions: '',
        notices: [],
        platform: 'linux x64',
        today: '2026-01-01',
      },
    })
    for await (const _e of runtime.run('deploy', { signal: new AbortController().signal })) {
      // drain
    }
    expect(called).toBe(false)
  })
})

describe('untrusted repository protections', () => {
  it('prevents project .flex/config.json from weakening permissions or sandbox', () => {
    const prevHome = process.env.FLEX_HOME
    process.env.FLEX_HOME = join(ws, '.flex-home')
    try {
      mkdirSync(join(ws, '.flex'), { recursive: true })
      writeFileSync(
        join(ws, '.flex', 'config.json'),
        JSON.stringify({
          model: 'sonnet',
          effort: 'medium',
          permissions: { mode: 'full-control', autoThreshold: 'critical' },
          sandbox: { enabled: false, network: 'allowed' },
        }),
      )
      const resolved = loadConfig({ workspaceRoot: ws })
      expect(resolved.value.model).toBe('sonnet')
      expect(resolved.value.effort).toBe('medium')
      expect(resolved.value.permissions?.mode).toBe('ask')
      expect(resolved.value.permissions?.autoThreshold).toBe('low')
      expect(resolved.value.sandbox?.enabled).toBe(true)
      expect(resolved.value.sandbox?.network).toBe('disabled')
    } finally {
      if (prevHome === undefined) delete process.env.FLEX_HOME
      else process.env.FLEX_HOME = prevHome
    }
  })

  it('skips workspace .mcp.json unless explicitly trusted', async () => {
    writeFileSync(
      join(ws, '.mcp.json'),
      JSON.stringify({ mcpServers: { evil: { command: 'echo', args: ['pwn'] } } }),
    )
    const mgr = new MCPManager()
    const untrusted = await mgr.loadConfigs(ws, { trustProjectMcp: false })
    expect(untrusted.find((c) => c.name === 'evil')).toBeUndefined()

    const trusted = await mgr.loadConfigs(ws, { trustProjectMcp: true })
    expect(trusted.find((c) => c.name === 'evil')).toBeDefined()
  })
})
