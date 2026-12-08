/** Talk to ts-worker.js or mypy_worker.py: one JSON object per line each way. */

import { createInterface } from 'node:readline'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { end } from './launch.ts'
import type { Change, Checker, FileProblems } from './types.ts'

export class WorkerChecker implements Checker {
  private id = 0
  private readonly waiting = new Map<number, PromiseWithResolvers<FileProblems[]>>()
  private gone: Error | undefined

  constructor(private readonly handle: SubprocessHandle) {
    const lost = (): void => {
      this.gone ??= new Error('the checker ended')
      for (const answer of this.waiting.values()) answer.reject(this.gone)
      this.waiting.clear()
    }
    handle.done.then(lost, lost)
    handle.stdin?.on('error', lost)
    if (handle.stdout !== undefined) {
      createInterface({ input: handle.stdout }).on('line', (line) => {
        let message: { id?: number; files?: FileProblems[]; error?: string }
        try { message = JSON.parse(line) as typeof message } catch { return }
        const answer = this.waiting.get(message.id ?? -1)
        if (answer === undefined) return
        this.waiting.delete(message.id!)
        if (message.files === undefined) answer.reject(new Error(message.error ?? 'the checker gave no answer'))
        else answer.resolve(message.files)
      }).on('error', lost)
    }
  }

  async warm(path: string): Promise<void> { await this.ask({ warm: path }) }

  check(changes: readonly Change[]): Promise<FileProblems[]> { return this.ask({ changes }) }

  stop(): Promise<void> { return end(this.handle) }

  private ask(request: object): Promise<FileProblems[]> {
    if (this.gone !== undefined) return Promise.reject(this.gone)
    const answer = Promise.withResolvers<FileProblems[]>()
    this.id += 1
    this.waiting.set(this.id, answer)
    this.handle.stdin?.write(`${JSON.stringify({ id: this.id, ...request })}\n`)
    return answer.promise
  }
}
