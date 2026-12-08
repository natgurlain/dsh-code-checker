/**
 * `@natgurlain/dsh-code-checker`: after the agent's `edit`, `write` or
 * `apply_patch`, the checker the project already has looks at the changed files,
 * and the errors that edit introduced are added to the tool's result.
 *
 * @module @natgurlain/dsh-code-checker
 */

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-shell'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { changesOf } from './changes.ts'
import { report } from './compare.ts'
import { languageOf } from './find.ts'
import type { Language } from './find.ts'
import { accessOf, createLauncher } from './launch.ts'
import type { Access } from './launch.ts'
import { CheckService } from './service.ts'

export const name = 'code-checker'
export const inject = ['tools', 'subprocess']

export interface Config {
  timeLimitMs?: number
  maxErrors?: number
  typescript?: boolean
  python?: boolean
  warmUp?: boolean
  idleMinutes?: number
}

export const Config: z<Config> = z.object({
  timeLimitMs: z.natural().min(100).max(30_000).default(2_000).description('The longest an edit may wait for its check, in milliseconds.'),
  maxErrors: z.natural().min(1).max(50).default(8).description('How many errors one result lists.'),
  typescript: z.boolean().default(true).description('Check TypeScript and JavaScript.'),
  python: z.boolean().default(true).description('Check Python.'),
  warmUp: z.boolean().default(true).description('Start the checker when the agent reads a source file, so the first edit is checked in time.'),
  idleMinutes: z.number().min(0.01).max(24 * 60).default(10).description('Stop a checker that was not used for this long.'),
})

/** Tools that let an agent run programs. An agent without any of them gets no checks. */
const RUNS_PROGRAMS = new Set(['bash', 'pwsh', 'run_code', 'terminal_open'])

export function apply(ctx: Context, config: Config): void {
  // Checked on Linux and macOS only.
  if (process.platform === 'win32') return
  const settings = Config(config) as Required<Config>
  const languages = new Set<Language>([...settings.typescript ? ['typescript' as const] : [], ...settings.python ? ['python' as const] : []])
  const launcher = createLauncher(() => ctx.get('subprocess'), () => ctx.get('sandbox'))
  const service = new CheckService(launcher, { timeLimitMs: settings.timeLimitMs, idleMs: settings.idleMinutes * 60_000, languages })
  ctx.effect(() => () => service.stop(), 'code-checker: running checkers')

  /** What the calling conversation may run, or undefined when it may run nothing here. */
  const accessFor = (exec: Readonly<ToolExecution>): Access | undefined => {
    // A call in another environment changed files on another machine.
    if (exec.environment !== undefined) return undefined
    const shell = ctx.get('shell')
    if (shell === undefined || !ctx.tools.getAll(exec.agent).some(tool => RUNS_PROGRAMS.has(tool.name))) return undefined
    const policy = ctx.get('sandboxPolicy')?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
    // A DSH set up without a sandbox runs commands without one.
    if (policy === undefined) return shell.sandboxMode === undefined ? { workspace: process.cwd(), additionalRoots: [], mode: 'full' } : undefined
    const access = accessOf(policy)
    const real = (path: string): string => { try { return realpathSync(path) } catch { return path } }
    return { ...access, workspace: real(access.workspace) }
  }

  const textFor = async (exec: ToolExecution, result: Readonly<ToolExecutionResult>): Promise<string | undefined> => {
    if (result.isError) return undefined
    const changes = changesOf(exec.name, result.value).filter(change => languageOf(change.path) !== undefined)
    if (changes.length === 0) return undefined
    const access = accessFor(exec)
    if (access === undefined) return undefined
    const found = await service.check(exec.agent ?? service, changes, access, exec.signal)
    return report(found, access.workspace, settings.maxErrors)
  }

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    // Whatever goes wrong here, the edit stays the success it was.
    const text = await textFor(exec, result).catch(() => undefined)
    if (text === undefined) return decision
    if (exec.parent === undefined && decision.value === undefined) {
      const { content, ...rest } = decision
      return { ...rest, content: [...content ?? result.content, { type: 'text', text }] }
    }
    // A program made this call and gets only its value, so the model is told next to the program's result.
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'code-checker', form: 'notice', summary: text.split('\n', 1)[0] },
    } as unknown as NonNullable<PostToolDecision['additionalContexts']>[number]
    return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], message] }
  })

  if (settings.warmUp) {
    ctx.on('tools/result', (exec, result) => {
      const path = exec.name === 'read' && !result.isError ? (exec.arguments as { file_path?: unknown } | null)?.file_path : undefined
      if (typeof path !== 'string' || languageOf(path) === undefined) return
      try {
        const access = accessFor(exec)
        // A read-only conversation is not about to edit.
        if (access !== undefined && access.mode !== 'read-only') service.warm(realpathSync(resolve(access.workspace, path)), access)
      } catch { /* not a file here, or a conversation that is ending */ }
    })
  }
}
