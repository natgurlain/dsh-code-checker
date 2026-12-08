import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createProject, createService } from './support.ts'

const CONFIG = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, noUnusedLocals: true, module: 'esnext', moduleResolution: 'bundler', types: [] }, include: ['src'] })
const OLD = 'import { count } from "./count"\nexport const old: string = count\n'

// The same behaviour from the compiler's own API (before 7) and from its language server (7).
describe.each([['6', 'typescript'], ['7', 'typescript-7']])('TypeScript %s', (_version, installed) => {
  const project = (files: Record<string, string> = {}) =>
    createProject({ 'tsconfig.json': CONFIG, 'src/count.ts': 'export const count: number = 1\n', 'src/a.ts': OLD, ...files }, { typescript: installed })

  it('reports what an edit introduced and not what was there', async () => {
    const work = project()
    const { check } = createService()
    expect(await check(work, work.edit('src/a.ts', `// moved\n${OLD}import { gone } from "./gone"\nexport const now: string = 3\nmissing(gone)\n`)))
      .toEqual(['src/a.ts:4 TS2307', 'src/a.ts:5 TS2322', 'src/a.ts:6 TS2304'])
    // The errors of the first edit are old by now.
    expect(await check(work, work.edit('src/a.ts', `${OLD}import { gone } from "./gone"\nexport const now: string = 3\nmissing(gone)\nexport const more: number = ""\n`)))
      .toEqual(['src/a.ts:6 TS2322'])
  })

  it('reports syntax errors but not names that are unused so far', async () => {
    const work = project()
    const { check } = createService()
    expect(await check(work, work.edit('src/a.ts', `${OLD}import { count as other } from "./count"\n`))).toEqual([])
    const broken = await check(work, work.edit('src/a.ts', `${OLD}export function (\n`))
    expect(broken.length).toBeGreaterThan(0)
    expect(broken.every(line => line.startsWith('src/a.ts:'))).toBe(true)
  })

  it('checks new files, and edits that use them right away', async () => {
    const work = project()
    const { check } = createService()
    expect(await check(work, work.edit('src/b.ts', 'export const b: number = ""\n'))).toEqual(['src/b.ts:1 TS2322'])
    expect(await check(work, work.edit('src/a.ts', `${OLD}import { b } from "./b"\nexport const c: number = b\n`))).toEqual([])
    // Created by something else than the checked tools, just before the edit.
    work.put('src/late.ts', 'export const late = 1\n')
    expect(await check(work, work.edit('src/a.ts', `${OLD}import { late } from "./late"\nexport const c: string = late\n`))).toEqual(['src/a.ts:4 TS2322'])
  })

  it('sees one patch as one change', async () => {
    const work = project()
    const { check } = createService()
    expect(await check(work,
      work.edit('src/count.ts', null),
      work.edit('src/number.ts', 'export const count: number = 1\n'),
      work.edit('src/a.ts', OLD.replace('./count', './number')),
    )).toEqual([])
    expect(await check(work,
      work.edit('src/a.ts', `${OLD.replace('./count', './number')}export const a: number = ""\n`),
      work.edit('src/new.ts', 'export const b: number = ""\n'),
    )).toEqual(['src/a.ts:3 TS2322', 'src/new.ts:1 TS2322'])
    expect(await check(work, work.edit('src/number.ts', null), work.edit('src/a.ts', `${OLD.replace('./count', './number')}// same\n`))).toEqual(['src/a.ts:1 TS2307'])
  })

  it('is silent about files no tsconfig.json covers', async () => {
    const work = project()
    const { check } = createService()
    expect(await check(work, work.edit('tests/a.ts', 'export const a: string = 1\n'))).toEqual([])
  })

  it('finds the project that covers a file through references', async () => {
    const work = project({
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }),
      'tsconfig.app.json': CONFIG,
    })
    const { check } = createService()
    expect(await check(work, work.edit('src/a.ts', `${OLD}export const b: number = ""\n`))).toEqual(['src/a.ts:3 TS2322'])
  })

  it('starts nothing without a tsconfig.json or without TypeScript', async () => {
    const { check, launcher } = createService()
    const plain = createProject({ 'a.ts': '' }, { typescript: installed })
    expect(await check(plain, plain.edit('a.ts', 'missing()\n'))).toEqual([])
    const bare = createProject({ 'tsconfig.json': CONFIG, 'src/a.ts': '' })
    expect(await check(bare, bare.edit('src/a.ts', 'missing()\n'))).toEqual([])
    expect(launcher.started).toEqual([])
  })
})

it.each([['6', 'typescript'], ['7', 'typescript-7']])('TypeScript %s never installs type packages', async (_version, installed) => {
  const work = createProject({ 'jsconfig.json': '{"compilerOptions":{"checkJs":true},"typeAcquisition":{"enable":true,"include":["jquery"]}}', 'package.json': '{"dependencies":{"express":"4"}}', 'a.js': '' }, { typescript: installed })
  work.put('bin/npm', `#!/bin/sh\necho "$@" >> ${work.path('npm-was-run')}\n`)
  chmodSync(work.path('bin/npm'), 0o755)
  vi.stubEnv('PATH', `${work.path('bin')}:${process.env.PATH}`)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const { check } = createService()
  expect(await check(work, work.edit('a.js', 'import e from "express"\nmissing(e)\n'))).toContain('a.js:2 TS2304')
  await delay(1_500)
  expect(existsSync(work.path('npm-was-run'))).toBe(false)
})

it('follows a changed tsconfig.json', async () => {
  const work = createProject({ 'tsconfig.json': CONFIG, 'src/a.ts': '' }, { typescript: 'typescript' })
  const { check } = createService()
  expect(await check(work, work.edit('src/a.ts', 'export function f(a) { return a }\n'))).toEqual(['src/a.ts:1 TS7006'])
  work.put('tsconfig.json', CONFIG.replace('"strict":true', '"strict":false'))
  expect(await check(work, work.edit('src/a.ts', 'export function g(a) { return a }\nexport function f(a) { return a }\n'))).toEqual([])
})

it('starts the checker anew after packages were installed', async () => {
  const work = createProject({ 'tsconfig.json': CONFIG, 'src/a.ts': '' }, { typescript: 'typescript' })
  const { check, launcher } = createService()
  expect(await check(work, work.edit('src/a.ts', 'import "pkg"\nimport { p } from "pkg"\nexport const a = p\n'))).toContain('src/a.ts:2 TS2307')
  mkdirSync(work.path('node_modules/pkg'))
  writeFileSync(work.path('node_modules/pkg/package.json'), '{"name":"pkg","types":"i.d.ts"}')
  writeFileSync(work.path('node_modules/pkg/i.d.ts'), 'export const p: number\n')
  expect(await check(work, work.edit('src/a.ts', 'import { p } from "pkg"\nexport const a: string = p\n'))).toEqual(['src/a.ts:2 TS2322'])
  expect(launcher.started.length).toBe(2)
  rmSync(work.path('node_modules/pkg'), { recursive: true })
})
