import { describe, expect, it } from 'vitest'
import type { SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessHandle, SubprocessRuntime, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { createLauncher } from '../src/launch.ts'

const command = { argv: ['checker'], cwd: '/work', stdin: 'pipe' as const }

function launcher(sandbox: Partial<SandboxProvider> | undefined) {
  const spawned: SubprocessSpawnSpec[] = []
  const runtime = { spawn: (spec: SubprocessSpawnSpec) => { spawned.push(spec); return {} as SubprocessHandle } }
  return { spawned, start: createLauncher(() => runtime as unknown as SubprocessRuntime, () => sandbox as SandboxProvider | undefined).start }
}

const wraps: Partial<SandboxProvider> = {
  confine: async (argv, policy) => ({ argv: ['wrapped', policy.mode, policy.workspaceRoot, ...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }),
}
const refuses: Partial<SandboxProvider> = { confine: async () => { throw new Error('no sandbox here') } }

describe('createLauncher', () => {
  it('runs a checker read-only in every mode', async () => {
    const { spawned, start } = launcher(wraps)
    for (const mode of ['read-only', 'workspace-write', 'full'] as const) await start(command, mode)
    expect(spawned.map(spec => spec.argv)).toEqual(Array(3).fill(['wrapped', 'read-only', '/work', 'checker']))
  })

  it('lets it write to its private folder only, not to the workspace', async () => {
    const { spawned, start } = launcher(wraps)
    await start({ ...command, writable: '/private' }, 'workspace-write')
    expect(spawned[0]!.argv).toEqual(['wrapped', 'workspace-write', '/private', 'checker'])
  })

  it.each([['refuses', refuses], ['is missing', undefined]])('runs without a sandbox that %s only where DSH does too', async (_name, sandbox) => {
    const { spawned, start } = launcher(sandbox)
    await expect(start(command, 'workspace-write')).rejects.toThrow()
    await expect(start(command, 'read-only')).rejects.toThrow()
    expect(spawned).toEqual([])
    await start(command, 'full')
    expect(spawned[0]!.argv).toEqual(['checker'])
  })
})
