import { chmodSync, existsSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { toolsFor } from '../src/find.ts'
import { createProject, createService } from './support.ts'

const OLD = 'old: int = "text"\n'

describe('pyright', () => {
  it('reports what an edit introduced and not what was there', async () => {
    const work = createProject({ 'pyproject.toml': '', 'a.py': OLD, 'helper.py': 'def size(name: str) -> int:\n    return len(name)\n' }, { pyright: 'pyright' })
    const { check } = createService()
    expect(await check(work, work.edit('a.py', `# moved\n${OLD}import helper\nhelper.size(3)\nprint(missing)\n`)))
      .toEqual(['a.py:4 reportArgumentType', 'a.py:5 reportUndefinedVariable'])
    // A module something else created just before the edit.
    work.put('late.py', 'value = 1\n')
    expect(await check(work, work.edit('a.py', `${OLD}import late\nprint(late.value, late.nothing)\n`))).toEqual(['a.py:3 reportAttributeAccessIssue'])
  })

  it('does not call packages missing when the project has no environment to look in', async () => {
    const work = createProject({ 'pyproject.toml': '', 'a.py': '' }, { pyright: 'pyright' })
    const { check } = createService()
    expect(await check(work, work.edit('a.py', 'import some_package\n'))).toEqual([])
  })
})

// Needs `python3 -m venv .venv-test && .venv-test/bin/pip install mypy ruff`.
const environment = fileURLToPath(new URL('../.venv-test', import.meta.url))
describe.skipIf(!existsSync(environment))('mypy and ruff', () => {
  it('reports what an edit introduced, each error once, and leaves no files behind', async () => {
    const work = createProject({ 'pyproject.toml': '[tool.mypy]\nstrict = false\n', 'a.py': OLD })
    symlinkSync(environment, work.path('.venv'))
    const { check } = createService()
    expect(await check(work, work.edit('a.py', `${OLD}import nowhere\nnow: str = 3\nprint(missing)\ndef f(a):\n    return unknown\n`)))
      .toEqual(['a.py:2 import-not-found', 'a.py:3 assignment', 'a.py:4 name-defined', 'a.py:6 F821'])
    expect(existsSync(work.path('.mypy_cache'))).toBe(false)
    expect(existsSync(work.path('.ruff_cache'))).toBe(false)
    expect(await check(work, work.edit('a.py', `${OLD}import nowhere\nnow: str = 3\nprint(missing)\n`))).toEqual([])
    expect(await check(work, work.edit('b.py', 'def broken(:\n'))).toContain('b.py:1 syntax')
  })
})

describe('toolsFor', () => {
  const command = (work: ReturnType<typeof createProject>, name: string): void => {
    work.put(name, '#!/bin/sh\n')
    chmodSync(work.path(name), 0o755)
  }

  it('takes a program from PATH only when the project sets it up', () => {
    const work = createProject({ 'plain/pyproject.toml': '', 'set/pyproject.toml': '[tool.ruff]\n' })
    command(work, 'bin/ruff')
    const names = (path: string) => toolsFor(work.path(path), 'python', { PATH: work.path('bin') }).map(tool => tool.name)
    expect(names('plain/a.py')).toEqual([])
    expect(names('set/a.py')).toEqual(['ruff'])
  })

  it('never runs the pyright command from PyPI, which downloads pyright', () => {
    const work = createProject({ 'pyproject.toml': '[tool.pyright]\n', '.venv/pyvenv.cfg': '', '.venv/lib/python3.12/site-packages/pyright-1.1.400.dist-info/METADATA': '' })
    command(work, 'bin/pyright-langserver')
    const env = { PATH: work.path('bin'), PYRIGHT_PYTHON_CACHE_DIR: work.path('cache') }
    expect(toolsFor(work.path('a.py'), 'python', env)).toEqual([])
    // Once it was fetched, that copy is used, unless it is too old to be asked.
    work.put('cache/1.1.400/node_modules/pyright/langserver.index.js', '')
    work.put('cache/1.1.400/node_modules/pyright/package.json', '{"version":"1.1.397"}')
    expect(toolsFor(work.path('a.py'), 'python', env)).toEqual([])
    work.put('cache/1.1.400/node_modules/pyright/package.json', '{"version":"1.1.400"}')
    expect(toolsFor(work.path('a.py'), 'python', env).map(tool => tool.name)).toEqual(['pyright 1.1.400'])
  })
})
