import type { Context } from '@deepseek-ai/cordis'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, onTestFinished } from 'vitest'
import { apply } from '../src/index.ts'
import { createProject, TestLauncher } from './support.ts'

type Listener = (exec: object, result: object, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>

/** The plugin in a stand-in for DSH; the smoke test runs it in the real one. */
function mount(options: { tools?: string[]; mode?: string; sandbox?: boolean } = {}) {
  const work = createProject({ 'tsconfig.json': '{"compilerOptions":{"strict":true,"types":[]}}', 'a.ts': '' }, { typescript: 'typescript' })
  const launcher = new TestLauncher()
  const listeners = new Map<string, Listener>()
  const services: Record<string, unknown> = {
    shell: { sandboxMode: 'workspace-write' },
    sandboxPolicy: { resolve: () => ({ mode: options.mode ?? 'workspace-write', workspaceRoot: work.root }) },
    sandbox: options.sandbox === false ? undefined : { confine: async (argv: readonly string[]) => ({ argv }) },
    subprocess: { spawn: (spec: { argv: string[]; cwd: string }) => launcher.start({ argv: spec.argv, cwd: spec.cwd, stdin: 'pipe' }) },
  }
  const ctx = {
    get: (name: string) => services[name],
    on: (name: string, listener: Listener) => { listeners.set(name, listener) },
    effect: (setup: () => () => Promise<void>) => { onTestFinished(setup()) },
    tools: { getAll: () => (options.tools ?? ['bash', 'edit']).map(name => ({ name })) },
  }
  apply(ctx as unknown as Context, { timeLimitMs: 30_000 })
  const content = [{ type: 'text', text: 'updated' }]
  return {
    launcher,
    edit: (exec: object = {}, decision: PostToolDecision = { kind: 'accept' }, result: object = {}) => listeners.get('tools/post-execute')!(
      { name: 'edit', arguments: {}, signal: new AbortController().signal, ...exec },
      { isError: false, value: work.edit('a.ts', `missing(${Math.random()})\n`), content, ...result },
      async () => decision,
    ),
  }
}

const ADDED = { type: 'text', text: 'This change introduced 1 error (TypeScript 6.0.3):\na.ts:1:1 TS2304: Cannot find name \'missing\'.' }

describe('the plugin', () => {
  it('adds the errors after what the result already says', async () => {
    expect(await mount().edit()).toEqual({ kind: 'accept', content: [{ type: 'text', text: 'updated' }, ADDED] })
    const replaced = { type: 'text' as const, text: 'from another plugin' }
    expect(await mount().edit({}, { kind: 'accept', content: [replaced] })).toEqual({ kind: 'accept', content: [replaced, ADDED] })
  })

  it('tells the model directly when a program made the edit', async () => {
    const decision = await mount().edit({ parent: {} })
    expect(decision).not.toHaveProperty('content')
    expect(decision.additionalContexts).toMatchObject([{ role: 'user', content: [ADDED], source: { kind: 'code-checker' } }])
  })

  it.each([
    ['the edit failed', {}, {}, undefined, { isError: true, value: undefined }],
    ['another plugin blocked the result', {}, {}, { kind: 'block' as const, feedback: [] }, {}],
    ['the files are on another machine', {}, { environment: { id: 'x' } }, undefined, {}],
    ['the agent has no tool to run programs', { tools: ['read', 'edit'] }, {}, undefined, {}],
    ['there is no sandbox and the conversation needs one', { sandbox: false }, {}, undefined, {}],
  ])('starts nothing and changes nothing when %s', async (_name, options, exec, decision: PostToolDecision | undefined, result) => {
    const { edit, launcher } = mount(options)
    expect(await edit(exec, decision, result)).toEqual(decision ?? { kind: 'accept' })
    expect(launcher.started).toEqual([])
  })

  it('runs without a sandbox only with full access', async () => {
    expect(await mount({ sandbox: false, mode: 'danger-full-access' }).edit()).toHaveProperty('content')
  })
})
