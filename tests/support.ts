import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onTestFinished } from 'vitest'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { Access, Launcher } from '../src/launch.ts'
import { CheckService } from '../src/service.ts'
import type { Change } from '../src/types.ts'

/** A project in a temporary folder, removed after the test. */
export function createProject(files: Record<string, string>, packages: Record<string, string> = {}): Project {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'code-checker-test-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const project = new Project(root)
  for (const [path, text] of Object.entries(files)) project.put(path, text)
  for (const [name, installed] of Object.entries(packages)) {
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    symlinkSync(realpathSync(new URL(`../node_modules/${installed}`, import.meta.url)), join(root, 'node_modules', name))
  }
  return project
}

export class Project {
  constructor(readonly root: string) {}

  path(name: string): string { return join(this.root, name) }

  put(name: string, text: string): void {
    mkdirSync(dirname(this.path(name)), { recursive: true })
    writeFileSync(this.path(name), text)
  }

  /** Do what DSH's tools do: change the file and say what it was. */
  edit(name: string, after: string | null): Change {
    let before: string | null = null
    try { before = readFileSync(this.path(name), 'utf8') } catch { /* a new file */ }
    if (after === null) rmSync(this.path(name))
    else this.put(name, after)
    return { path: this.path(name), before, after }
  }

  get access(): Access { return { workspace: this.root, additionalRoots: [], mode: 'full' } }
}

/** Starts processes without a sandbox and remembers them. */
export class TestLauncher implements Launcher {
  readonly started: { argv: readonly string[]; gone: () => boolean }[] = []

  async start(command: Parameters<Launcher['start']>[0]): Promise<SubprocessHandle> {
    const child = spawn(command.argv[0]!, command.argv.slice(1), { cwd: command.cwd, env: { ...process.env, ...command.env }, stdio: 'pipe' })
    let output = ''
    if (command.collect !== undefined) child.stdout.on('data', (data) => { output += data })
    child.stderr.resume()
    if (typeof command.stdin === 'object') child.stdin.end(command.stdin.data)
    const exit = once(child, 'close').then(([exitCode, signal]) => ({ exitCode, signal }))
    exit.catch(() => {})
    this.started.push({ argv: command.argv, gone: () => child.exitCode !== null || child.signalCode !== null })
    return {
      stdin: child.stdin,
      stdout: command.collect === undefined ? child.stdout : undefined,
      stderr: undefined,
      control: undefined,
      collected: { stdout: { readFrom: () => ({ text: output, nextOffset: output.length, lossy: false }) } },
      done: exit,
      terminate: () => { child.kill('SIGKILL') },
      waitForExit: () => exit.then(() => true, () => true),
    } as SubprocessHandle
  }
}

export function createService(settings: Partial<ConstructorParameters<typeof CheckService>[1]> = {}, find?: ConstructorParameters<typeof CheckService>[2]) {
  const launcher = new TestLauncher()
  const service = new CheckService(launcher, { timeLimitMs: 30_000, idleMs: 60_000, languages: new Set(['typescript', 'python']), ...settings }, find)
  onTestFinished(() => service.stop())
  const owner = {}
  return {
    service,
    launcher,
    /** The errors a change introduced, as `file:line code`. */
    check: async (project: Project, ...changes: Change[]): Promise<string[]> =>
      (await service.check(owner, changes, project.access, new AbortController().signal))
        .map(found => `${found.path.slice(project.root.length + 1)}:${found.line} ${found.code}`),
  }
}
