import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { z } from 'zod'
import { PathError, resolvePath, toDisplayPath } from '../filesystem/paths.js'
import type { Tool, ToolResult } from '../types.js'
import { fail, ok } from '../types.js'

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  'target',
  '.flex',
  '.turbo',
  '__pycache__',
])

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
])

const MAX_FILE_BYTES = 1024 * 1024

interface SymbolHit {
  file: string
  line: number
  kind: string
  name: string
  exported: boolean
  signature: string
}

const inputSchema = z.object({
  symbol: z
    .string()
    .optional()
    .describe('Symbol name to look up (required for definition and references modes).'),
  mode: z
    .enum(['definition', 'references', 'outline'])
    .default('definition')
    .describe(
      'definition: find declarations; references: find definitions and usages; outline: list top-level symbols in a file or directory.',
    ),
  path: z
    .string()
    .optional()
    .describe('Optional file or directory relative to the workspace root to scope the search.'),
  max_results: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe('Maximum number of matches to return (default 50, max 200).'),
})

export const findSymbolTool: Tool<typeof inputSchema> = {
  name: 'find_symbol',
  description:
    'Find symbol definitions, references, or file outlines across TypeScript, JavaScript, Python, Go, and Rust without scanning ignored directories.',
  inputSchema,
  readOnly: true,
  category: 'code',

  plan(input, ctx) {
    let target = ctx.workspaceRoot
    try {
      target = resolvePath(input.path ?? '.', ctx, { mustExist: true })
    } catch {
      /* execute() will report PathError cleanly */
    }
    return {
      tool: this.name,
      input,
      readPaths: [target],
      purpose: `${input.mode} ${input.symbol ?? input.path ?? '.'}`,
    }
  },

  async execute(input, ctx): Promise<ToolResult> {
    if (input.mode !== 'outline' && (!input.symbol || !input.symbol.trim())) {
      return fail(`"symbol" is required when mode is "${input.mode}".`, 'find_symbol')
    }

    let root: string
    try {
      root = resolvePath(input.path ?? '.', ctx, { mustExist: true })
    } catch (err) {
      return fail(err instanceof PathError ? err.message : String(err), 'find_symbol')
    }

    const files = await collectCodeFiles(root)
    const cap = input.max_results ?? 50
    const target = input.symbol?.trim() ?? ''

    if (input.mode === 'outline') {
      const hits: SymbolHit[] = []
      for (const file of files) {
        if (hits.length >= cap) break
        const content = await readSafe(file)
        if (content === null) continue
        for (const sym of extractDefinitions(content, extname(file))) {
          hits.push({ ...sym, file: toDisplayPath(file, ctx.workspaceRoot) })
          if (hits.length >= cap) break
        }
      }
      if (hits.length === 0) return ok('No symbols found.', 'find_symbol (0)')
      return ok(
        hits.map((h) => `${h.file}:${h.line}: [${h.kind}] ${h.signature}`).join('\n'),
        `outline (${hits.length})`,
      )
    }

    if (input.mode === 'definition') {
      const hits: SymbolHit[] = []
      for (const file of files) {
        const content = await readSafe(file)
        if (content === null) continue
        for (const sym of extractDefinitions(content, extname(file))) {
          if (sym.name === target) {
            hits.push({ ...sym, file: toDisplayPath(file, ctx.workspaceRoot) })
          }
        }
      }
      hits.sort((a, b) => Number(b.exported) - Number(a.exported) || a.file.localeCompare(b.file))
      const sliced = hits.slice(0, cap)
      if (sliced.length === 0) {
        return ok(`No definitions found for "${target}".`, `find_symbol ${target} (0)`)
      }
      return ok(
        sliced.map((h) => `${h.file}:${h.line}: [${h.kind}] ${h.signature}`).join('\n'),
        `definition ${target} (${sliced.length})`,
      )
    }

    // references mode: separate definitions from word-boundary usages
    const wordRe = new RegExp(`\\b${escapeRegExp(target)}\\b`)
    const defs: string[] = []
    const refs: string[] = []
    for (const file of files) {
      if (defs.length + refs.length >= cap) break
      const content = await readSafe(file)
      if (content === null || !wordRe.test(content)) continue
      const display = toDisplayPath(file, ctx.workspaceRoot)
      const defLines = new Set(
        extractDefinitions(content, extname(file))
          .filter((d) => d.name === target)
          .map((d) => d.line),
      )
      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (defs.length + refs.length >= cap) break
        const line = lines[i] ?? ''
        if (!wordRe.test(line)) continue
        const entry = `${display}:${i + 1}: ${line.trim().slice(0, 140)}`
        if (defLines.has(i + 1)) defs.push(entry)
        else refs.push(entry)
      }
    }

    if (defs.length === 0 && refs.length === 0) {
      return ok(`No references found for "${target}".`, `references ${target} (0)`)
    }
    const sections: string[] = []
    if (defs.length > 0) sections.push(`Definitions (${defs.length}):\n${defs.join('\n')}`)
    if (refs.length > 0) sections.push(`References (${refs.length}):\n${refs.join('\n')}`)
    return ok(sections.join('\n\n'), `references ${target} (${defs.length + refs.length})`)
  },
}

async function collectCodeFiles(root: string): Promise<string[]> {
  const info = await stat(root).catch(() => null)
  if (!info) return []
  if (info.isFile()) return CODE_EXTENSIONS.has(extname(root)) ? [root] : []

  const out: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) await walk(join(dir, entry.name))
      } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) {
        out.push(join(dir, entry.name))
      }
    }
  }
  await walk(root)
  return out
}

async function readSafe(file: string): Promise<string | null> {
  const info = await stat(file).catch(() => null)
  if (!info || info.size > MAX_FILE_BYTES) return null
  return readFile(file, 'utf8').catch(() => null)
}

function extractDefinitions(content: string, ext: string): Array<Omit<SymbolHit, 'file'>> {
  const out: Array<Omit<SymbolHit, 'file'>> = []
  const lines = content.split('\n')
  const isTsJs = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    const trimmed = raw.trim()
    if (
      !trimmed ||
      trimmed.startsWith('//') ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('*')
    ) {
      continue
    }

    if (isTsJs) {
      const m = trimmed.match(
        /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/,
      )
      if (m?.[2] && m[3]) {
        // Skip deeply indented local const/let inside functions
        const indent = raw.length - raw.trimStart().length
        const kind = m[2].replace('*', '')
        if ((kind === 'const' || kind === 'let' || kind === 'var') && indent > 0) continue
        out.push({
          line: i + 1,
          kind,
          name: m[3],
          exported: Boolean(m[1]),
          signature: trimmed.slice(0, 140),
        })
      }
    } else if (ext === '.py') {
      const m = trimmed.match(/^(?:async\s+)?(def|class)\s+([A-Za-z_][\w]*)/)
      if (m?.[1] && m[2]) {
        out.push({
          line: i + 1,
          kind: m[1],
          name: m[2],
          exported: !m[2].startsWith('_'),
          signature: trimmed.slice(0, 140),
        })
      }
    } else if (ext === '.go') {
      const m = trimmed.match(
        /^(?:func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)|type\s+([A-Za-z_][\w]*)\s+(struct|interface))/,
      )
      if (m?.[1]) {
        out.push({
          line: i + 1,
          kind: 'func',
          name: m[1],
          exported: /^[A-Z]/.test(m[1]),
          signature: trimmed.slice(0, 140),
        })
      } else if (m?.[2] && m[3]) {
        out.push({
          line: i + 1,
          kind: m[3],
          name: m[2],
          exported: /^[A-Z]/.test(m[2]),
          signature: trimmed.slice(0, 140),
        })
      }
    } else if (ext === '.rs') {
      const m = trimmed.match(
        /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|type|mod|const)\s+([A-Za-z_][\w]*)/,
      )
      if (m?.[2] && m[3]) {
        out.push({
          line: i + 1,
          kind: m[2],
          name: m[3],
          exported: Boolean(m[1]),
          signature: trimmed.slice(0, 140),
        })
      }
    }
  }
  return out
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
