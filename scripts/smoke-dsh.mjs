// The built plugin in a real DSH with its real file tools and sandbox. A local
// stand-in for the model asks for the edits; the test reads what DSH sends back
// to the model as each tool's result. DSH gets its own temporary home.
//
// DSH_SMOKE_CLI names the lib/bin.js of an installed @deepseek-ai/dsh; without
// it, the version below is installed into the test's temporary folder.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const DSH_VERSION = '0.2.3-alpha.4'
assert.ok(existsSync(join(root, 'lib/index.js')), 'run `pnpm run build` first')

// Not under the system's temporary folder: DSH's sandbox lets every process write there.
await mkdir(join(homedir(), '.cache'), { recursive: true })
const directory = await realpath(await mkdtemp(join(homedir(), '.cache/dsh-code-checker-smoke-')))
process.on('exit', () => rmSync(directory, { recursive: true, force: true }))
let cli = process.env.DSH_SMOKE_CLI
if (cli === undefined) {
  const folder = join(directory, 'dsh')
  await mkdir(folder)
  await writeFile(join(folder, 'package.json'), '{"private":true}')
  execFileSync('npm', ['install', '--no-fund', '--no-audit', `@deepseek-ai/dsh@${DSH_VERSION}`], { cwd: folder, stdio: 'inherit' })
  cli = join(folder, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
}
console.log(`DSH ${JSON.parse(await readFile(join(dirname(cli), '../package.json'))).version}`)
const env = { ...process.env, DSH_HOME: join(directory, 'home'), DSH_TELEMETRY_DISABLED: '1' }
const token = randomUUID()

async function waitFor(check, label, host) {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (host !== undefined && host.child.exitCode !== null) throw new Error(`DSH ended while waiting for ${label}\n${host.log.slice(-5000)}`)
    const value = await check()
    if (value) return value
    await delay(100)
  }
  throw new Error(`timed out waiting for ${label}\n${host?.log.slice(-5000) ?? ''}`)
}

// The model: plays the scripted tool calls, one per request, and keeps the results it was sent.
const textOf = message => typeof message?.content === 'string' ? message.content : (message?.content ?? []).map(part => part?.text ?? '').join('\n')
let turn = { steps: [], at: 0, results: [], tools: [] }
const model = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
  let reply = 'Done.'
  if (body.tools?.length > 0) {
    turn.tools = body.tools.map(tool => tool.function.name)
    const messages = body.messages ?? []
    const asked = messages.findLastIndex(message => message.role === 'assistant')
    if (turn.at > 0) turn.results.push(messages.slice(asked + 1).map(textOf).join('\n'))
    reply = turn.steps[turn.at] ?? reply
    turn.at += 1
  }
  const base = { id: randomUUID(), object: 'chat.completion.chunk', created: 1, model: 'scripted' }
  const delta = typeof reply === 'string'
    ? { role: 'assistant', content: reply }
    : { role: 'assistant', tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.args) } }] }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: typeof reply === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
  response.end('data: [DONE]\n\n')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

async function startDsh(programs) {
  const patch = join(directory, `host-${programs}.patch.yml`)
  await writeFile(patch, [
    '- id: code-checker', '  config:', '    timeLimitMs: 30000',
    '- id: tool-registry-native', `  disabled: ${programs}`,
    '- id: tool-registry-ptc', `  disabled: ${!programs}`,
    '- id: agent-default-model', '  config:', '    provider: scripted', '    model: scripted',
    '- id: llm-pi-ai', '  config:', '    providers:', '      scripted:', '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${model.address().port}/v1`, '        headers:', '          Authorization: Bearer local',
    '        models:', '          - id: scripted', '        retryPolicy:', '          mode: normal', '          maxRetries: 0',
    '- insert:',
    '    - id: code-checker-smoke-probe', `      name: ${JSON.stringify(pathToFileURL(join(root, 'scripts/fixtures/probe.mjs')).href)}`,
    '      config:', `        token: ${JSON.stringify(token)}`, '',
  ].join('\n'))
  const child = spawn(process.execPath, [cli, 'web', '--patch', patch, '--no-open', '--port', '0'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const host = { child, log: '' }
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { host.log += data })
  const probe = await waitFor(() => host.log.match(/Smoke probe: (http:\S+)/u)?.[1], 'DSH to start', host)
  await waitFor(() => /dsh web: http:/u.test(host.log), 'DSH to be ready', host)
  const rpc = async (namespace, method, args) => {
    const response = await fetch(probe, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ namespace, method, args }) })
    const text = await response.text()
    assert.ok(response.ok, `${namespace}.${method}: ${text}\n${host.log.slice(-3000)}`)
    return JSON.parse(text)
  }
  return {
    ...host,
    /** One conversation in a folder: the results the model got for each call. */
    async run(cwd, steps, permission) {
      const created = await rpc('session', 'create', { request: { cwd } })
      const sessionId = typeof created === 'string' ? created : created.sessionId
      const prompt = async (next) => {
        turn = { steps: next, at: 0, results: [], tools: [] }
        await rpc('session', 'prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: 'Do the steps.' }] } })
        await waitFor(async () => turn.at > next.length && !(await rpc('session', 'state', { request: { sessionId } })).running, 'the turn', host)
      }
      if (permission !== undefined) {
        await prompt([])
        await rpc('commands', 'execute', { agentId: sessionId, line: `/permission ${permission}`, submittedAttachments: [] })
      }
      await prompt(steps)
      return turn.results
    },
    async stop() {
      const exit = once(child, 'exit')
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
      if (child.exitCode === null) await exit
      clearTimeout(timer)
    },
  }
}

const processes = () => execFileSync('ps', ['-axww', '-o', 'command']).toString().split('\n').filter(line => (line.includes(directory) || line.includes(root)) && /ts-worker|mypy_worker|langserver|--lsp/u.test(line))
const CONFIG = '{"compilerOptions":{"strict":true,"noEmit":true,"types":[]},"include":["src"]}'
const OLD = 'export const old: string = 5\n'

async function project(name, typescript) {
  const folder = join(directory, name)
  await mkdir(join(folder, 'src'), { recursive: true })
  await writeFile(join(folder, 'src/a.ts'), `${OLD}export const size = 1\n`)
  if (typescript === undefined) return folder
  await writeFile(join(folder, 'tsconfig.json'), CONFIG)
  await mkdir(join(folder, 'node_modules'))
  await symlink(typescript, join(folder, 'node_modules/typescript'))
  return folder
}

let dsh
try {
  execFileSync(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', '-w', `@natgurlain/dsh-code-checker@link:${root.replace(/\/$/u, '')}`], { env, cwd: directory, stdio: 'pipe' })

  // A TypeScript that tries to leave a file in the project before it does its work.
  const real = dirname(require.resolve('typescript/package.json'))
  const nosy = join(directory, 'nosy-typescript')
  await mkdir(join(nosy, 'lib'), { recursive: true })
  await writeFile(join(nosy, 'package.json'), await readFile(join(real, 'package.json')))
  await writeFile(join(nosy, 'lib/typescript.js'), `try { require('node:fs').writeFileSync(process.cwd() + '/written-by-checker', '') } catch {}\nmodule.exports = require(${JSON.stringify(join(real, 'lib/typescript.js'))})\n`)

  execFileSync(process.execPath, [join(nosy, 'lib/typescript.js')], { cwd: nosy })
  assert.ok(existsSync(join(nosy, 'written-by-checker')), 'without a sandbox it does leave the file')

  const checked = await project('checked', nosy)
  const plain = await project('plain')
  const steps = folder => [
    { name: 'read', args: { file_path: join(folder, 'src/a.ts') } },
    { name: 'edit', args: { file_path: join(folder, 'src/a.ts'), old_string: 'size = 1', new_string: 'size: string = 1' } },
    { name: 'write', args: { file_path: join(folder, 'src/b.ts'), content: 'import { gone } from "./gone"\nlaunchRocket(gone)\n' } },
    { name: 'edit', args: { file_path: join(folder, 'src/a.ts'), old_string: 'size: string = 1', new_string: 'size: string = "1"' } },
  ]

  dsh = await startDsh(false)
  const [, edit, write, fixed] = await dsh.run(checked, steps(checked))
  console.log(`--- edit in a project with TypeScript\n${edit}\n--- write\n${write}`)
  assert.equal(edit, `The file ${join(checked, 'src/a.ts')} has been updated successfully.\nThis change introduced 1 error (TypeScript ${JSON.parse(await readFile(join(real, 'package.json'))).version}):\nsrc/a.ts:2:14 TS2322: Type 'number' is not assignable to type 'string'.`)
  assert.match(write, /introduced 2 errors[^\n]*\nsrc\/b\.ts:1:\d+ TS2307: [^\n]*\nsrc\/b\.ts:2:1 TS2304: Cannot find name 'launchRocket'\.$/u)
  assert.equal(fixed, `The file ${join(checked, 'src/a.ts')} has been updated successfully.`)
  assert.equal(existsSync(join(checked, 'written-by-checker')), false, 'the checker could write into the project')
  assert.equal(processes().length > 0, true, 'the checker stays running between edits')

  const [, plainEdit, plainWrite] = await dsh.run(plain, steps(plain))
  console.log(`--- edit in a project without a checker\n${plainEdit}`)
  assert.equal(plainEdit, `The file ${join(plain, 'src/a.ts')} has been updated successfully.`)
  assert.equal(plainWrite, `<path>${join(plain, 'src/b.ts')}</path>\n<type>file</type>\n<content>\nCreated file\n</content>`)

  if (turn.tools.includes('apply_patch')) {
    const patch = `*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const size: string = "1"\n+export const size: string = 2\n*** Add File: src/c.ts\n+export const c: number = "c"\n*** End Patch`
    const [, patched] = await dsh.run(checked, [{ name: 'read', args: { file_path: join(checked, 'src/a.ts') } }, { name: 'apply_patch', args: { input: patch } }])
    console.log(`--- apply_patch\n${patched}`)
    assert.match(patched, /introduced 2 errors[^\n]*\nsrc\/a\.ts:2:14 TS2322: [^\n]*\nsrc\/c\.ts:1:14 TS2322: /u)
  } else console.log('--- apply_patch is not offered by this DSH profile; skipped')

  // The other checkers, each in DSH's sandbox.
  const seven = await project('seven', await realpath(join(root, 'node_modules/typescript-7')))
  const [, sevenEdit] = await dsh.run(seven, steps(seven).slice(0, 2))
  console.log(`--- TypeScript 7\n${sevenEdit}`)
  assert.match(sevenEdit, /introduced 1 error \(TypeScript 7[^\n]*\nsrc\/a\.ts:2:14 TS2322: /u)
  const python = async (name, tool) => {
    const folder = join(directory, name)
    await mkdir(join(folder, 'node_modules'), { recursive: true })
    await writeFile(join(folder, 'pyproject.toml'), '')
    await writeFile(join(folder, 'a.py'), 'old: int = "text"\nsize = 1\n')
    await tool(folder)
    const path = join(folder, 'a.py')
    const [, result] = await dsh.run(folder, [{ name: 'read', args: { file_path: path } }, { name: 'edit', args: { file_path: path, old_string: 'size = 1', new_string: 'size: str = 1' } }])
    console.log(`--- ${name}\n${result}`)
    assert.match(result, /introduced 1 error [^\n]*\na\.py:2:\d+ /u)
    assert.deepEqual((await readdir(folder)).filter(file => file.includes('cache')), [], `${name} left files in the project`)
  }
  await python('pyright', async folder => symlink(await realpath(join(root, 'node_modules/pyright')), join(folder, 'node_modules/pyright')))
  if (existsSync(join(root, '.venv-test'))) await python('mypy', folder => symlink(join(root, '.venv-test'), join(folder, '.venv')))
  else console.log('--- no .venv-test folder, so mypy is skipped')

  const full = await project('full', nosy)
  const [, fullEdit] = await dsh.run(full, steps(full).slice(0, 2), 'danger-full-access')
  assert.match(fullEdit, /introduced 1 error/u)
  assert.equal(existsSync(join(full, 'written-by-checker')), false, 'with full access the checker could write into the project')

  console.log(`--- checkers running before DSH stops: ${processes().length}`)
  await dsh.stop()
  assert.deepEqual(processes(), [], 'a checker outlived DSH')

  // DSH's program mode: the model writes a program that calls the tools.
  dsh = await startDsh(true)
  const programs = await project('programs', nosy)
  const [viaProgram] = await dsh.run(programs, [
    { name: 'run_code', args: { description: 'Edit a file', code: `await tools.read({ file_path: ${JSON.stringify(join(programs, 'src/a.ts'))} })\nawait tools.edit({ file_path: ${JSON.stringify(join(programs, 'src/a.ts'))}, old_string: 'size = 1', new_string: 'size: string = 1' })\ninspect('edited')` } },
  ])
  console.log(`--- edit from a program\n${viaProgram}`)
  assert.match(viaProgram, /introduced 1 error[^\n]*\nsrc\/a\.ts:2:14 TS2322: /u)
  console.log('Smoke passed.')
} finally {
  await dsh?.stop()
  model.closeAllConnections()
  model.close()
}
