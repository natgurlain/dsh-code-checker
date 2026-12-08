/** A checker that speaks the Language Server Protocol: TypeScript 7 and pyright. */

import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { end } from './launch.ts'
import { Scanner } from './scan.ts'
import type { Change, Checker, FileProblems, Problem } from './types.ts'

export interface LspOptions {
  root: string
  extensions: ReadonlySet<string>
  /** Answer to the server's question for one section of its settings. */
  settings: (section: string) => unknown
  /** Whether the server's project covers an opened file; asked after the file was opened. */
  covers?: (ask: (method: string, params: object) => Promise<unknown>, uri: string) => Promise<boolean>
  problem: (item: LspDiagnostic) => Problem | undefined
}

export interface LspDiagnostic {
  range: { start: { line: number; character: number } }
  severity?: number
  code?: string | number
  message: string
}

interface Message { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } }

class LspError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

const METHOD_NOT_FOUND = -32_601
const LANGUAGES: Record<string, string> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
  '.py': 'python', '.pyi': 'python',
}
const EVENTS = { created: 1, changed: 2, deleted: 3 } as const

export class LspChecker implements Checker {
  private id = 0
  private buffer: Buffer = Buffer.alloc(0)
  private readonly waiting = new Map<number, PromiseWithResolvers<unknown>>()
  private readonly open = new Map<string, { version: number; text: string }>()
  private readonly published = new Map<string, { version?: number; diagnostics: LspDiagnostic[] }>()
  private readonly scanner: Scanner
  private onPublish: () => void = () => {}
  private gone: Error | undefined
  private ready: Promise<void> | undefined
  private pulls = true

  constructor(private readonly handle: SubprocessHandle, private readonly options: LspOptions) {
    this.scanner = new Scanner(options.root, options.extensions)
    const lost = (): void => {
      this.gone ??= new Error('the language server ended')
      for (const answer of this.waiting.values()) answer.reject(this.gone)
      this.waiting.clear()
      this.onPublish()
    }
    handle.done.then(lost, lost)
    handle.stdin?.on('error', lost)
    handle.stdout?.on('error', lost)
    handle.stdout?.on('data', (data: Buffer) => {
      try { this.receive(data) } catch { lost() }
    })
  }

  async warm(path: string): Promise<void> {
    await this.start()
    const text = await readFile(path, 'utf8')
    this.show(path, text)
    await this.problems(path)
  }

  async check(changes: readonly Change[]): Promise<FileProblems[]> {
    await this.start()
    const edited = new Set(changes.map(change => change.path))
    const events = await this.scanner.changes()
    if (events.length > 0) {
      this.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: events.map(event => ({ uri: uriOf(event.path), type: EVENTS[event.kind] })) } })
    }
    const before = new Map<string, Problem[]>()
    for (const change of changes) if (change.before !== null) this.show(change.path, change.before)
    // Files of earlier checks are closed only now: without an open file a server may unload the project.
    for (const path of [...this.open.keys()]) if (!edited.has(path)) this.close(path)
    for (const change of changes) {
      if (change.before !== null && change.after !== null) before.set(change.path, await this.problems(change.path))
    }
    for (const change of changes) {
      if (change.after === null) this.close(change.path)
      else this.show(change.path, change.after)
    }
    const found: FileProblems[] = []
    for (const change of changes) {
      if (change.after === null) continue
      if (await this.options.covers?.((method, params) => this.ask(method, params), uriOf(change.path)) === false) continue
      found.push({ path: change.path, before: before.get(change.path) ?? [], after: await this.problems(change.path) })
    }
    return found
  }

  stop(): Promise<void> { return end(this.handle) }

  private start(): Promise<void> {
    this.ready ??= (async () => {
      await this.scanner.changes()
      const uri = uriOf(this.options.root)
      await this.ask('initialize', {
        // A sandbox may hide this process; a server that cannot see its parent would quit.
        processId: null,
        rootUri: uri,
        workspaceFolders: [{ uri, name: 'project' }],
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: true } },
          textDocument: { diagnostic: {}, publishDiagnostics: { versionSupport: true } },
        },
        initializationOptions: {},
      })
      this.send({ method: 'initialized', params: {} })
    })()
    return this.ready
  }

  private show(path: string, text: string): void {
    const uri = uriOf(path)
    const was = this.open.get(path)
    if (was?.text === text) return
    const version = (was?.version ?? 0) + 1
    this.open.set(path, { version, text })
    if (was === undefined) {
      this.send({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: LANGUAGES[extname(path)] ?? 'plaintext', version, text } } })
    } else {
      this.send({ method: 'textDocument/didChange', params: { textDocument: { uri, version }, contentChanges: [{ text }] } })
    }
  }

  private close(path: string): void {
    if (!this.open.delete(path)) return
    this.published.delete(uriOf(path))
    this.send({ method: 'textDocument/didClose', params: { textDocument: { uri: uriOf(path) } } })
  }

  private async problems(path: string): Promise<Problem[]> {
    const items = await this.diagnostics(path)
    return items.map(item => this.options.problem(item)).filter(item => item !== undefined)
  }

  private async diagnostics(path: string): Promise<LspDiagnostic[]> {
    const uri = uriOf(path)
    if (this.pulls) {
      try {
        const report = await this.ask('textDocument/diagnostic', { textDocument: { uri } }) as { items?: LspDiagnostic[] } | null
        return report?.items ?? []
      } catch (error) {
        if (!(error instanceof LspError) || error.code !== METHOD_NOT_FOUND) throw error
        this.pulls = false
      }
    }
    // Older servers only announce results, each with the version of the text it is about.
    const version = this.open.get(path)?.version
    for (;;) {
      if (this.gone !== undefined) throw this.gone
      const latest = this.published.get(uri)
      if (latest !== undefined && latest.version === version) return latest.diagnostics
      await new Promise<void>((resolve) => { this.onPublish = resolve })
    }
  }

  private ask(method: string, params: object): Promise<unknown> {
    if (this.gone !== undefined) return Promise.reject(this.gone)
    const answer = Promise.withResolvers<unknown>()
    this.id += 1
    this.waiting.set(this.id, answer)
    this.send({ id: this.id, method, params })
    return answer.promise
  }

  private send(message: Message): void {
    if (this.gone !== undefined) return
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
    this.handle.stdin?.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
  }

  private receive(data: Buffer): void {
    this.buffer = this.buffer.length === 0 ? data : Buffer.concat([this.buffer, data])
    for (;;) {
      const head = this.buffer.indexOf('\r\n\r\n')
      if (head < 0) return
      const length = Number(/content-length: *(\d+)/iu.exec(this.buffer.toString('latin1', 0, head))?.[1])
      if (!Number.isSafeInteger(length)) throw new Error('not a language server message')
      const next = head + 4 + length
      if (this.buffer.length < next) return
      const message = JSON.parse(this.buffer.toString('utf8', head + 4, next)) as Message
      this.buffer = this.buffer.subarray(next)
      this.handleMessage(message)
    }
  }

  private handleMessage(message: Message): void {
    if (message.method === undefined) {
      const answer = this.waiting.get(message.id as number)
      this.waiting.delete(message.id as number)
      if (message.error === undefined) answer?.resolve(message.result)
      else answer?.reject(new LspError(message.error.code, message.error.message))
      return
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      const { uri, ...rest } = message.params as { uri: string; version?: number; diagnostics: LspDiagnostic[] }
      this.published.set(uri, rest)
      this.onPublish()
    }
    if (message.id === undefined) return
    const result = message.method === 'workspace/configuration'
      ? (message.params as { items: { section?: string }[] }).items.map(item => this.options.settings(item.section ?? '') ?? null)
      : null
    this.send({ id: message.id, result })
  }
}

/** The URI a server uses for a path; servers echo the one they were given. */
function uriOf(path: string): string { return pathToFileURL(path).href }
