/** Keeps checkers running between edits, holds every check to the time limit, and compares the two states. */

import { readFile } from 'node:fs/promises'
import { relative } from 'node:path'
import { mergeChanges } from './changes.ts'
import { introduced } from './compare.ts'
import type { Finding } from './compare.ts'
import { languageOf, toolsFor } from './find.ts'
import type { Language, Tool } from './find.ts'
import type { Access, Launcher } from './launch.ts'
import { installStamp } from './scan.ts'
import type { Change, Checker, FileProblems } from './types.ts'

export interface Settings {
  timeLimitMs: number
  idleMs: number
  languages: ReadonlySet<Language>
}

/** A check that takes longer than this is stuck; its process is ended. */
const STUCK_MS = 120_000
const MAX_RUNNING = 4
const MAX_TEXT = 2_000_000
const MAX_OVERDUE = 20
const RETRY_MS = 60_000
const MAX_RETRY_MS = 30 * 60_000

interface Running {
  tool: Tool
  stamp: string
  checker: Promise<Checker>
  /** The last job in line; a checker does one thing at a time. */
  line: Promise<unknown>
  jobs: number
  idle: NodeJS.Timeout | undefined
}

export class CheckService {
  private readonly running = new Map<string, Running>()
  private readonly stopping = new Set<Promise<void>>()
  private readonly failed = new Map<string, { until: number; wait: number }>()
  /** Per conversation, edits whose check did not finish in time; the next check covers them too. */
  private readonly overdue = new WeakMap<object, Map<string, Change>>()
  private stopped = false

  constructor(private readonly launcher: Launcher, private readonly settings: Settings, private readonly find: typeof toolsFor = toolsFor) {}

  /** Start the checkers of a file's project, in the background. */
  warm(path: string, access: Access): void {
    for (const tool of this.tools(path, access)) {
      if (!this.running.has(keyOf(tool, access))) void this.run(tool, access, checker => checker.warm(path)).catch(() => {})
    }
  }

  /**
   * The errors these changes introduced, or none when no checker answers in time.
   * @param owner - the conversation, which has its own list of unfinished checks.
   * @param signal - the tool call's cancellation; the wait ends with it.
   */
  async check(owner: object, changes: readonly Change[], access: Access, signal: AbortSignal): Promise<Finding[]> {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(this.settings.timeLimitMs)])
    const relevant = changes.filter(change => (change.before?.length ?? 0) <= MAX_TEXT && (change.after?.length ?? 0) <= MAX_TEXT)
    const all = await this.withOverdue(owner, relevant)
    const groups = new Map<string, { tool: Tool; changes: Change[] }>()
    for (const change of all) {
      for (const tool of this.tools(change.path, access)) {
        const group = groups.get(tool.key) ?? { tool, changes: [] }
        groups.set(tool.key, group)
        group.changes.push(change)
      }
    }
    const answers = await Promise.all([...groups.values()].map(async (group) => {
      const files = await this.within(limit, stale => this.run(group.tool, access, checker => checker.check(group.changes), stale)).catch(() => undefined)
      if (files === undefined && limit.aborted) this.postpone(owner, group.changes)
      return (files ?? []).flatMap(file => findings(group.tool.name, file, group.changes))
    }))
    return dedupe(answers.flat())
  }

  /** Stop every checker and wait until their processes are gone. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const key of [...this.running.keys()]) this.end(key)
    await Promise.all(this.stopping)
  }

  private tools(path: string, access: Access): Tool[] {
    const language = languageOf(path)
    if (this.stopped || language === undefined || !this.settings.languages.has(language) || !allowed(path, access)) return []
    const now = Date.now()
    return this.find(path, language).filter(tool => (this.failed.get(keyOf(tool, access))?.until ?? 0) <= now)
  }

  private async within<T>(limit: AbortSignal, work: (stale: () => boolean) => Promise<T>): Promise<T> {
    limit.throwIfAborted()
    const late = Promise.withResolvers<never>()
    const onAbort = (): void => { late.reject(new Error('out of time')) }
    limit.addEventListener('abort', onAbort, { once: true })
    const result = work(() => limit.aborted)
    result.catch(() => {})
    try {
      return await Promise.race([result, late.promise])
    } finally {
      limit.removeEventListener('abort', onAbort)
    }
  }

  /** Put one job in the checker's line, starting the checker when needed. */
  private async run<T>(tool: Tool, access: Access, job: (checker: Checker) => Promise<T>, stale: () => boolean = () => false): Promise<T> {
    const key = keyOf(tool, access)
    const stamp = installStamp(tool.packages)
    if (this.running.get(key) !== undefined && this.running.get(key)!.stamp !== stamp) this.end(key)
    let entry = this.running.get(key)
    if (entry === undefined) {
      const checker = tool.start(this.launcher, access.mode)
      checker.catch(() => {})
      entry = { tool, stamp, checker, line: Promise.resolve(), jobs: 0, idle: undefined }
    }
    // Least recently used first.
    this.running.delete(key)
    this.running.set(key, entry)
    for (const [other, { jobs }] of this.running) {
      if (this.running.size > MAX_RUNNING && other !== key && jobs === 0) this.end(other)
    }
    const current = entry
    clearTimeout(current.idle)
    current.jobs += 1
    const result = current.line.then(async () => {
      // The first job also loads the project, so it runs even when nobody waits for it any more.
      if (stale() && current.jobs > 1) throw new Error('out of time')
      const stuck = setTimeout(() => { this.fail(key, current) }, STUCK_MS)
      stuck.unref()
      try {
        const value = await job(await current.checker)
        this.failed.delete(key)
        return value
      } catch (error) {
        this.fail(key, current)
        throw error
      } finally {
        clearTimeout(stuck)
      }
    })
    current.line = result.catch(() => {}).finally(() => {
      current.jobs -= 1
      if (current.jobs > 0 || this.running.get(key) !== current) return
      current.idle = setTimeout(() => { this.end(key) }, this.settings.idleMs)
      current.idle.unref()
    })
    return result
  }

  /** Stop a checker that failed and leave it alone for a while, longer each time. */
  private fail(key: string, entry: Running): void {
    if (this.running.get(key) !== entry) return
    const wait = Math.min((this.failed.get(key)?.wait ?? RETRY_MS / 2) * 2, MAX_RETRY_MS)
    this.failed.set(key, { until: Date.now() + wait, wait })
    this.end(key)
  }

  private end(key: string): void {
    const entry = this.running.get(key)
    if (entry === undefined) return
    this.running.delete(key)
    clearTimeout(entry.idle)
    const done = entry.checker.then(checker => checker.stop()).catch(() => {}).finally(() => { this.stopping.delete(done) })
    this.stopping.add(done)
  }

  private postpone(owner: object, changes: readonly Change[]): void {
    const list = this.overdue.get(owner) ?? new Map<string, Change>()
    this.overdue.set(owner, list)
    for (const change of changes) if (list.size < MAX_OVERDUE) list.set(change.path, change)
  }

  /** Add edits that were not checked in time, as long as nothing else changed those files since. */
  private async withOverdue(owner: object, changes: readonly Change[]): Promise<Change[]> {
    const list = this.overdue.get(owner)
    if (list === undefined) return [...changes]
    this.overdue.delete(owner)
    const edited = new Map(changes.map(change => [change.path, change]))
    const valid = await Promise.all([...list.values()].map(async (old) => {
      const now = edited.get(old.path)
      const text = now === undefined ? await readFile(old.path, 'utf8').catch(() => null) : now.before
      return text === old.after ? [old] : []
    }))
    return mergeChanges([...valid.flat(), ...changes])
  }
}

const keyOf = (tool: Tool, access: Access): string => `${access.mode}:${tool.key}`

/** Outside its workspace a sandboxed conversation may not run a project's programs on our account. */
function allowed(path: string, access: Access): boolean {
  return access.mode === 'full' || [access.workspace, ...access.additionalRoots].some((folder) => {
    const inside = relative(folder, path)
    return inside !== '' && !inside.startsWith('..')
  })
}

function findings(checker: string, file: FileProblems, changes: readonly Change[]): Finding[] {
  const change = changes.find(item => item.path === file.path)
  if (change === undefined || change.after === null) return []
  return introduced(file.before, file.after, change.before, change.after)
    .sort((a, b) => a.line - b.line || a.column - b.column)
    .map(problem => ({ ...problem, path: file.path, checker }))
}

/** Mypy and ruff both report an undefined name; one line about it is enough. */
function dedupe(found: readonly Finding[]): Finding[] {
  return found.filter((finding, index) => finding.checker !== 'ruff'
    || !found.some((other, at) => at !== index && other.checker !== 'ruff' && other.path === finding.path && other.line === finding.line))
}
