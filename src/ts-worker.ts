/**
 * The process that holds one project's own TypeScript (versions before 7) and
 * answers checks over stdin and stdout, one JSON object per line. It stays
 * alive between edits, so a check re-reads only what changed.
 *
 * Run as: node ts-worker.js <path of typescript.js> <root folder>
 *
 * It uses the compiler's language service directly: no tsserver, so no plugins
 * from tsconfig.json are loaded and no type packages are downloaded.
 */

import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type * as TypeScript from 'typescript'
import type { Change, FileProblems, Problem } from './types.ts'

interface Request { id: number; warm?: string; changes?: Change[] }

const MAX_LOADED = 4

const ts = createRequire(import.meta.url)(process.argv[2]!) as typeof TypeScript
const root = process.argv[3]!
const exact = ts.sys.useCaseSensitiveFileNames
const keyOf = (path: string): string => exact ? path : path.toLowerCase()

interface StoredFile { text: string | undefined; version: number; stamp: string; seen: number }

/**
 * File contents as the compiler sees them. A check looks at each file's time
 * and size once; the text of an edited file is set by hand for the state
 * before and after the edit. The version changes only when the text does.
 */
class Files {
  private readonly files = new Map<string, StoredFile>()
  private readonly fixed = new Set<string>()
  private round = 1

  nextRound(): void {
    this.round += 1
    this.fixed.clear()
  }

  set(path: string, text: string | null): void {
    const key = keyOf(path)
    const file = this.files.get(key) ?? this.add(key)
    this.fixed.add(key)
    this.update(file, text ?? undefined)
    file.stamp = ''
  }

  get(path: string): StoredFile {
    const key = keyOf(path)
    const file = this.files.get(key) ?? this.add(key)
    if (file.seen === this.round || this.fixed.has(key)) return file
    // Installed packages do not change under a running worker: an install restarts it.
    if (file.seen !== 0 && file.text !== undefined && path.includes('/node_modules/')) return file
    file.seen = this.round
    let stamp = 'none'
    try {
      const stat = statSync(path)
      if (stat.isFile()) stamp = `${stat.mtimeMs}:${stat.size}`
    } catch { /* it does not exist */ }
    if (stamp === file.stamp) return file
    file.stamp = stamp
    let text: string | undefined
    if (stamp !== 'none') {
      try { text = ts.sys.readFile(path) ?? readFileSync(path, 'utf8') } catch { /* gone or unreadable */ }
    }
    this.update(file, text)
    return file
  }

  /** Whether the file exists, without reading files nobody asked the text of. */
  exists(path: string): boolean {
    return this.files.has(keyOf(path)) ? this.get(path).text !== undefined : ts.sys.fileExists(path)
  }

  private add(key: string): StoredFile {
    const file: StoredFile = { text: undefined, version: 0, stamp: '', seen: 0 }
    this.files.set(key, file)
    return file
  }

  private update(file: StoredFile, text: string | undefined): void {
    if (file.text === text) return
    file.text = text
    file.version += 1
  }
}

const files = new Files()
const registry = ts.createDocumentRegistry(exact, root)
const projects = new Map<string, Project>()

const stampOf = (path: string): string => {
  try { return String(statSync(path).mtimeMs) } catch { return 'none' }
}

const parseHost: TypeScript.ParseConfigFileHost = {
  useCaseSensitiveFileNames: exact,
  getCurrentDirectory: () => root,
  fileExists: path => files.exists(path),
  readFile: path => ts.sys.readFile(path),
  readDirectory: (...args) => ts.sys.readDirectory(...args),
  onUnRecoverableConfigFileDiagnostic: () => {},
}

/** One tsconfig.json or jsconfig.json and the compiler state for it. */
class Project {
  parsed: TypeScript.ParsedCommandLine | undefined
  private names = new Set<string>()
  private configs: [string, string][] = []
  private service: TypeScript.LanguageService | undefined
  /** The checks in which the config's time was looked at, and its files were listed. */
  private looked = 0
  private read = 0

  readonly config: string

  constructor(config: string) {
    this.config = config
    this.load()
  }

  load(): void {
    const parsed = ts.getParsedCommandLineOfConfigFile(this.config, {}, parseHost)
    this.parsed = parsed
    const extended = (parsed?.options.configFile as { extendedSourceFiles?: string[] } | undefined)?.extendedSourceFiles ?? []
    this.configs = [this.config, ...extended].map(path => [path, stampOf(path)])
    this.names = new Set((parsed?.fileNames ?? []).map(keyOf))
  }

  /** Whether the config lists the file. Changed configs are read again, and so is one that does not know the file, which may be new. */
  includes(path: string, round: number): boolean {
    const changed = this.looked !== round && this.configs.some(([config, stamp]) => stampOf(config) !== stamp)
    this.looked = round
    if (this.read !== round && (changed || !this.names.has(keyOf(path)))) {
      this.read = round
      this.load()
    }
    return this.names.has(keyOf(path))
  }

  language(): TypeScript.LanguageService {
    if (this.service !== undefined) return this.service
    const project = this
    const host: TypeScript.LanguageServiceHost & { useSourceOfProjectReferenceRedirect(): boolean } = {
      getCompilationSettings: () => project.parsed?.options ?? {},
      getProjectReferences: () => project.parsed?.projectReferences,
      // Types of referenced projects come from their sources, so they need not be built.
      useSourceOfProjectReferenceRedirect: () => true,
      getScriptFileNames: () => (project.parsed?.fileNames ?? []).filter(path => files.exists(path)),
      getScriptVersion: path => String(files.get(path).version),
      getScriptSnapshot: (path) => {
        const { text } = files.get(path)
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
      },
      getCurrentDirectory: () => dirname(project.config),
      getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
      useCaseSensitiveFileNames: () => exact,
      fileExists: path => files.exists(path),
      readFile: path => files.get(path).text,
      readDirectory: (...args) => ts.sys.readDirectory(...args),
      directoryExists: path => ts.sys.directoryExists(path),
      getDirectories: path => ts.sys.getDirectories(path),
      ...ts.sys.realpath === undefined ? {} : { realpath: path => ts.sys.realpath!(path) },
    }
    this.service = ts.createLanguageService(host, registry)
    return this.service
  }

  has(path: string): boolean {
    return this.language().getProgram()?.getSourceFile(path) !== undefined
  }

  problems(path: string): Problem[] {
    const service = this.language()
    if (!this.has(path)) return []
    return [...service.getSyntacticDiagnostics(path), ...service.getSemanticDiagnostics(path)]
      // "Declared but never used" is true of most half-finished edits.
      .filter(item => item.category === ts.DiagnosticCategory.Error && item.reportsUnnecessary === undefined && item.file !== undefined)
      .map((item) => {
        const at = item.file!.getLineAndCharacterOfPosition(item.start ?? 0)
        return { line: at.line + 1, column: at.character + 1, code: `TS${item.code}`, message: ts.flattenDiagnosticMessageText(item.messageText, ' ') }
      })
  }

  get loaded(): boolean { return this.service !== undefined }

  /** Drop the compiler state; the next check builds it again. */
  unload(): void {
    this.service?.dispose()
    this.service = undefined
  }
}

let round = 0

function project(config: string): Project {
  let found = projects.get(config)
  projects.delete(config)
  found ??= new Project(config)
  projects.set(config, found)
  return found
}

/** The project that checks a file: the nearest config that lists it, one it references, or the nearest whose files import it. */
function projectOf(path: string): Project | undefined {
  let nearest: Project | undefined
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    const config = ['tsconfig.json', 'jsconfig.json'].map(name => join(folder, name)).find(name => files.exists(name))
    if (config !== undefined) {
      const seen = new Set<string>()
      const queue = [config]
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        if (seen.has(next) || seen.size > 50) continue
        seen.add(next)
        const candidate = project(next)
        if (candidate.includes(path, round)) return candidate
        if (next === config) nearest ??= candidate
        for (const reference of candidate.parsed?.projectReferences ?? []) queue.push(ts.resolveProjectReferencePath(reference))
      }
    }
    if (folder === root || folder === dirname(folder)) break
  }
  return nearest?.has(path) === true ? nearest : undefined
}

function check(changes: readonly Change[]): FileProblems[] {
  // Created files stay visible in the state before the edit: nothing used them yet.
  for (const change of changes) files.set(change.path, change.after)
  const targets = changes.flatMap((change) => {
    const found = change.after === null ? undefined : projectOf(change.path)
    return found === undefined ? [] : [{ change, project: found, before: [] as Problem[] }]
  })
  const edited = targets.filter(target => target.change.before !== null)
  if (edited.length > 0) {
    for (const change of changes) if (change.before !== null) files.set(change.path, change.before)
    for (const target of edited) target.before = target.project.problems(target.change.path)
    for (const change of changes) files.set(change.path, change.after)
  }
  return targets.map(target => ({ path: target.change.path, before: target.before, after: target.project.problems(target.change.path) }))
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line) as Request
  round += 1
  files.nextRound()
  let answer: object
  try {
    if (request.warm !== undefined) projectOf(request.warm)?.problems(request.warm)
    answer = { id: request.id, files: check(request.changes ?? []) }
  } catch (error) {
    answer = { id: request.id, error: String(error) }
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`)
  // The least recently used projects give their memory back.
  for (const old of [...projects.values()].filter(item => item.loaded).slice(0, -MAX_LOADED)) old.unload()
}).on('close', () => process.exit(0))
