import { describe, expect, it } from 'vitest'
import { introduced, mapLines, report } from '../src/compare.ts'
import type { Problem } from '../src/types.ts'

const problem = (line: number, code = 'E', message = 'wrong', column = 1): Problem => ({ line, column, code, message })

describe('mapLines', () => {
  it('follows unchanged lines around and inside a change', () => {
    const map = mapLines('a\nb\nc\nd\ne', 'a\nnew\nc\nnew\nnew\ne')
    expect([...map].sort(([a], [b]) => a - b)).toEqual([[1, 1], [3, 3], [5, 6]])
  })
})

describe('introduced', () => {
  it('leaves out an old error that moved down with its line', () => {
    expect(introduced([problem(2)], [problem(3)], 'a\nbad', 'a\nnew\nbad')).toEqual([])
  })

  it('reports the second of two equal errors, at its own line', () => {
    expect(introduced([problem(1)], [problem(1), problem(2)], 'bad', 'bad\nbad')).toEqual([problem(2)])
  })

  it('reports the new one when it stands above the old one', () => {
    expect(introduced([problem(2)], [problem(1), problem(3)], 'a\nbad', 'worse\na\nbad')).toEqual([problem(1)])
  })

  it('leaves out an old error whose wording changed on an unchanged line', () => {
    expect(introduced([problem(2, 'E', 'not in { a }')], [problem(2, 'E', 'not in { a, b }')], 'a\nbad', 'b\nbad')).toEqual([])
  })

  it('leaves out an old error on a line that was edited or moved', () => {
    expect(introduced([problem(1)], [problem(2, 'E', 'wrong', 9)], 'bad', 'x\n  bad // moved')).toEqual([])
  })

  it('reports every error of a new file', () => {
    expect(introduced([], [problem(1)], null, 'bad')).toEqual([problem(1)])
  })
})

describe('report', () => {
  const found = (line: number, message = 'wrong') => ({ ...problem(line, 'TS1', message), path: '/work/src/a.ts', checker: 'TypeScript 6.0.3' })

  it('is silent without errors', () => expect(report([], '/work', 3)).toBeUndefined())

  it('lists file, line and message, capped', () => {
    expect(report([1, 2, 3].map(line => found(line)), '/work', 2)).toBe([
      'This change introduced 3 errors (TypeScript 6.0.3):',
      'src/a.ts:1:1 TS1: wrong',
      'src/a.ts:2:1 TS1: wrong',
      '… and 1 more',
    ].join('\n'))
  })

  it('shortens a long message and keeps it on one line', () => {
    const line = report([found(1, `one\n  two ${'x'.repeat(500)}`)], '/elsewhere', 2)!.split('\n')[1]!
    expect(line.startsWith('/work/src/a.ts:1:1 TS1: one two xxx')).toBe(true)
    expect(line.length).toBeLessThan(280)
  })
})
