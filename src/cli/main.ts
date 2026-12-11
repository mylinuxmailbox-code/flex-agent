#!/usr/bin/env node
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { defineCommand, runMain } from 'citty'
import type { PlanStep } from '../agent/events.js'
import { globalConfigPath, projectConfigPath } from '../config/index.js'
import { mcpManager } from '../mcp/registry.js'
import { type AgentMessage, type EffortLevel, effortProfile } from '../models/types.js'
import { sessionPersistence } from '../session/persistence.js'
import { Session } from '../session/session.js'
import { killAllBackgroundProcesses } from '../tools/shell/run.js'
import { mountUI } from '../tui/render.js'
import { UIStore } from '../tui/store.js'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

/**
 * The CLI.
 *
 * Launch, pick a model/provider, or run `--doctor` to verify configuration.
 * Everything else is a slash command inside the session.
 */

const main = defineCommand({
  meta: {
    name: 'flex',
    version: pkg.version,
    description: 'Flex — an autonomous coding agent for your terminal.',
  },
  args: {
    model: {
      type: 'string',
      description: 'Model to use, e.g. claude-opus-5-5, sonnet, or any OpenAI-compatible model id',
      placeholder: 'model',
    },
    provider: {
      type: 'string',
      description: 'Provider override: anthropic | openai-compatible',
      placeholder: 'provider',
    },
    'base-url': {
      type: 'string',
      description: 'Custom API base URL (e.g. http://127.0.0.1:11434/v1 for Ollama).',
      placeholder: 'url',
    },
    effort: {
      type: 'string',
      description: 'low | medium | high | xhigh | pro | max | ultracode | maxcode',
      placeholder: 'level',
    },
    'full-control': {
      type: 'boolean',
      description:
        'Disable permission prompts and sandbox isolation. You are granting unrestricted control.',
      default: false,
    },
    debug: {
      type: 'boolean',
      description: 'Log model calls, tool calls and permission decisions to stderr.',
      default: false,
    },
    cwd: {
      type: 'string',
      description: 'Directory to work in. Defaults to the current directory.',
      placeholder: 'path',
    },
    'no-sandbox': {
      type: 'boolean',
      description: 'Run commands without isolation, even where a sandbox is available.',
      default: false,
    },
    continue: {
      type: 'boolean',
      description: 'Resume the most recent session in this workspace.',
      default: false,
    },
    doctor: {
      type: 'boolean',
      description: 'Check provider, credentials, config paths, and sandbox status, then exit.',
      default: false,
    },
  },
  async run({ args }) {
    const workspaceRoot = resolve(args.cwd ?? process.cwd())

    const effort = normaliseEffort(args.effort)
    if (effort === null) {
      process.stderr.write(
        `Unknown effort "${args.effort}". Valid levels: low, medium, high, xhigh, pro, max, ultracode, maxcode.\n`,
      )
      process.exit(2)
    }

    const providerId = normaliseProvider(args.provider)
    if (providerId === null) {
      process.stderr.write(
        `Unknown provider "${args.provider}". Valid providers: anthropic, openai-compatible.\n`,
      )
      process.exit(2)
    }

    const fullControl = Boolean(args['full-control'])
    const noSandbox = fullControl || Boolean(args['no-sandbox'])
    const baseURL = args['base-url']

    let session: Session
    let resumedMessages: readonly AgentMessage[] = []
    let resumedPlan: readonly PlanStep[] = []

    if (args.continue) {
      const latest = await sessionPersistence.findLatest(workspaceRoot)
      if (latest) {
        session = await Session.resume(latest, {
          model: args.model,
          effort,
          permissionMode: fullControl ? 'full-control' : undefined,
          fullControl,
          noSandbox,
          providerId,
          baseURL,
          debug: args.debug,
          workspaceRoot,
        })
        resumedMessages = latest.messages
        resumedPlan = latest.plan
        process.stdout.write(
          `Resumed session ${latest.id} (${latest.messages.length} messages).\n\n`,
        )
      } else {
        process.stdout.write(`No saved session found for ${workspaceRoot}. Starting fresh.\n\n`)
        session = await Session.create({
          model: args.model ?? process.env.FLEX_MODEL ?? '',
          effort,
          permissionMode: fullControl ? 'full-control' : 'ask',
          fullControl,
          noSandbox,
          providerId,
          baseURL,
          debug: args.debug,
          workspaceRoot,
        })
      }
    } else {
      session = await Session.create({
        model: args.model ?? process.env.FLEX_MODEL ?? '',
        effort,
        permissionMode: fullControl ? 'full-control' : 'ask',
        fullControl,
        noSandbox,
        providerId,
        baseURL,
        debug: args.debug,
        workspaceRoot,
      })
    }

    const activeProvider = session.activeProvider

    if (args.doctor) {
      const avail = await activeProvider.available()
      process.stdout.write(
        [
          `Flex v${pkg.version}`,
          `Workspace:      ${workspaceRoot}`,
          `Global config:  ${globalConfigPath()}`,
          `Project config: ${projectConfigPath(workspaceRoot)}`,
          `Provider:       ${activeProvider.label} (${activeProvider.id})`,
          `Model:          ${session.model}`,
          `Effort:         ${session.effort}`,
          `Permissions:    ${session.config.permissionMode}`,
          `Sandbox:        ${session.sandbox.info.backend} (${session.sandbox.info.isolated ? 'isolated' : 'unsandboxed'} — ${session.sandbox.info.detail})`,
          `Credentials:    ${avail.ok ? 'ready' : `not ready (${avail.reason ?? 'missing'})`}`,
          '',
        ].join('\n'),
      )
      await mcpManager.closeAll()
      process.exit(avail.ok ? 0 : 1)
    }

    // First-run / missing-credentials check: fail fast with actionable setup
    // instructions instead of launching a TUI that fails on the first message.
    if (activeProvider.id === 'anthropic') {
      const avail = await activeProvider.available()
      if (!avail.ok) {
        printFirstRunHelp(avail.reason)
        await mcpManager.closeAll()
        process.exit(1)
      }
    }

    if (fullControl) {
      process.stdout.write(
        '⚡ FULL CONTROL — permission prompts and sandbox isolation are off.\n\n',
      )
    } else if (!session.sandbox.info.isolated) {
      process.stdout.write(
        `⚠ No sandbox available here: ${session.sandbox.info.detail}\n` +
          '  Permission prompts still apply. Use --full-control to disable them.\n\n',
      )
    }

    const store = new UIStore()
    if (resumedMessages.length > 0) {
      store.restoreSession(resumedMessages, resumedPlan)
    }
    store.patchStatus({
      model: session.model,
      modelLabel: session.modelLabel,
      effort: session.effort,
      permissionMode: session.config.permissionMode,
      sandboxBackend: session.sandbox.info.backend,
      sandboxIsolated: session.sandbox.info.isolated,
      contextWindow: session.contextWindow,
      toolCount: session.tools.visible().length,
      cwd: workspaceRoot,
    })

    const cleanup = () => {
      session.interrupt()
      killAllBackgroundProcesses()
      void mcpManager.closeAll()
    }
    process.once('SIGINT', () => {
      cleanup()
      process.exit(130)
    })
    process.once('SIGTERM', () => {
      cleanup()
      process.exit(143)
    })

    const instance = mountUI(session, store)
    try {
      await instance.waitUntilExit()
    } finally {
      cleanup()
    }
  },
})

function printFirstRunHelp(reason?: string): void {
  process.stderr.write(
    [
      `Flex is not configured yet (${reason ?? 'missing provider credentials'}).`,
      '',
      'Option 1 — Anthropic (default):',
      '  export ANTHROPIC_API_KEY="sk-ant-..."',
      '  flex',
      '',
      'Option 2 — OpenAI-compatible (Ollama, vLLM, DeepSeek, OpenRouter, OpenAI):',
      '  export OPENAI_BASE_URL="http://127.0.0.1:11434/v1"',
      '  export FLEX_OPENAI_MODEL="qwen2.5-coder"',
      '  flex',
      '',
      '  # Or for hosted providers:',
      '  export OPENAI_BASE_URL="https://openrouter.ai/api/v1"',
      '  export OPENAI_API_KEY="sk-or-..."',
      '  flex --model deepseek/deepseek-chat',
      '',
      `You can also save defaults in ${globalConfigPath()} and run \`flex --doctor\` to verify.`,
      '',
    ].join('\n'),
  )
}

function normaliseEffort(value: string | undefined): EffortLevel | null {
  if (!value) return 'high'
  const normalized = value.trim().toLowerCase() as EffortLevel
  const valid: EffortLevel[] = [
    'low',
    'medium',
    'high',
    'xhigh',
    'pro',
    'max',
    'ultracode',
    'maxcode',
  ]
  return valid.includes(normalized) ? normalized : null
}

function normaliseProvider(value: string | undefined): string | undefined | null {
  if (!value) return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'anthropic') return 'anthropic'
  if (normalized === 'openai' || normalized === 'openai-compatible') return 'openai-compatible'
  return null
}

export { effortProfile, main }

runMain(main)
