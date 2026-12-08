/**
 * Start a checker's process under DSH's own sandbox.
 *
 * A project's checker is code from that project. The agent may already run such
 * code through its shell tool, inside the sandbox DSH applies to the
 * conversation, so a checker never gets more than that: it runs read-only under
 * the same sandbox, and not at all where the shell could not run it.
 */

import type { ConfinedSandboxMode, SandboxExecutionPolicy, SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessHandle, SubprocessRuntime, SubprocessStdinMode } from '@deepseek-ai/dsh-subprocess'

/** What the calling conversation may do, resolved for one tool call. */
export interface Access {
  /** The folder DSH treats as the conversation's workspace. */
  workspace: string
  additionalRoots: readonly string[]
  /** `full` when DSH runs this conversation's commands without a sandbox. */
  mode: 'read-only' | 'workspace-write' | 'full'
}

export function accessOf(policy: SandboxExecutionPolicy): Access {
  return {
    workspace: policy.workspaceRoot,
    additionalRoots: policy.additionalWritableRoots ?? [],
    mode: policy.mode === 'danger-full-access' ? 'full' : policy.mode,
  }
}

export interface Command {
  argv: readonly string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  stdin: SubprocessStdinMode
  /** The one folder the process may write to; without it, it may write nowhere. */
  writable?: string
  /** Collect at most this much output; without it stdout is a stream. */
  collect?: number
}

export interface Launcher {
  /** @throws when the sandbox cannot confine the process and this conversation's commands need it to. */
  start(command: Command, mode: Access['mode']): Promise<SubprocessHandle>
}

const GRACE_MS = 1_000

export function createLauncher(subprocess: () => SubprocessRuntime | undefined, sandbox: () => SandboxProvider | undefined): Launcher {
  return {
    async start(command, mode) {
      const runtime = subprocess()
      if (runtime === undefined) throw new Error('DSH offers no way to start a process')
      let argv = command.argv
      const provider = sandbox()
      try {
        if (provider === undefined) throw new Error('DSH offers no sandbox')
        const confined: ConfinedSandboxMode = command.writable === undefined ? 'read-only' : 'workspace-write'
        argv = (await provider.confine(command.argv, { mode: confined, workspaceRoot: command.writable ?? command.cwd })).argv
      } catch (error) {
        // With full access DSH runs the agent's commands without a sandbox too.
        if (mode !== 'full') throw error
      }
      const output = { maxBytes: command.collect ?? 8_192 }
      return runtime.spawn({
        argv,
        cwd: command.cwd,
        // A desktop build of DSH may run on Electron's Node.
        env: { NODE_OPTIONS: undefined, ELECTRON_RUN_AS_NODE: '1', ...command.env },
        stdio: { stdin: command.stdin, stdout: command.collect === undefined ? 'pipe' : output, stderr: output },
        graceMs: GRACE_MS,
      })
    },
  }
}

/** End a process and wait, for a bounded time, until it and its children are gone. */
export async function end(handle: SubprocessHandle): Promise<void> {
  handle.terminate()
  await handle.waitForExit(AbortSignal.timeout(GRACE_MS * 3)).catch(() => false)
}
