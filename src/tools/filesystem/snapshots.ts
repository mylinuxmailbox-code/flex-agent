import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface FileSnapshot {
  id: string
  path: string
  timestamp: number
  /** null means file was newly created and did not exist before */
  previousContent: string | null
  /** null means file was deleted */
  newContent: string | null
  summary: string
}

export class SnapshotManager {
  private static instance: SnapshotManager
  private undoStack: FileSnapshot[] = []
  private redoStack: FileSnapshot[] = []
  private baseDir: string

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? join(homedir(), '.flex', 'snapshots')
  }

  static get(): SnapshotManager {
    if (!SnapshotManager.instance) {
      SnapshotManager.instance = new SnapshotManager()
    }
    return SnapshotManager.instance
  }

  async record(
    path: string,
    previousContent: string | null,
    newContent: string | null,
    summary: string,
  ): Promise<FileSnapshot> {
    const snapshot: FileSnapshot = {
      id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      path,
      timestamp: Date.now(),
      previousContent,
      newContent,
      summary,
    }

    this.undoStack.push(snapshot)
    this.redoStack = [] // clear redo on new action

    // Optionally persist to disk for forensics
    try {
      const snapFile = join(this.baseDir, `${snapshot.id}.json`)
      await mkdir(dirname(snapFile), { recursive: true, mode: 0o700 })
      await writeFile(snapFile, JSON.stringify(snapshot, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      })
    } catch {
      // non-fatal
    }

    return snapshot
  }

  canUndo(): boolean {
    return this.undoStack.length > 0
  }

  canRedo(): boolean {
    return this.redoStack.length > 0
  }

  /** Read current content, or null when the file does not exist. */
  private async current(path: string): Promise<string | null> {
    try {
      return await readFile(path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  /** Write via temp file + rename so a crash never leaves a half-written file. */
  private async apply(path: string, content: string | null): Promise<void> {
    if (content === null) {
      await rm(path, { force: true })
      return
    }
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.flex-tmp-${process.pid}-${Date.now()}`
    try {
      await writeFile(tmp, content, 'utf8')
      await rename(tmp, path)
    } catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
  }

  /**
   * Move `from` -> `to` state, but only if the file still holds `expected`.
   * Refusing on mismatch prevents clobbering edits the user (or a shell
   * command) made after the recorded change.
   */
  private async transition(
    snapshot: FileSnapshot,
    expected: string | null,
    target: string | null,
    verb: 'undo' | 'redo',
  ): Promise<{ success: boolean; message: string; path?: string }> {
    const path = snapshot.path
    let now: string | null
    try {
      now = await this.current(path)
    } catch (err) {
      return {
        success: false,
        path,
        message: `Cannot ${verb} ${snapshot.summary}: unable to read ${path} (${err instanceof Error ? err.message : String(err)}).`,
      }
    }
    if (now !== expected) {
      const state = now === null ? 'no longer exists' : 'was changed since the recorded edit'
      return {
        success: false,
        path,
        message: `Refusing to ${verb} ${snapshot.summary}: ${path} ${state}. Nothing was modified; the entry is kept so you can retry after resolving it.`,
      }
    }
    try {
      await this.apply(path, target)
    } catch (err) {
      return {
        success: false,
        path,
        message: `Failed to ${verb} ${snapshot.summary}: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    return {
      success: true,
      path,
      message: `${verb === 'undo' ? 'Undid' : 'Redid'} ${snapshot.summary} on ${path}`,
    }
  }

  async undo(): Promise<{ success: boolean; message: string; path?: string }> {
    const snapshot = this.undoStack[this.undoStack.length - 1]
    if (!snapshot) return { success: false, message: 'Nothing to undo.' }
    const res = await this.transition(
      snapshot,
      snapshot.newContent,
      snapshot.previousContent,
      'undo',
    )
    if (res.success) {
      this.undoStack.pop()
      this.redoStack.push(snapshot)
    }
    return res
  }

  async redo(): Promise<{ success: boolean; message: string; path?: string }> {
    const snapshot = this.redoStack[this.redoStack.length - 1]
    if (!snapshot) return { success: false, message: 'Nothing to redo.' }
    const res = await this.transition(
      snapshot,
      snapshot.previousContent,
      snapshot.newContent,
      'redo',
    )
    if (res.success) {
      this.redoStack.pop()
      this.undoStack.push(snapshot)
    }
    return res
  }

  history(): readonly FileSnapshot[] {
    return this.undoStack
  }

  clear(): void {
    this.undoStack = []
    this.redoStack = []
  }
}
