import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nullLogger } from '../src/observability/logger.js'
import { NoSandboxBackend } from '../src/sandbox/backends/none.js'
import { buildPolicy } from '../src/sandbox/index.js'
import { findSymbolTool } from '../src/tools/code/symbols.js'
import { registerBuiltinTools } from '../src/tools/index.js'
import { ToolRegistry } from '../src/tools/registry.js'
import type { ToolContext } from '../src/tools/types.js'

let ws: string

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'flex-intel-'))
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(
    join(ws, 'src', 'auth.ts'),
    [
      'export interface AuthToken {',
      '  raw: string',
      '}',
      'export async function verifyToken(token: AuthToken): Promise<boolean> {',
      '  const ok = token.raw.length > 0',
      '  return ok',
      '}',
    ].join('\n'),
  )
  writeFileSync(
    join(ws, 'src', 'handler.ts'),
    [
      'import { verifyToken, type AuthToken } from "./auth.js"',
      'export function handleRequest(tok: AuthToken) {',
      '  return verifyToken(tok)',
      '}',
    ].join('\n'),
  )
  writeFileSync(
    join(ws, 'node_modules', 'pkg', 'index.ts'),
    'export function verifyToken() { return false }\n',
  )
})

afterEach(() => rmSync(ws, { recursive: true, force: true }))

async function makeCtx(): Promise<ToolContext> {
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
    sessionId: 'intel',
    signal: new AbortController().signal,
    emit: () => {},
    noteFileChange: () => {},
  }
}

describe('find_symbol tool', () => {
  it('finds exported definitions and ignores node_modules', async () => {
    const ctx = await makeCtx()
    const res = await findSymbolTool.execute(
      { symbol: 'verifyToken', mode: 'definition', max_results: 50 },
      ctx,
    )
    expect(res.isError).not.toBe(true)
    expect(res.content).toContain('src/auth.ts:4: [function]')
    expect(res.content).not.toContain('node_modules')
  })

  it('separates definitions and references', async () => {
    const ctx = await makeCtx()
    const res = await findSymbolTool.execute(
      { symbol: 'verifyToken', mode: 'references', max_results: 50 },
      ctx,
    )
    expect(res.content).toContain('Definitions (1):')
    expect(res.content).toContain('src/auth.ts:4:')
    expect(res.content).toContain('References (2):')
    expect(res.content).toContain('src/handler.ts:1:')
    expect(res.content).toContain('src/handler.ts:3:')
  })

  it('lists file outline without local inner variables', async () => {
    const ctx = await makeCtx()
    const res = await findSymbolTool.execute(
      { mode: 'outline', path: 'src/auth.ts', max_results: 50 },
      ctx,
    )
    expect(res.content).toContain('[interface] export interface AuthToken')
    expect(res.content).toContain('[function] export async function verifyToken')
    expect(res.content).not.toContain('const ok')
  })

  it('rejects paths escaping the workspace', async () => {
    const ctx = await makeCtx()
    const res = await findSymbolTool.execute(
      { symbol: 'verifyToken', mode: 'definition', path: '../../etc', max_results: 10 },
      ctx,
    )
    expect(res.isError).toBe(true)
    expect(res.content).toContain('escapes')
  })

  it('is registered in built-in tools', () => {
    const reg = new ToolRegistry()
    registerBuiltinTools(reg)
    expect(reg.has('find_symbol')).toBe(true)
  })
})
