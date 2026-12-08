// How long an edit waits for its check in a real project. Nothing in the project is changed.
//
//   pnpm run build && node scripts/measure.mjs <project folder> <file> [<file> ...]
//
// Each round "edits" one of the files by adding a line with a type error, then
// takes the line out again. On macOS the checker runs under the same read-only
// sandbox DSH applies.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, readFileSync, realpathSync } from 'node:fs'
import { loadavg, cpus } from 'node:os'
import { extname, resolve } from 'node:path'
import { toolsFor, languageOf } from '../lib/types/find.js'
import { CheckService } from '../lib/types/service.js'

copyFileSync(new URL('../src/mypy_worker.py', import.meta.url), new URL('../lib/types/mypy_worker.py', import.meta.url))
const [folder, ...names] = process.argv.slice(2)
const root = realpathSync(folder)
const files = names.map(name => realpathSync(resolve(root, name)))
const seatbelt = writable => ['sandbox-exec', '-p', `(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null"))${writable === undefined ? '' : ` (allow file-write* (subpath "${writable}"))`}`, '--']

const launcher = {
  async start(command) {
    const argv = process.platform === 'darwin' ? [...seatbelt(command.writable), ...command.argv] : command.argv
    const child = spawn(argv[0], argv.slice(1), { cwd: command.cwd, env: { ...process.env, ...command.env }, stdio: ['pipe', 'pipe', 'ignore'] })
    this.pid = child.pid
    let output = ''
    if (command.collect !== undefined) child.stdout.on('data', (data) => { output += data })
    if (typeof command.stdin === 'object') child.stdin.end(command.stdin.data)
    const done = once(child, 'close').then(([exitCode, signal]) => ({ exitCode, signal }))
    return { stdin: child.stdin, stdout: child.stdout, done, terminate: () => child.kill('SIGKILL'), waitForExit: () => done.then(() => true), collected: { stdout: { readFrom: () => ({ text: output }) } } }
  },
}

const access = { workspace: root, additionalRoots: [], mode: 'full' }
const service = new CheckService(launcher, { timeLimitMs: 600_000, idleMs: 600_000, languages: new Set(['typescript', 'python']) })
const language = languageOf(files[0])
const tools = toolsFor(files[0], language).map(tool => tool.name)
if (tools.length === 0) throw new Error('this project has no checker')
const bad = extname(files[0]).startsWith('.p') ? '\nmeasured: int = "text"\n' : '\nexport const measured: number = "text"\n'

const time = async (path, before, after) => {
  const start = performance.now()
  const found = await service.check(service, [{ path, before, after }], access, new AbortController().signal)
  return { ms: performance.now() - start, found: found.length }
}
const text = new Map(files.map(path => [path, readFileSync(path, 'utf8')]))
const first = await time(files[0], text.get(files[0]), text.get(files[0]) + bad)
await time(files[0], text.get(files[0]) + bad, text.get(files[0]))
const rounds = { 'first edit of a file': [], 'next edit of the same file': [] }
let missed = first.found === 0 ? 1 : 0
for (let round = 0; round < 3; round += 1) {
  for (const path of files) {
    const added = await time(path, text.get(path), text.get(path) + bad)
    if (added.found === 0) missed += 1
    rounds['first edit of a file'].push(added.ms)
    rounds['next edit of the same file'].push((await time(path, text.get(path) + bad, text.get(path))).ms)
  }
}
await service.stop()
const show = ms => `${Math.round(ms)} ms`
console.log(`${tools.join(', ')}; load ${loadavg()[0].toFixed(0)} on ${cpus().length} cores`)
console.log(`start, load the project and check once: ${show(first.ms)}`)
for (const [name, values] of Object.entries(rounds)) {
  values.sort((a, b) => a - b)
  console.log(`${name}: median ${show(values[Math.floor(values.length / 2)])}, slowest ${show(values.at(-1))} (${values.length} edits)`)
}
console.log(missed === 0 ? 'the added error was found every time' : `the added error was missed ${missed} times`)
