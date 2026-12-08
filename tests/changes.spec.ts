import { describe, expect, it } from 'vitest'
import { changesOf } from '../src/changes.ts'

describe('changesOf', () => {
  it('reads edit and write results', () => {
    expect(changesOf('edit', { path: '/a', before: '1', after: '2' })).toEqual([{ path: '/a', before: '1', after: '2' }])
    expect(changesOf('write', { path: '/a', operation: 'create', before: null, after: '2' })).toEqual([{ path: '/a', before: null, after: '2' }])
  })

  it('joins the operations of a patch, also of one that stopped halfway', () => {
    expect(changesOf('apply_patch', { operations: [
      { status: 'completed', changes: [{ path: '/a', before: '1', after: '2' }, { path: '/b', before: 'x', after: null }] },
      { status: 'completed', changes: [{ path: '/a', before: '2', after: '3' }] },
      { status: 'failed' },
    ] })).toEqual([{ path: '/a', before: '1', after: '3' }, { path: '/b', before: 'x', after: null }])
  })

  it('ignores other tools, other results and writes that changed nothing', () => {
    expect(changesOf('read', { path: '/a', before: '1', after: '2' })).toEqual([])
    expect(changesOf('edit', 'done')).toEqual([])
    expect(changesOf('edit', { path: '/a', ok: true })).toEqual([])
    expect(changesOf('write', { path: '/a', before: '1', after: '1' })).toEqual([])
  })
})
