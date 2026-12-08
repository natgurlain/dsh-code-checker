/** Find the checkers a project already has. Nothing is installed or downloaded, and nothing is run to find out. */

import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Access, Launcher } from './launch.ts'
import { LspChecker } from './lsp.ts'
import type { LspDiagnostic } from './lsp.ts'
import { RuffChecker } from './ruff.ts'
import { parents } from './scan.ts'
import { WorkerChecker } from './worker.ts'
import type { Checker, Problem } from './types.ts'

export type Language = 'typescript' | 'python'

/** One checker for one project, not started yet. */
export interface Tool {
  /** Same key, same project and checker: one process serves every edit there. */
  key: string
  /** Shown to the agent, such as `TypeScript 6.0.3`. */
  name: string
  /** Folders whose installed packages the checker reads. */
  packages: readonly string[]
  start(launcher: Launcher, mode: Access['mode']): Promise<Checker>
}

/** The worker next to this file: built, or the source when tests run it. */
const TS_WORKER = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './ts-worker.ts' : './ts-worker.js', import.meta.url))

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const PY_EXTENSIONS = new Set(['.py', '.pyi'])

export function languageOf(path: string): Language | undefined {
  if (path.includes(`${sep}node_modules${sep}`) || path.includes(`${sep}site-packages${sep}`)) return undefined
  const extension = extname(path)
  return TS_EXTENSIONS.has(extension) ? 'typescript' : PY_EXTENSIONS.has(extension) ? 'python' : undefined
}

/** The checkers for a file, none when its project has none. */
export function toolsFor(path: string, language: Language, env: NodeJS.ProcessEnv = process.env): Tool[] {
  if (language === 'typescript') {
    const tool = typescript(path)
    return tool === undefined ? [] : [tool]
  }
  return python(path, env)
}

const read = (path: string): string | undefined => {
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}
const real = (path: string): string | undefined => {
  try { return realpathSync(path) } catch { return undefined }
}
const manifest = (path: string): { version?: string } | undefined => {
  try { return JSON.parse(readFileSync(path, 'utf8')) as { version?: string } } catch { return undefined }
}

/** The repository the folder is in, unless that is the home folder or above it (dotfiles kept in Git). */
function repository(folder: string): string | undefined {
  const found = parents(folder).find(parent => existsSync(join(parent, '.git')))
  return found === undefined || !relative(found, homedir()).startsWith('..') ? undefined : found
}

function typescript(path: string): Tool | undefined {
  const folders = parents(dirname(path))
  const home = folders.find(folder => existsSync(join(folder, 'node_modules', 'typescript', 'package.json')))
  if (home === undefined) return undefined
  const root = repository(home) ?? home
  if (!parents(dirname(path), root).some(folder => existsSync(join(folder, 'tsconfig.json')) || existsSync(join(folder, 'jsconfig.json')))) return undefined
  const installed = real(join(home, 'node_modules', 'typescript'))
  if (installed === undefined) return undefined
  const version = manifest(join(installed, 'package.json'))?.version ?? ''
  const shared = { key: `typescript:${installed}:${root}`, name: `TypeScript ${version}`, packages: [...new Set([home, root])] }
  const library = join(installed, 'lib', 'typescript.js')
  if (existsSync(library)) {
    return {
      ...shared,
      start: async (launcher, mode) => new WorkerChecker(await launcher.start({
        argv: [process.execPath, TS_WORKER, library, root],
        cwd: root,
        stdin: 'pipe',
      }, mode)),
    }
  }
  // TypeScript 7 is a native program with a language server inside.
  const program = nativeTypescript(installed)
  if (program === undefined) return undefined
  return {
    ...shared,
    start: async (launcher, mode) => new LspChecker(await launcher.start({ argv: [program, '--lsp', '--stdio'], cwd: root, stdin: 'pipe' }, mode), {
      root,
      extensions: new Set([...TS_EXTENSIONS, '.json']),
      // Otherwise it runs `npm install` for type packages it thinks are missing.
      settings: section => ['js/ts', 'typescript', 'javascript'].includes(section) ? { tsserver: { automaticTypeAcquisition: { enabled: false } } } : null,
      covers: async (ask, uri) => {
        // A file outside every tsconfig.json would be checked with made-up settings.
        const info = await ask('custom/projectInfo', { textDocument: { uri } }) as { configFilePath?: string } | null
        return info?.configFilePath !== undefined && info.configFilePath !== ''
      },
      problem: item => item.severity === 1 ? problemOf(item, 'TS') : undefined,
    }),
  }
}

function nativeTypescript(installed: string): string | undefined {
  try {
    const require = createRequire(join(installed, 'package.json'))
    const program = join(dirname(require.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`)), 'lib', 'tsc')
    return existsSync(program) ? program : undefined
  } catch {
    return undefined
  }
}

function problemOf(item: LspDiagnostic, prefix = ''): Problem {
  const { line, character } = item.range.start
  return { line: line + 1, column: character + 1, code: item.code === undefined ? '' : `${prefix}${item.code}`, message: item.message }
}

const PYTHON_ROOT = ['pyproject.toml', 'pyrightconfig.json', 'mypy.ini', '.mypy.ini', 'ruff.toml', '.ruff.toml', 'setup.cfg', 'setup.py', 'requirements.txt']

interface PythonProject {
  root: string
  /** The project's own environment. */
  venv: string | undefined
  /** Where its packages are. */
  site: string | undefined
  /** The folder and its parents up to the repository, nearest first. */
  folders: string[]
  env: NodeJS.ProcessEnv
}

function python(path: string, env: NodeJS.ProcessEnv): Tool[] {
  const top = repository(dirname(path))
  const around = top === undefined ? parents(dirname(path)).filter(folder => relative(folder, homedir()).startsWith('..')) : parents(dirname(path), top)
  const venv = around.flatMap(folder => [join(folder, '.venv'), join(folder, 'venv')]).find(folder => existsSync(join(folder, 'pyvenv.cfg')))
  const root = around.find(folder => PYTHON_ROOT.some(name => existsSync(join(folder, name)))) ?? (venv === undefined ? undefined : dirname(venv))
  if (root === undefined) return []
  const project: PythonProject = { root, venv, site: venv === undefined ? undefined : sitePackages(venv), folders: parents(root, top ?? root), env }
  const types = pyright(project)
  if (types !== undefined) return [types]
  // Mypy skips functions without annotations; ruff finds the undefined names in them.
  return [mypy(project), ruff(project)].filter(tool => tool !== undefined)
}

function sitePackages(venv: string): string | undefined {
  try {
    const version = readdirSync(join(venv, 'lib')).find(name => name.startsWith('python'))
    return version === undefined ? undefined : join(venv, 'lib', version, 'site-packages')
  } catch {
    return undefined
  }
}

/** Whether the project's files set the tool up. Only then is one from PATH used. */
function configured(project: PythonProject, tool: 'pyright' | 'basedpyright' | 'mypy' | 'ruff'): boolean {
  const own = { pyright: ['pyrightconfig.json'], basedpyright: ['pyrightconfig.json'], mypy: ['mypy.ini', '.mypy.ini'], ruff: ['ruff.toml', '.ruff.toml'] }[tool]
  return project.folders.some(folder => own.some(name => existsSync(join(folder, name)))
    || read(join(folder, 'pyproject.toml'))?.includes(`[tool.${tool}`) === true
    || (tool === 'mypy' && read(join(folder, 'setup.cfg'))?.includes('[mypy') === true))
}

/** A program from the project's environment, or from PATH when the project's files set it up. */
function program(project: PythonProject, name: 'mypy' | 'ruff'): { path: string; own: boolean } | undefined {
  if (project.venv !== undefined && existsSync(join(project.venv, 'bin', name))) return { path: join(project.venv, 'bin', name), own: true }
  const path = configured(project, name) ? onPath(name, project.env) : undefined
  return path === undefined ? undefined : { path, own: false }
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return (env.PATH ?? '').split(delimiter).filter(folder => folder.startsWith('/')).map(folder => join(folder, name)).find((path) => {
    try {
      accessSync(path, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

/**
 * Pyright's language server script. The `pyright` package from PyPI is only a
 * downloader, so its command is never run; the copy it already fetched is used.
 */
function pyrightServer(project: PythonProject): { script: string; name: string } | undefined {
  const inNode = (folder: string, name: string): string => join(folder, 'node_modules', name, 'langserver.index.js')
  const candidates: { script: string; name: string }[] = project.folders.flatMap(folder =>
    ['basedpyright', 'pyright'].map(name => ({ script: inNode(folder, name), name })))
  if (project.site !== undefined) {
    candidates.push({ script: join(project.site, 'basedpyright', 'langserver.index.js'), name: 'basedpyright' })
    const version = readdirSafe(project.site).map(name => /^pyright-(.+)\.dist-info$/u.exec(name)?.[1]).find(found => found !== undefined)
    if (version !== undefined) {
      const cache = project.env.PYRIGHT_PYTHON_CACHE_DIR ?? join(project.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'pyright-python')
      candidates.push({ script: inNode(join(cache, version), 'pyright'), name: 'pyright' })
    }
  }
  for (const name of ['basedpyright', 'pyright'] as const) {
    const command = configured(project, name) ? onPath(`${name}-langserver`, project.env) : undefined
    const script = command === undefined ? undefined : real(command)
    if (script !== undefined && basename(script) === 'langserver.index.js') candidates.push({ script, name })
  }
  return candidates.find(candidate => atLeast(manifest(join(dirname(candidate.script), 'package.json'))?.version, ANSWERS_SINCE[candidate.name]!))
}

/** The first versions that can be asked for a file's errors; older ones announce them at a time of their choosing. */
const ANSWERS_SINCE: Record<string, readonly number[]> = { pyright: [1, 1, 398], basedpyright: [1, 28, 2] }

function atLeast(version: string | undefined, wanted: readonly number[]): boolean {
  if (version === undefined) return false
  const parts = version.split('.').map(part => Number.parseInt(part, 10))
  const at = wanted.findIndex((number, index) => parts[index] !== number)
  return at < 0 || (parts[at] ?? 0) > wanted[at]!
}

const readdirSafe = (folder: string): string[] => {
  try { return readdirSync(folder) } catch { return [] }
}

function pyright(project: PythonProject): Tool | undefined {
  const server = pyrightServer(project)
  if (server === undefined) return undefined
  const { root, venv, site } = project
  const analysis = { diagnosticMode: 'openFilesOnly', autoSearchPaths: true, useLibraryCodeForTypes: true }
  return {
    key: `pyright:${server.script}:${root}`,
    name: `${server.name} ${manifest(join(dirname(server.script), 'package.json'))?.version ?? ''}`.trim(),
    packages: site === undefined ? [] : [site],
    start: async (launcher, mode) => new LspChecker(await launcher.start({ argv: [process.execPath, server.script, '--stdio'], cwd: root, stdin: 'pipe' }, mode), {
      root,
      extensions: new Set([...PY_EXTENSIONS, '.toml', '.json']),
      settings: section => section === 'python'
        ? { analysis, ...venv === undefined ? {} : { pythonPath: join(venv, 'bin', 'python') } }
        : section.endsWith('analysis') ? analysis : null,
      problem: item => item.severity !== 1
        // Without the project's environment every installed package looks missing.
        || (venv === undefined && item.code === 'reportMissingImports') ? undefined : problemOf(item),
    }),
  }
}

function mypy(project: PythonProject): Tool | undefined {
  const found = program(project, 'mypy')
  const command = found === undefined ? undefined : found.own ? found.path : real(found.path)
  const interpreter = command === undefined ? undefined : join(dirname(command), 'python')
  if (found === undefined || interpreter === undefined || !existsSync(interpreter)) return undefined
  const { root, site } = project
  return {
    key: `mypy:${interpreter}:${root}`,
    name: 'mypy',
    packages: site === undefined ? [] : [site],
    start: async (launcher, mode) => {
      // It needs a folder for its cache, which a read-only conversation does not allow.
      if (mode === 'read-only') throw new Error('mypy needs a writable folder')
      const folder = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-code-checker-')))
      const remove = (): Promise<void> => rm(folder, { recursive: true, force: true }).catch(() => {})
      try {
        const checker = new WorkerChecker(await launcher.start({
          argv: [interpreter, fileURLToPath(new URL('./mypy_worker.py', import.meta.url)), folder],
          cwd: root,
          stdin: 'pipe',
          env: { PYTHONDONTWRITEBYTECODE: '1' },
          writable: folder,
        }, mode))
        const missing = new Set(['import-not-found', 'import-untyped', 'import'])
        return {
          warm: path => checker.warm(path),
          check: async (changes) => {
            const files = await checker.check(changes)
            // A mypy outside the project's environment cannot see its packages.
            return found.own ? files : files.map(file => ({ ...file, after: file.after.filter(item => !missing.has(item.code)) }))
          },
          stop: async () => {
            await checker.stop()
            await remove()
          },
        }
      } catch (error) {
        await remove()
        throw error
      }
    },
  }
}

function ruff(project: PythonProject): Tool | undefined {
  const found = program(project, 'ruff')
  if (found === undefined) return undefined
  return {
    key: `ruff:${found.path}:${project.root}`,
    name: 'ruff',
    packages: [],
    start: async (launcher, mode) => new RuffChecker(launcher, found.path, project.root, mode),
  }
}
