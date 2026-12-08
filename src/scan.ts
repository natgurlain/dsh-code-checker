/** Find files that changed since the last look, to tell language servers that do not watch by themselves. */

import { readdir, stat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'

const MAX_FILES = 20_000

export interface FileEvent { path: string; kind: 'created' | 'changed' | 'deleted' }

export class Scanner {
  private known: Map<string, string> | undefined

  constructor(private readonly root: string, private readonly extensions: ReadonlySet<string>) {}

  /** What changed since the last call; the first call only takes stock. */
  async changes(): Promise<FileEvent[]> {
    const now = new Map<string, string>()
    await this.walk(this.root, now)
    const before = this.known
    this.known = now
    if (before === undefined) return []
    const events: FileEvent[] = []
    for (const [path, stamp] of now) {
      const was = before.get(path)
      if (was !== stamp) events.push({ path, kind: was === undefined ? 'created' : 'changed' })
    }
    // A project over the limit is seen in part, so a missing file proves nothing.
    if (now.size < MAX_FILES) for (const path of before.keys()) if (!now.has(path)) events.push({ path, kind: 'deleted' })
    return events
  }

  private async walk(folder: string, found: Map<string, string>): Promise<void> {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
    // A Python environment holds packages, not the project's files.
    if (entries.some(entry => entry.name === 'pyvenv.cfg')) return
    await Promise.all(entries.map(async (entry) => {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') return
        if (found.size < MAX_FILES) await this.walk(path, found)
      } else if (entry.isFile() && this.extensions.has(extname(entry.name)) && found.size < MAX_FILES) {
        const info = await stat(path).catch(() => undefined)
        if (info !== undefined) found.set(path, `${info.mtimeMs}:${info.size}`)
      }
    }))
  }
}

/** Changes when packages were installed or removed; a checker that runs meanwhile is started anew. */
export function installStamp(folders: readonly string[]): string {
  const marks = folders.flatMap(folder => [
    join(folder, 'node_modules'),
    ...['.package-lock.json', '.modules.yaml', '.yarn-state.yml', '.yarn-integrity'].map(name => join(folder, 'node_modules', name)),
  ])
  return [...marks, ...folders.filter(folder => folder.endsWith('site-packages'))].map((path) => {
    try { return String(statSync(path).mtimeMs) } catch { return '' }
  }).join('|')
}

/** The folder and its parents, nearest first, up to and including `top` (or the file system's root). */
export function parents(folder: string, top?: string): string[] {
  const found = [folder]
  while (folder !== top && dirname(folder) !== folder) {
    folder = dirname(folder)
    found.push(folder)
  }
  return found
}
