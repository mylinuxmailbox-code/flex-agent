import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_DENY_PATHS, expandPath, type Sandbox } from '../../sandbox/types.js'

/**
 * Path resolution shared by every filesystem tool.
 *
 * The rule everywhere: paths from the model are untrusted input. Resolve them
 * against the workspace root, expand `~`, and refuse anything that escapes the
 * workspace or lands in a denied location. Containment is checked *after*
 * normalisation so `a/../../etc/passwd` cannot slip through.
 */

export class PathError extends Error {
  readonly path: string
  constructor(message: string, path: string) {
    super(message)
    this.name = 'PathError'
    this.path = path
  }
}

export interface ResolveOptions {
  /** Require the result to stay inside the workspace. Default true. */
  mustBeInWorkspace?: boolean
  /** Allow results inside the sandbox's own temp/cache dirs. Default true. */
  allowScratch?: boolean
  /** When true, the path need not exist yet. Default true (for writes). */
  mustExist?: boolean
}

export function resolvePath(
  rawPath: string,
  ctx: { workspaceRoot: string; sandbox?: Sandbox },
  opts: ResolveOptions = {},
): string {
  const { mustBeInWorkspace = true, allowScratch = true, mustExist = false } = opts
  if (!rawPath || rawPath.trim() === '') throw new PathError('path is empty', rawPath)

  const expanded = expandPath(rawPath.trim())
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(ctx.workspaceRoot, expanded)

  if (abs !== '/' && abs.endsWith(sep)) return abs.slice(0, -1)

  // Symlinks: containment must hold for where the path *really* lands, so a
  // link inside the workspace cannot point reads or writes outside it.
  const real = realResolve(abs)

  if (mustBeInWorkspace) {
    const roots = [ctx.workspaceRoot]
    if (allowScratch && ctx.sandbox) {
      roots.push(...ctx.sandbox.writableRoots())
    }
    const inside = (p: string) =>
      roots.some((root) => isInside(p, root) || isInside(p, realResolve(root)))
    if (!inside(abs) || !inside(real)) {
      throw new PathError(`path escapes the workspace: ${rawPath} (resolved to ${real})`, rawPath)
    }
  }

  const denied = DEFAULT_DENY_PATHS.map((p) => expandPath(p))
  if (denied.some((d) => isInside(abs, d) || isInside(real, d) || isInside(real, realResolve(d)))) {
    throw new PathError(`path is in a protected location: ${rawPath}`, rawPath)
  }

  if (ctx.sandbox && mustExist && !ctx.sandbox.canRead(abs)) {
    throw new PathError(`sandbox policy does not permit reading ${rawPath}`, rawPath)
  }

  return abs
}

/**
 * Resolve symlinks for the deepest existing ancestor and re-append the rest,
 * so paths that do not exist yet (new files) are still checked correctly.
 */
export function realResolve(abs: string): string {
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try {
      const real = realpathSync.native(cur)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return abs
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ''))
      cur = parent
    }
  }
}

/** True when `child` is `parent` or lives under it. */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Present an absolute path back to the user the way they typed it. */
export function toDisplayPath(absPath: string, workspaceRoot: string): string {
  const rel = relative(workspaceRoot, absPath)
  if (rel === '') return '.'
  if (rel.startsWith('..')) return absPath
  return rel.split(sep).join('/')
}

export function toPosix(path: string): string {
  return path.split(sep).join('/')
}
