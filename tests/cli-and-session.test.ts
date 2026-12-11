import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type PersistedSession, SessionPersistence } from '../src/session/persistence.js'
import { Session } from '../src/session/session.js'
import { allCommands, type CommandContext, findCommand } from '../src/tui/commands.js'

const execFileAsync = promisify(execFile)
const cliEntry = resolve(process.cwd(), 'dist', 'cli', 'main.js')

let ws: string
let prevHome: string | undefined

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'flex-cli-test-'))
  prevHome = process.env.FLEX_HOME
  process.env.FLEX_HOME = join(ws, '.flex-home')
})

afterEach(() => {
  if (prevHome === undefined) delete process.env.FLEX_HOME
  else process.env.FLEX_HOME = prevHome
  rmSync(ws, { recursive: true, force: true })
})

describe('Session creation and resume', () => {
  it('separates noSandbox from fullControl so permission prompts stay active', async () => {
    const session = await Session.create({
      model: 'claude-opus-5-5',
      effort: 'high',
      permissionMode: 'ask',
      workspaceRoot: ws,
      fullControl: false,
      noSandbox: true,
      debug: false,
    })
    expect(session.sandbox.info.isolated).toBe(false)
    expect(session.config.permissionMode).toBe('ask')
    expect(session.config.fullControl).toBe(false)
  })

  it('resumes persisted messages, plan, and changedFiles', async () => {
    const persistence = new SessionPersistence(join(ws, 'sessions'))
    const saved: PersistedSession = {
      id: 'sess_resume_1',
      version: 1,
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
      workspaceRoot: ws,
      model: 'claude-sonnet-5',
      effort: 'medium',
      permissionMode: 'ask',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'check status' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'checked' }] },
      ],
      plan: [{ id: '1', text: 'Inspect files', status: 'done' }],
      changedFiles: ['src/index.ts'],
    }
    await persistence.save(saved)
    const latest = await persistence.findLatest(ws)
    expect(latest).not.toBeNull()

    const resumed = await Session.resume(latest!)
    expect(resumed.model).toBe('claude-sonnet-5')
    expect(resumed.effort).toBe('medium')
    expect(resumed.runtime.messages.length).toBe(2)
    expect(resumed.runtime.plan.length).toBe(1)
    expect(resumed.runtime.changedFiles).toContain('src/index.ts')
  })
})

describe('slash commands', () => {
  it('registers core commands including undo, redo, help, model, effort', () => {
    const names = allCommands().map((c) => c.name)
    for (const required of ['help', 'exit', 'clear', 'model', 'effort', 'undo', 'redo']) {
      expect(names).toContain(required)
    }
    expect(findCommand('q')?.name).toBe('exit')
    expect(findCommand('?')?.name).toBe('help')
  })

  it('dispatches undo and redo to CommandContext', async () => {
    let undid = 0
    let redid = 0
    const ctx = {
      undo: () => {
        undid++
      },
      redo: () => {
        redid++
      },
    } as unknown as CommandContext
    await findCommand('undo')?.run('', ctx)
    await findCommand('redo')?.run('', ctx)
    expect(undid).toBe(1)
    expect(redid).toBe(1)
  })
})

describe('CLI entrypoint', () => {
  it('prints version and help', async () => {
    const ver = await execFileAsync(process.execPath, [cliEntry, '--version'])
    expect(ver.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/)

    const help = await execFileAsync(process.execPath, [cliEntry, '--help'])
    expect(help.stdout).toContain('--doctor')
    expect(help.stdout).toContain('--provider')
    expect(help.stdout).toContain('--no-sandbox')
  })

  it('rejects invalid effort with exit code 2', async () => {
    await expect(
      execFileAsync(process.execPath, [cliEntry, '--effort', 'bogus']),
    ).rejects.toMatchObject({ code: 2 })
  })

  it('prints actionable first-run guidance and exits 1 when credentials are missing', async () => {
    const cleanEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: ws,
      FLEX_HOME: join(ws, '.flex-home'),
    }
    try {
      await execFileAsync(process.execPath, [cliEntry, '--cwd', ws], { env: cleanEnv })
      expect.unreachable('should have exited with code 1')
    } catch (err) {
      const e = err as { code?: number; stderr?: string }
      expect(e.code).toBe(1)
      expect(e.stderr).toContain('ANTHROPIC_API_KEY')
      expect(e.stderr).toContain('OPENAI_BASE_URL')
    }
  })

  it('runs --doctor without printing secret values', async () => {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: ws,
      FLEX_HOME: join(ws, '.flex-home'),
      ANTHROPIC_API_KEY: 'sk-ant-do-not-print-this-secret-value',
    }
    const res = await execFileAsync(process.execPath, [cliEntry, '--doctor', '--cwd', ws], { env })
    expect(res.stdout).toContain('Credentials:    ready')
    expect(res.stdout).not.toContain('do-not-print-this-secret-value')
  })
})
