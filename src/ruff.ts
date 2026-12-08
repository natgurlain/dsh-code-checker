/** Ruff has no types, but finds undefined names and broken syntax in milliseconds, so it runs once per state. */

import type { Access, Launcher } from './launch.ts'
import { end } from './launch.ts'
import type { Change, Checker, FileProblems, Problem } from './types.ts'

/** Syntax errors, undefined names and statements that fail at run time; nothing about style. */
const RULES = 'E9,F63,F7,F82'
const LIMIT_MS = 10_000

interface RuffItem { code: string | null; message: string; location: { row: number; column: number } }

export class RuffChecker implements Checker {
  constructor(private readonly launcher: Launcher, private readonly ruff: string, private readonly root: string, private readonly mode: Access['mode']) {}

  async warm(): Promise<void> { /* nothing to load */ }

  async check(changes: readonly Change[]): Promise<FileProblems[]> {
    return Promise.all(changes.flatMap((change) => {
      const { path, before, after } = change
      if (after === null) return []
      return [Promise.all([before === null ? [] : this.problems(path, before), this.problems(path, after)])
        .then(([old, now]) => ({ path, before: old, after: now }))]
    }))
  }

  async stop(): Promise<void> { /* no process is kept */ }

  private async problems(path: string, text: string): Promise<Problem[]> {
    const handle = await this.launcher.start({
      argv: [this.ruff, 'check', '--quiet', '--no-cache', '--no-fix', '--force-exclude', '--output-format', 'json', '--select', RULES, '--stdin-filename', path, '-'],
      cwd: this.root,
      stdin: { data: text },
      collect: 1_000_000,
    }, this.mode)
    const timer = setTimeout(() => { void end(handle) }, LIMIT_MS)
    try {
      const { exitCode } = await handle.done
      if (exitCode !== 0 && exitCode !== 1) throw new Error(`ruff ended with ${exitCode}`)
      const items = JSON.parse(handle.collected.stdout?.readFrom(0).text || '[]') as RuffItem[]
      return items.map(item => ({ line: item.location.row, column: item.location.column, code: item.code ?? 'syntax', message: item.message }))
    } finally {
      clearTimeout(timer)
    }
  }
}
