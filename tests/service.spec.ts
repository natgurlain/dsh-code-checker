import { describe, expect, it, vi } from 'vitest'
import type { Tool } from '../src/find.ts'
import type { Change, Checker, FileProblems } from '../src/types.ts'
import { createProject, createService } from './support.ts'

const CONFIG = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] } })

/** A checker that calls every line saying "bad" an error, when it is let go. */
function fake(behaviour: { wait?: () => Promise<void>; fail?: () => boolean } = {}) {
  const problems = (text: string | null) => (text ?? '').split('\n').flatMap((line, index) => line.startsWith('bad') ? [{ line: index + 1, column: 1, code: line, message: line }] : [])
  const log = { started: 0, stopped: 0, checked: [] as string[][] }
  const checker: Checker = {
    warm: async () => {},
    check: async (changes: readonly Change[]): Promise<FileProblems[]> => {
      log.checked.push(changes.map(change => `${change.before} > ${change.after}`))
      await behaviour.wait?.()
      if (behaviour.fail?.() === true) throw new Error('crashed')
      return changes.map(change => ({ path: change.path, before: problems(change.before), after: problems(change.after) }))
    },
    stop: async () => { log.stopped += 1 },
  }
  const tool: Tool = { key: 'fake', name: 'fake', packages: [], start: async () => { log.started += 1; return checker } }
  return { log, find: () => [tool] }
}

describe('time limit', () => {
  it('lets the edit go on, and covers it with the next check', async () => {
    const work = createProject({ 'a.ts': 'ok', 'b.ts': 'ok' })
    const gate = Promise.withResolvers<void>()
    const { log, find } = fake({ wait: () => gate.promise })
    const { check } = createService({ timeLimitMs: 100 }, find)
    const start = performance.now()
    expect(await check(work, work.edit('a.ts', 'bad1'))).toEqual([])
    expect(performance.now() - start).toBeLessThan(1_000)
    gate.resolve()
    await vi.waitFor(() => expect(log.checked.length).toBe(1))
    expect(await check(work, work.edit('b.ts', 'bad2'))).toEqual(['a.ts:1 bad1', 'b.ts:1 bad2'])
    expect(await check(work, work.edit('a.ts', 'bad1\nbad3'))).toEqual(['a.ts:2 bad3'])
  })

  it('forgets an unchecked edit once something else changed that file', async () => {
    const work = createProject({ 'a.ts': 'ok', 'b.ts': 'ok' })
    const gate = Promise.withResolvers<void>()
    const { check } = createService({ timeLimitMs: 100 }, fake({ wait: () => gate.promise }).find)
    await check(work, work.edit('a.ts', 'bad1'))
    gate.resolve()
    work.put('a.ts', 'bad1 by someone else')
    expect(await check(work, work.edit('b.ts', 'bad2'))).toEqual(['b.ts:1 bad2'])
  })

  it('ends with the tool call', async () => {
    const work = createProject({ 'a.ts': 'ok' })
    const { service } = createService({}, fake({ wait: () => new Promise(() => {}) }).find)
    const controller = new AbortController()
    const result = service.check({}, [work.edit('a.ts', 'bad')], work.access, controller.signal)
    controller.abort()
    expect(await result).toEqual([])
  })
})

describe('checkers', () => {
  it('leaves one that failed alone for a while', async () => {
    const work = createProject({ 'a.ts': 'ok' })
    const { log, find } = fake({ fail: () => true })
    const { check } = createService({}, find)
    expect(await check(work, work.edit('a.ts', 'bad1'))).toEqual([])
    expect(await check(work, work.edit('a.ts', 'bad2'))).toEqual([])
    expect(log).toMatchObject({ started: 1, stopped: 1 })
  })

  it('checks nothing outside the workspace unless the conversation has full access', async () => {
    const work = createProject({ 'in/a.ts': 'ok', 'out/a.ts': 'ok' })
    const { log, find } = fake()
    const { service } = createService({}, find)
    const run = (file: string, mode: 'workspace-write' | 'full') =>
      service.check({}, [work.edit(file, `bad ${mode}`)], { workspace: work.path('in'), additionalRoots: [], mode }, new AbortController().signal)
    expect(await run('out/a.ts', 'workspace-write')).toEqual([])
    expect(log.started).toBe(0)
    expect((await run('in/a.ts', 'workspace-write')).length).toBe(1)
    expect((await run('out/a.ts', 'full')).length).toBe(1)
    // A process started without limits never serves a limited conversation.
    expect(log.started).toBe(2)
  })

  it('stops processes when idle and when the plugin goes away', async () => {
    const work = createProject({ 'tsconfig.json': CONFIG, 'a.ts': '' }, { typescript: 'typescript' })
    const { check, launcher, service } = createService({ idleMs: 50 })
    expect(await check(work, work.edit('a.ts', 'missing()\n'))).toEqual(['a.ts:1 TS2304'])
    await vi.waitFor(() => expect(launcher.started.map(process => process.gone())).toEqual([true]), { timeout: 5_000 })
    const busy = check(work, work.edit('a.ts', 'missing()\nagain()\n'))
    await vi.waitFor(() => expect(launcher.started.length).toBe(2))
    await service.stop()
    expect(launcher.started.every(process => process.gone())).toBe(true)
    expect(await busy).toEqual([])
    expect(await check(work, work.edit('a.ts', 'other()\n'))).toEqual([])
    expect(launcher.started.length).toBe(2)
  })

  it('survives a checker that cannot start', async () => {
    const work = createProject({ 'a.ts': 'ok' })
    const { check } = createService({}, () => [{ key: 'x', name: 'x', packages: [], start: async () => { throw new Error('no sandbox') } }])
    expect(await check(work, work.edit('a.ts', 'bad'))).toEqual([])
  })
})
